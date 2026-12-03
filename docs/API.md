# OPR coordinator: integration guide

How a site or the Quarto peer-review extension signs reviewers in with GitHub
and gets a token for creating and updating GitHub Discussions on one repo.

The machine-readable spec for the Worker's endpoints is
[`openapi.yaml`](openapi.yaml).

| | |
|---|---|
| Worker base URL | `https://opr.feverest.workers.dev` |
| GitHub App | OPR coordinator, client ID `Iv23liLNA0bBYs7JayJ2` |
| Token lifetime | 8 hours (`expires_in: 28800`), no refresh |
| Token reach | one repository, Discussions read/write (plus metadata read) |

## 1. How it fits together

```mermaid
sequenceDiagram
  participant P as Page (site)
  participant G as GitHub
  participant W as Worker
  P->>G: GET /login/oauth/authorize (state, PKCE challenge)
  G->>W: GET /callback?code&state
  W->>G: GET raw .github/peer-review.json
  W->>P: 302 return_to?pr_code&pr_state&pr_ticket
  P->>W: POST /token {code, code_verifier, repo, repo_id, ticket}
  W->>G: exchange code (repository_id = repo_id)
  W->>G: check token reaches exactly that repo
  W->>P: 200 {access_token, expires_in}
  P->>G: POST /graphql (Bearer access_token)
```

The page talks to the Worker twice: once indirectly, when GitHub sends the
browser to `/callback`, and once directly, when it calls `POST /token`.
After that it calls GitHub's API directly. The Worker stores nothing.

## 2. Configuration

### What each site needs to know at build time

| Setting | Example | Notes |
|---|---|---|
| `worker` | `https://opr.feverest.workers.dev` | No trailing slash |
| `client_id` | `Iv23liLNA0bBYs7JayJ2` | Public |
| `repo` | `alice/my-book` | `owner/name` of the repo holding the discussions |
| `repo_id` | `1480275006` | Numeric `id` from `GET https://api.github.com/repos/alice/my-book`. Look it up at build time; it doesn't change when the repo is renamed. |

### What each site owner must do

1. Make the repo **public** and turn on **Discussions** (Settings → General →
   Features).
2. Install the **OPR coordinator** GitHub App on that repo.
3. Commit `.github/peer-review.json` to the default branch:

   ```json
   { "origins": ["https://alice.github.io"] }
   ```

   Origins are scheme and host (and port, if not the default) only, with no
   path. Only `https:` is accepted, apart from `http://localhost` and
   `http://127.0.0.1` for local previews (for example
   `"http://localhost:4200"`). At most the first 20 entries are read. The
   Worker caches the file for up to 5 minutes.

## 3. Sign-in flow (browser)

### Step 1: start sign-in

1. Generate a PKCE `code_verifier`: 32 random bytes, base64url-encoded
   (43 characters). Its `code_challenge` is base64url(SHA-256(verifier)).
2. Generate a random `nonce`.
3. Save both in `sessionStorage`.
4. Build `state`: base64url, without padding, of the UTF-8 JSON

   ```json
   { "repo": "alice/my-book", "repo_id": 1480275006,
     "return_to": "https://alice.github.io/my-book/ch1.html", "nonce": "…" }
   ```

   `return_to` is the current page URL, with any old `pr_*` parameters
   removed. Its origin must be listed in `peer-review.json`. Limits: the
   encoded `state` must be ≤ 4096 characters, and `return_to` ≤ 2048.
5. Send the browser to:

   ```
   https://github.com/login/oauth/authorize
     ?client_id=Iv23liLNA0bBYs7JayJ2
     &redirect_uri=https://opr.feverest.workers.dev/callback
     &state=<state>
     &code_challenge=<challenge>
     &code_challenge_method=S256
   ```

   If the user has already authorized the app, GitHub redirects straight
   back without showing a prompt.

### Step 2: `GET /callback` (GitHub calls this; the page never does)

The Worker reads `state`, fetches the repo's `peer-review.json`, and checks
that the origin of `return_to` is listed.

- **Origin listed**: 302 to `return_to` with these parameters added:
  - success: `pr_code`, `pr_state` (the original `state`, unchanged), and
    `pr_ticket`
  - user cancelled or GitHub reported an error: `pr_error` (for example
    `access_denied`, or `no_code`) and `pr_state`
