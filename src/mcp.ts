// A small, self-contained stateless Streamable HTTP MCP handler. Modeled on the
// sibling agentsync-remote Worker: the JSON-RPC plumbing is identical; only the
// TOOLS array differs. This Worker holds no state (its only state lives in
// GitHub), so a stateless request/response JSON-RPC handler is the exact fit.

import { GhPatMissingError } from "./github.js";
import { log } from "./log.js";
import {
  type JsonRpcMessage,
  type JsonSchemaLike,
  RPC_INVALID_PARAMS,
  RPC_METHOD_NOT_FOUND,
  handleJsonRpcHttp,
  isNotification,
  negotiateProtocol,
  requestProtocolVersion,
  stampModernResult,
  validateRequestHeaders,
  SUPPORTED_PROTOCOLS,
  SUPPORTED_PROTOCOL_LIST,
  RPC_HEADER_MISMATCH,
  RPC_UNSUPPORTED_PROTOCOL_VERSION,
  rpcError,
  rpcResult,
  validateArguments,
} from "./shared/mcp-core.js";
import { recall, status } from "./tools.js";
import type { Ctx } from "./types.js";

const SERVER_INFO = { name: "cambium-remote", version: "0.1.0" };

interface ToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchemaLike;
  handler: (ctx: Ctx, args: any) => Promise<unknown>;
}

/** Longest query we will accept. A recall query is scored against every item in
 *  every in-scope repo, so its length is a per-item cost multiplier. */
const MAX_QUERY_LENGTH = 2000;

export const TOOLS: ToolDef[] = [
  {
    name: "recall",
    description:
      "Search the team and org knowledge cambium has distilled and promoted, " +
      "and return the best matches. This is the mobile/remote read endpoint for " +
      "compound knowledge — past outcomes, gotchas, and decisions. It is " +
      "read-only: local (personal, unpromoted) scope is desktop-only and not " +
      "reachable here, and a recall here does not count toward promotion. If " +
      "nothing clears the relevance floor the response says no_confident_match; " +
      "do not present weak matches as established fact.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: MAX_QUERY_LENGTH,
          description: "What you want to recall.",
        },
        scope: {
          type: "string",
          enum: ["auto", "team", "org"],
          description: "auto (team+org, default) | team | org.",
        },
        limit: {
          type: "number",
          minimum: 1,
          maximum: 25,
          description: "Max results (default 5, max 25).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    handler: (ctx, a) => recall(ctx, a),
  },
  {
    name: "status",
    description:
      "Report what this Worker is configured to read (org repo, team repos, " +
      "branch) and how many active items each scope currently holds. Call it " +
      "first if recall looks empty.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: (ctx) => status(ctx),
  },
];

// --------------------------------------------------------------------------
// JSON-RPC plumbing
//
// The envelope, protocol negotiation and argument validation live in
// src/shared/mcp-core.ts, shared byte-identically with context-keeper-remote
// and agentsync-remote. This file used to say the plumbing was "identical to
// agentsync-remote's proven handler"; it was a copy, and copies drift. Now it
// is genuinely the same code.
// --------------------------------------------------------------------------

