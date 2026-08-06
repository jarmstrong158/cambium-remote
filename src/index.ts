// Worker entry point.
//
// Routing: POST /mcp/:token. The path token is checked against the AUTH_TOKEN
// secret. The server fails CLOSED: if AUTH_TOKEN is unset, or the token does not
// match, we return a bare 404 with no detail — an unconfigured or wrongly
// addressed endpoint is indistinguishable from a nonexistent one.
//
// GH_PAT is NOT checked here; a missing GH_PAT surfaces as a clear, named
// tool-level error only once an authenticated caller invokes a tool that reads
// GitHub. Kept in sync with the sibling agentsync-remote / context-keeper-remote
// Workers.

import { createMcpHandler } from "./mcp.js";
import { log } from "./log.js";
import { pathTokenMatches } from "./shared/mcp-core.js";
import { buildCtx, status } from "./tools.js";
import type { Env } from "./types.js";

const handleMcp = createMcpHandler();

const NOT_FOUND = () => new Response("Not Found", { status: 404 });

// Token comparison lives in src/shared/mcp-core.ts (pathTokenMatches), shared
// byte-identically with context-keeper-remote and agentsync-remote. The three
// local copies it replaces all claimed to be kept in sync and all behaved
// differently: this one never percent-decoded the path segment, and all three
// early-returned on a length mismatch, leaking the token's length. That matters
// most here -- this Worker holds the broadest GH_PAT of the three.

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
    // GET /status/<STATUS_TOKEN> -- the counts, and nothing else.
    //
    // WHY A SECOND CREDENTIAL RATHER THAN SHARING AUTH_TOKEN
    //
    // context-keeper-remote's phone view shows cambium's team/org counts. The
    // obvious wiring is to hand it this Worker's connector URL -- but that URL
    // is AUTH_TOKEN, which grants `recall` over every promoted item in the team
    // and org scopes. Storing it in another Worker to read three integers means
    // a full-access credential now lives in two places, and a leak of the
    // second discloses the first's entire reach.
    //
    // STATUS_TOKEN grants exactly one read: the counts. It cannot call recall,
    // cannot reach the knowledge itself, and rotating it is invisible to every
    // MCP client because it is not the connector token.
    //
    // It also makes the wiring automatable, which is the practical point: a
    // setup script can generate this token and install it on both Workers with
    // nothing for a human to look up or paste. AUTH_TOKEN cannot be used that
    // way -- Cloudflare stores secrets write-only, so it can only be re-typed
    // out of claude.ai's connector settings by hand.
    const statusMatch = url.pathname.match(/^\/status\/([^/]+)\/?$/);

    if (statusMatch) {
      log("request", { route: "/status/***", method: request.method });
      // Fail closed exactly like /mcp: unset STATUS_TOKEN means the route does
      // not exist, so a deployment that never opted in carries no extra surface.
      // Never falls back to AUTH_TOKEN -- a second credential that accepts the
      // first is not a second credential.
      const statusOk = await pathTokenMatches(statusMatch[1], env.STATUS_TOKEN);
      log("auth", { ok: statusOk, surface: "status" });
      if (!statusOk) return NOT_FOUND();
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
      }
      try {
        const body = JSON.stringify(await status(buildCtx(env)));
        return new Response(request.method === "HEAD" ? null : body, {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "private, no-store",
          },
        });
      } catch (e) {
        log("error", { surface: "status", message: e instanceof Error ? e.message : String(e) });
        return new Response(JSON.stringify({ error: "status unavailable" }), {
          status: 500,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }
    }

    // The path token is the credential -> log the route with it redacted.
    log("request", { route: match ? "/mcp/***" : url.pathname, method: request.method });

    if (!match) return NOT_FOUND();

    // Fail closed: unset AUTH_TOKEN or a mismatched token -> 404, no detail.
    const ok = await pathTokenMatches(match[1], env.AUTH_TOKEN);
    log("auth", { ok });
    if (!ok) return NOT_FOUND();

    try {
      const ctx = buildCtx(env);
      return await handleMcp(request, ctx);
    } catch (e) {
      log("error", { message: e instanceof Error ? e.message : String(e) });
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
  },
} satisfies ExportedHandler<Env>;