- **Anything else**: the user is left on a plain-text error page from the
  Worker, and nothing comes back to the site.

  | Status | Body | Cause |
  |---|---|---|
  | 400 | `Missing state.` / `Malformed state.` / `Invalid state.` | `state` absent, not base64url JSON, bad `repo` or `repo_id`, or `return_to` missing |
  | 400 | `Invalid return URL.` | `return_to` isn't a URL, isn't https (or localhost), or contains credentials |
  | 403 | `<origin> is not listed in .github/peer-review.json of <repo>. Sign-in refused.` | Config file missing, the repo is private, the origin isn't listed, or the config change is still in the 5-minute cache |

Because a failure here is a dead end the site can't detect, validate
`repo`, `repo_id` and `return_to` before redirecting.

### Step 3: handle the return

On page load, if `pr_state` is present:

1. Decode `pr_state` and check that its `nonce` matches the one in
   `sessionStorage`. If it doesn't, discard everything. Delete the stored
   nonce either way.
2. Remove all `pr_*` parameters with `history.replaceState` **before** loading
   anything third-party, so the code doesn't leak through `Referer`.
3. If `pr_error` is present, show "sign-in cancelled or failed" and stop.
4. Otherwise call `POST /token` (step 4).

### Step 4: `POST /token`

```http
POST https://opr.feverest.workers.dev/token
Content-Type: application/json

{
  "code": "<pr_code>",
  "code_verifier": "<from sessionStorage>",
  "repo": "alice/my-book",
  "repo_id": 1480275006,
  "ticket": "<pr_ticket>"
}
```

- `repo_id` must be a JSON **number**, not a string.
- `repo` and `repo_id` must be the same values as in `state`, because the
  ticket is bound to them.
- The browser's `Origin` header must be one of the origins in the repo's
  `peer-review.json`. Calls from servers or `curl` without that header are
  refused.
- CORS allows any origin. Preflight is `OPTIONS /token` → 204.

**200 OK**

```json
{
  "access_token": "ghu_…",
  "token_type": "bearer",
  "expires_in": 28800,
  "repo": "alice/my-book",
  "repo_id": 1480275006
}
```

No refresh token is returned.

**Errors** are JSON `{ "error": "…", "error_description"?: "…" }`:

| Status | `error` | Meaning | What the page should do |
|---|---|---|---|
| 400 | `invalid_json` | Body isn't JSON | Bug in the client |
| 400 | `invalid_request` | A field is missing, too long, or the wrong type (`repo_id` must be a positive integer) | Bug in the client |
| 403 | `invalid_ticket` | Ticket doesn't match `code` + `repo` + `repo_id` | Start sign-in again |
| 403 | `origin_not_declared` | The request's `Origin` isn't in `peer-review.json` | Config problem; tell the site owner |
| 400 | `bad_verification_code` | GitHub: code expired (about 10 minutes) or already used | Start sign-in again |
| 400 | `redirect_uri_mismatch`, `incorrect_client_credentials`, other GitHub `error` values | GitHub rejected the exchange; passed through with `error_description` | Show the error; report it to the Worker operator |
| 400 | `exchange_failed` | GitHub returned no token and no error | Retry once, then report |
| 403 | `scope_check_failed` | The token couldn't be confirmed as limited to exactly this repo, so the Worker revoked it. Most often: the app isn't installed on the repo, or the user can reach more than 20 installations of the app | Tell the user the app isn't set up for this repo; don't retry in a loop |
| 502 | `bad_gateway` | Couldn't reach GitHub | Retry later |
| 404 / 405 | `not_found` / `method_not_allowed` | Wrong path or method | Bug in the client |

Codes are single-use: don't retry `POST /token` with the same code after a
response has come back.

## 4. Using the token

Call GitHub's GraphQL API directly from the browser:

```http
POST https://api.github.com/graphql
Authorization: Bearer <access_token>
Content-Type: application/json
```

The token works only on the one repo it was issued for. Useful operations:

```graphql
# Repo node ID and discussion categories (do this once per session)
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    id
    discussionCategories(first: 25) { nodes { id name slug } }
  }
}

mutation($repositoryId: ID!, $categoryId: ID!, $title: String!, $body: String!) {
  createDiscussion(input: {repositoryId: $repositoryId, categoryId: $categoryId,
                           title: $title, body: $body}) {
    discussion { id number url }
  }
}

mutation($id: ID!, $body: String!) {
  updateDiscussion(input: {discussionId: $id, body: $body}) { discussion { id } }
}

mutation($discussionId: ID!, $body: String!, $replyToId: ID) {
  addDiscussionComment(input: {discussionId: $discussionId, body: $body,
                               replyToId: $replyToId}) {
    comment { id url }
  }
}

mutation($id: ID!, $body: String!) {
  updateDiscussionComment(input: {commentId: $id, body: $body}) { comment { id } }
}
```

