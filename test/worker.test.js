// Unit tests for the sign-in Worker. GitHub is replaced by a fake `fetch`, so
// these run offline with plain Node (`npm test`).

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const env = { GITHUB_CLIENT_ID: "test-client", GITHUB_CLIENT_SECRET: "test-secret" };
const W = "https://opr.example.workers.dev";
const SITE = "https://site.example";
const REPO = "alice/paper";
const REPO_ID = 42;

// ---- fake GitHub -----------------------------------------------------------

let gh; // per-test behaviour and a log of calls

beforeEach(() => {
  gh = {
    origins: { [REPO]: [SITE] }, // peer-review.json per repo
    exchange: { access_token: "ghu_token", token_type: "bearer", expires_in: 28800, refresh_token: "ghr_x" },
    installations: [{ id: 1 }],
    repos: { 1: { total_count: 1, repositories: [{ id: REPO_ID, full_name: REPO }] } },
    repoInfo: { [REPO]: { id: REPO_ID, full_name: REPO, private: false } },
    calls: [],
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    gh.calls.push({ url, method: init.method || "GET", body: init.body });
    const raw = /^https:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/HEAD\/\.github\/peer-review\.json$/.exec(url);
    if (raw) {
      // GitHub treats owner/name case-insensitively.
      const o = gh.origins[raw[1].toLowerCase()];
      return o ? Response.json({ origins: o }) : new Response("404", { status: 404 });
    }
    if (url === "https://github.com/login/oauth/access_token") return Response.json(gh.exchange);
    if (url === "https://api.github.com/user/installations?per_page=100") {
      return Response.json({ installations: gh.installations });
    }
    const inst = /^https:\/\/api\.github\.com\/user\/installations\/(\d+)\/repositories/.exec(url);
    if (inst) return Response.json(gh.repos[inst[1]] || { total_count: 0, repositories: [] });
    const repoMeta = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)$/.exec(url);
    if (repoMeta) {
      const info = gh.repoInfo[repoMeta[1].toLowerCase()];
      return info ? Response.json(info) : new Response("404", { status: 404 });
    }
    if (url === `https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/token`) {
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
});

// ---- helpers ---------------------------------------------------------------

const b64u = (s) => Buffer.from(s).toString("base64url");
const state = (o) => b64u(JSON.stringify({ repo: REPO, repo_id: REPO_ID, return_to: `${SITE}/paper.html`, nonce: "n", ...o }));
const call = (path, init) => worker.fetch(new Request(W + path, init), env);
const callback = (st, code = "the-code") => call(`/callback?code=${code}&state=${st}`);

async function ticketFor(o = {}) {
  const res = await callback(state(o));
  assert.equal(res.status, 302);
  return new URL(res.headers.get("Location")).searchParams.get("pr_ticket");
}

const token = (body, origin = SITE) =>
  call("/token", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify(body),
  });

const tokenBody = async (o = {}) => ({
  code: "the-code", code_verifier: "verifier", repo: REPO, repo_id: REPO_ID,
  ticket: await ticketFor(), ...o,
});

// ---- tests -----------------------------------------------------------------

test("preflight allows any origin", async () => {
  const res = await call("/token", { method: "OPTIONS" });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
});

test("callback redirects to a listed origin with code, state and ticket", async () => {
  const st = state();
  const res = await callback(st);
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("Location"));
  assert.equal(loc.origin + loc.pathname, `${SITE}/paper.html`);
  assert.equal(loc.searchParams.get("pr_code"), "the-code");
  assert.equal(loc.searchParams.get("pr_state"), st);
  assert.match(loc.searchParams.get("pr_ticket"), /^[A-Za-z0-9_-]{43}$/);
});

test("callback refuses an origin the repo does not list", async () => {
  for (const return_to of ["https://evil.example/", "https://site.example:8443/", "https://sub.site.example/"]) {
    const res = await callback(state({ return_to }));
    assert.equal(res.status, 403, return_to);
    assert.equal(res.headers.get("Location"), null);
  }
});

test("callback refuses when the repo has no config file", async () => {
  const res = await callback(state({ repo: "bob/other" }));
  assert.equal(res.status, 403);
});

test("callback passes a GitHub error back to the page", async () => {
  const res = await call(`/callback?error=access_denied&state=${state()}`);
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("Location"));
  assert.equal(loc.searchParams.get("pr_error"), "access_denied");
  assert.equal(loc.searchParams.get("pr_ticket"), null);
});

test("callback rejects malformed state and unsafe return URLs", async () => {
  assert.equal((await call("/callback?code=x")).status, 400);
  assert.equal((await callback("not-json")).status, 400);
  assert.equal((await callback(state({ repo: "../x" }))).status, 400);
  assert.equal((await callback(state({ repo: "a/.." }))).status, 400);
  assert.equal((await callback(state({ repo_id: "42" }))).status, 400);
  assert.equal((await callback(state({ return_to: "javascript:alert(1)" }))).status, 400);
  assert.equal((await callback(state({ return_to: "http://evil.example/" }))).status, 400);
  assert.equal((await callback(state({ return_to: "https://u:p@site.example/" }))).status, 400);
});