async function handleMessage(
  msg: JsonRpcMessage,
  ctx: Ctx,
  headers: { get(name: string): string | null } | null,
): Promise<object | null> {
  const method = msg.method;

  // --- Protocol era (revision 2026-07-28) ---------------------------------
  //
  // The handshake is retired: a modern client declares its version in
  // `params._meta` on every request; a legacy client opens with `initialize`
  // and never sends `_meta`. Presence of that key is the era signal. Both are
  // served, because legacy clients have no fall-forward mechanism and a
  // modern-only Worker would break every already-configured one.
  const declaredVersion = requestProtocolVersion(msg.params);
  const modern = declaredVersion !== null;

  if (modern && !SUPPORTED_PROTOCOLS.has(declaredVersion)) {
    // Replaces negotiate-down for modern clients: the revision requires
    // rejecting with the supported list so the client retries. The
    // anti-"banana" guard still governs the legacy path below.
    return rpcError(msg.id, RPC_UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
      supported: SUPPORTED_PROTOCOL_LIST,
      requested: declaredVersion,
    });
  }

  // Streamable HTTP mirrors body fields into headers so gateways can route
  // without parsing the body; the server MUST reject disagreement.
  if (headers) {
    const named = typeof msg.params?.name === "string" ? msg.params.name : null;
    const problem = validateRequestHeaders(
      headers,
      method ?? "",
      declaredVersion,
      method === "tools/call" ? named : null,
    );
    if (problem) return rpcError(msg.id, RPC_HEADER_MISMATCH, problem);
  }

  // Legacy callers get byte-identical responses to pre-migration.
  const ok = (result: Record<string, unknown>) =>
    rpcResult(msg.id, modern ? stampModernResult(result, method ?? "", SERVER_INFO) : result);

  switch (method) {
    case "server/discover": {
      // MUST as of 2026-07-28. Answered regardless of declared era, since a
      // dual-era client may use it as a probe.
      return rpcResult(
        msg.id,
        stampModernResult(
          { supportedVersions: SUPPORTED_PROTOCOL_LIST, capabilities: { tools: {} } },
          "server/discover",
          SERVER_INFO,
        ),
      );
    }
    case "initialize": {
      // Previously echoed whatever the client sent, so asking for "banana"
      // returned `protocolVersion: "banana"`. An unrecognized request now
      // negotiates DOWN to our pinned revision.
      const { version, requested, downgraded } = negotiateProtocol(msg.params?.protocolVersion);
      log("handshake", { phase: "start", protocol_version: version, requested, downgraded });
      return rpcResult(msg.id, {
        protocolVersion: version,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    }

    case "ping":
      return ok({});

    case "tools/list":
      return ok({
        tools: TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });

    case "tools/call": {
      const name = msg.params?.name;
      const started = Date.now();
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) {
        log("error", { message: `Unknown tool: ${name}` });
        return rpcError(msg.id, RPC_INVALID_PARAMS, `Unknown tool: ${name}`);
      }

      // ENFORCE the schema we advertise. Handlers previously took
      // `msg.params?.arguments ?? {}` raw, so a non-string `query` reached the
      // scorer and a non-numeric `limit` reached Array.slice.
      const args = msg.params?.arguments ?? {};
      const problems = validateArguments(tool.inputSchema, args);
      if (problems.length > 0) {
        log("error", { message: `Invalid arguments for ${name}: ${problems.join("; ")}` });
        return rpcError(
          msg.id,
          RPC_INVALID_PARAMS,
          `Invalid arguments for ${name}: ${problems.join("; ")}`,
        );
      }

      try {
        const out = await tool.handler(ctx, args);
        log("tool_call", { tool: name, duration_ms: Date.now() - started, ok: true });
        return ok({
          content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
          isError: false,
        });
      } catch (e) {
        const message =
          e instanceof GhPatMissingError
            ? `Configuration error: ${e.message}`
            : `Error: ${e instanceof Error ? e.message : String(e)}`;
        log("tool_call", { tool: name, duration_ms: Date.now() - started, ok: false });
        log("error", { message: e instanceof Error ? e.message : String(e) });
        return ok({ content: [{ type: "text", text: message }], isError: true });
      }
    }

    default:
      if (isNotification(msg)) return null;
      return rpcError(msg.id, RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

export function createMcpHandler(): (request: Request, ctx: Ctx) => Promise<Response> {
  return async (request: Request, ctx: Ctx): Promise<Response> => {
    return handleJsonRpcHttp(request, (msg) => handleMessage(msg, ctx, request.headers), {
      // No server-initiated SSE stream and no session to tear down.
      allow: "POST, DELETE",
      handleDelete: true,
      onError: (e) => log("error", { message: e instanceof Error ? e.message : String(e) }),
    });
  };
}