### Lifetime and storage

- Keep the token in memory or in `sessionStorage`. Don't use `localStorage`,
  and never log it.
- Work out expiry as `now + expires_in`. If a GitHub call returns **401**, or
  the token has expired, throw it away and repeat the sign-in flow. There is
  no refresh.
- Keep review drafts in `localStorage` so a sign-in round trip loses nothing.

## 5. Reference implementation

A minimal, dependency-free version of the browser side:

```js
const CFG = {
  worker: "https://opr.feverest.workers.dev",
  clientId: "Iv23liLNA0bBYs7JayJ2",
  repo: "alice/my-book",
  repoId: 1480275006,
};

const b64u = (bytes) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const randB64u = (n) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const fromB64u = (s) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export async function signIn() {
  const verifier = randB64u(32);
  const challenge = b64u(new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const nonce = randB64u(16);
  sessionStorage.setItem("pr_verifier", verifier);
  sessionStorage.setItem("pr_nonce", nonce);

  const here = new URL(location.href);
  for (const k of [...here.searchParams.keys()]) {
    if (k.startsWith("pr_")) here.searchParams.delete(k);
  }
  const state = b64u(new TextEncoder().encode(JSON.stringify({
    repo: CFG.repo, repo_id: CFG.repoId, return_to: here.toString(), nonce,
  })));

  const u = new URL("https://github.com/login/oauth/authorize");
  u.searchParams.set("client_id", CFG.clientId);
  u.searchParams.set("redirect_uri", CFG.worker + "/callback");
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  location.assign(u.toString());
}

// Call once on page load. Resolves to a token, null if this isn't a
// sign-in return, or throws an Error with the Worker's error code.
export async function completeSignIn() {
  const url = new URL(location.href);
  const q = url.searchParams;
  if (!q.has("pr_state")) return null;

  const code = q.get("pr_code"), ticket = q.get("pr_ticket");
  const err = q.get("pr_error"), rawState = q.get("pr_state");
  for (const k of [...q.keys()]) if (k.startsWith("pr_")) q.delete(k);
  history.replaceState(history.state, "", url.toString());

  const expected = sessionStorage.getItem("pr_nonce");
  sessionStorage.removeItem("pr_nonce");
  let state;
  try { state = JSON.parse(new TextDecoder().decode(fromB64u(rawState))); }
  catch { throw new Error("bad_state"); }
  if (!expected || state.nonce !== expected) throw new Error("nonce_mismatch");
  if (err) throw new Error(err);

  const res = await fetch(CFG.worker + "/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code, ticket,
      code_verifier: sessionStorage.getItem("pr_verifier"),
      repo: state.repo, repo_id: state.repo_id,
    }),
  });
  sessionStorage.removeItem("pr_verifier");
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(data.error || `http_${res.status}`);

  const token = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  sessionStorage.setItem("pr_token", JSON.stringify(token));
  return token;
}

export async function gql(token, query, variables) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token.value}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (res.status === 401) { sessionStorage.removeItem("pr_token"); throw new Error("reauth"); }
  const body = await res.json();
  if (body.errors) throw new Error(body.errors.map((e) => e.message).join("; "));
  return body.data;
}
```

## 6. Status and open questions

- **Verified (2 Dec 2026):** CORS preflight, forged-ticket rejection, and
  `/callback` refusing unlisted origins (including a different port or
  scheme on localhost) while redirecting with a ticket for a listed one.
- **Not yet verified:** a live sign-in end to end, the token being confined
  to one repo, and `scope_check_failed` with revocation when the app isn't
  installed. These are the brief's must-pass checks 1–3.
- **Reviewers who aren't collaborators:** `GET /user/installations` only
  lists installations the user has explicit access to, so outside reviewers on
  a public repo see 0 repositories there. When `total === 0` (meaning the
  token reaches none of the reviewer's own installations), the scope check
  confirms via `GET /repos/<repo>` that the target is a public repository
  matching `repo` and `repo_id`. Any unexpected repository under
  `GET /user/installations` still fails with `scope_check_failed` and revokes
  the token.