test("token: happy path returns a token and no refresh token", async () => {
  const res = await token(await tokenBody());
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.access_token, "ghu_token");
  assert.equal(j.expires_in, 28800);
  assert.equal(j.repo, REPO);
  assert.equal(j.repo_id, REPO_ID);
  assert.equal("refresh_token" in j, false);
  const ex = gh.calls.find((c) => c.url.endsWith("/login/oauth/access_token"));
  const sent = JSON.parse(ex.body);
  assert.equal(sent.repository_id, REPO_ID);
  assert.equal(sent.redirect_uri, `${W}/callback`);
  assert.equal(sent.code_verifier, "verifier");
});

test("token: forged ticket is refused before GitHub is called", async () => {
  const res = await token({ code: "x", code_verifier: "y", repo: REPO, repo_id: REPO_ID, ticket: "AAAA" });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, "invalid_ticket");
  assert.equal(gh.calls.some((c) => c.url.includes("access_token")), false);
});

test("token: a ticket is bound to its code, repo and repo id", async () => {
  for (const o of [{ code: "other" }, { repo: "alice/other" }, { repo_id: 43 }]) {
    const res = await token(await tokenBody(o));
    assert.equal(res.status, 403, JSON.stringify(o));
    assert.equal((await res.json()).error, "invalid_ticket");
  }
});

test("token: repo name case does not matter for the ticket", async () => {
  const res = await token(await tokenBody({ repo: "Alice/Paper" }));
  // Ticket check passes; the scope check compares case-insensitively too.
  assert.equal(res.status, 200);
});

test("token: Origin must be listed by the repo", async () => {
  for (const origin of [null, "https://evil.example"]) {
    const res = await token(await tokenBody(), origin);
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, "origin_not_declared");
  }
});

test("token: invalid input is rejected", async () => {
  const bad = await call("/token", { method: "POST", headers: { Origin: SITE }, body: "{" });
  assert.equal((await bad.json()).error, "invalid_json");
  for (const o of [{ repo_id: "42" }, { repo: "../x" }, { code: "" }, { ticket: "x".repeat(129) }]) {
    const res = await token({ ...(await tokenBody()), ...o });
    assert.equal(res.status, 400, JSON.stringify(o));
  }
});

test("token: GitHub exchange errors are passed through", async () => {
  gh.exchange = { error: "bad_verification_code", error_description: "expired" };
  const res = await token(await tokenBody());
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "bad_verification_code", error_description: "expired" });
});

test("token: outside reviewer (no user installations) succeeds for matching public repo", async () => {
  gh.installations = [];
  const res = await token(await tokenBody());
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.access_token, "ghu_token");
  assert.equal(j.repo, REPO);
  assert.equal(j.repo_id, REPO_ID);
});

test("token: outside reviewer with empty installation succeeds for matching public repo", async () => {
  gh.installations = [{ id: 9 }];
  gh.repos[9] = { total_count: 0, repositories: [] };
  const res = await token(await tokenBody());
  assert.equal(res.status, 200);
});

// The scope check: anything other than the one expected repo (or 0 reachable
// installations for a matching public repo) is refused and the token revoked.
const scopeCases = {
  "no installations and repo not found": () => { gh.installations = []; delete gh.repoInfo[REPO]; },
  "no installations and private repo": () => { gh.installations = []; gh.repoInfo[REPO].private = true; },
  "no installations and wrong repo id": () => { gh.installations = []; gh.repoInfo[REPO].id = 43; },
  "no installations and wrong repo name": () => { gh.installations = []; gh.repoInfo[REPO].full_name = "alice/other"; },
  "too many installations": () => { gh.installations = Array.from({ length: 21 }, (_, i) => ({ id: i + 1 })); },
  "two repos in one installation": () => { gh.repos[1] = { total_count: 2, repositories: [{ id: REPO_ID, full_name: REPO }, { id: 7, full_name: "alice/x" }] }; },
  "a second installation": () => { gh.installations.push({ id: 2 }); gh.repos[2] = { total_count: 1, repositories: [{ id: 7, full_name: "bob/y" }] }; },
  "wrong repo id": () => { gh.repos[1].repositories[0].id = 43; },
  "wrong repo name": () => { gh.repos[1].repositories[0].full_name = "alice/other"; },
  "missing total_count": () => { gh.repos[1] = { repositories: gh.repos[1].repositories }; },
};
for (const [name, setup] of Object.entries(scopeCases)) {
  test(`token: scope check fails closed (${name}) and revokes`, async () => {
    const body = await tokenBody();
    setup();
    const res = await token(body);
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, "scope_check_failed");
    const revoke = gh.calls.find((c) => c.method === "DELETE");
    assert.ok(revoke, "token revoked");
    assert.deepEqual(JSON.parse(revoke.body), { access_token: "ghu_token" });
  });
}

test("unknown routes and methods", async () => {
  assert.equal((await call("/")).status, 404);
  assert.equal((await call("/token")).status, 405);
  assert.equal((await call("/callback", { method: "POST" })).status, 404);
});
