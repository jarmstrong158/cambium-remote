// GET /status/<STATUS_TOKEN> exists so another Worker can read the counts
// WITHOUT holding AUTH_TOKEN, which grants recall over every promoted item in
// the team and org scopes -- and whose team scope reaches every repo under
// TEAM_OWNER, including private ones.
//
// So these tests are mostly about what must still be REFUSED. A second
// credential that can be substituted for the first, or that resurrects a route
// the operator never enabled, gives back exactly the separation it was added to
// create.

import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import type { Env } from "../src/types.js";
import { ENV, fakeGitHub } from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

const STATUS = "status-token-for-tests";
const env: Env = { ...ENV, AUTH_TOKEN: "the-connector-token", STATUS_TOKEN: STATUS };

const get = (token: string, method = "GET") =>
  new Request(`https://w.example/status/${token}`, { method });

describe("the status route", () => {
  it("404s a wrong status token", async () => {
    expect((await worker.fetch(get("nope"), env)).status).toBe(404);
  });

  it("404s when STATUS_TOKEN is unset, so a deploy that never opted in has no extra surface", async () => {
    const off: Env = { ...env, STATUS_TOKEN: undefined };
    expect((await worker.fetch(get(STATUS), off)).status).toBe(404);
    expect((await worker.fetch(get("anything"), off)).status).toBe(404);
  });

  it("does NOT accept AUTH_TOKEN on the status route", async () => {
    // If it did, the split would be decorative in one direction.
    expect((await worker.fetch(get("the-connector-token"), env)).status).toBe(404);
  });

  it("does NOT accept STATUS_TOKEN on the MCP route", async () => {
    // The whole point: this credential must never reach recall.
    const req = new Request(`https://w.example/mcp/${STATUS}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect((await worker.fetch(req, env)).status).toBe(404);
  });

  it("405s a write method rather than treating it as a read", async () => {
    const res = await worker.fetch(get(STATUS, "POST"), env);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toContain("GET");
  });

  it("serves the counts to a correct token", async () => {
    const fake = fakeGitHub({ discovered: [], stores: {} });
    vi.stubGlobal("fetch", fake.fetch);
    const res = await worker.fetch(get(STATUS), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body: any = await res.json();
    // Top-level `counts` -- the consumer reads body.counts, not the MCP
    // envelope's result.structuredContent.counts.
    expect(body.counts).toBeDefined();
    expect(typeof body.counts.team_active).toBe("number");
    expect(typeof body.counts.org_active).toBe("number");
  });

  it("never echoes either token", async () => {
    const body = await (await worker.fetch(get("nope"), env)).text();
    expect(body).not.toContain(STATUS);
    expect(body).not.toContain("the-connector-token");
  });

  it("does not let the status route be cached by a shared cache", async () => {
    const fake = fakeGitHub({ discovered: [], stores: {} });
    vi.stubGlobal("fetch", fake.fetch);
    const res = await worker.fetch(get(STATUS), env);
    expect(res.headers.get("cache-control")).toContain("private");
    expect(res.headers.get("cache-control")).toContain("no-store");
  });
});
