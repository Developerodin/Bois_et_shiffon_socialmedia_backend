# Pinterest: sandbox switch, create a board from the panel, clear disabled reasons (2026-11-30)

Branch `pinterest-boards` in server and web. No migration, no `shared/` change.

## Why
The owner's Pinterest app is on Trial access: `POST api.pinterest.com/v5/pins` answers 403 "Apps with Trial access may
not create Pins in production … use API Sandbox". The publish panel also leaves people stuck when an account has no
board ("Create one on Pinterest, then reopen this post") and says why Publish is disabled only in a small grey hint.

## Finding that changes the brief
The brief assumed the sandbox takes production OAuth tokens. Pinterest's sandbox page
(https://dev.pinterest.com/docs/developer-tools/sandbox/) says: "You cannot use the Sandbox token in your production
environment, nor can you use a production token for Sandbox", and that a sandbox token comes from the OAuth flow by
calling `https://api-sandbox.pinterest.com/v5/oauth/token`. The v5 OpenAPI marks `/oauth/token` `x-sandbox: enabled`.
So the token exchange, the refresh and the connect-time `user_account` read follow the same base as everything else;
only the authorize page (`www.pinterest.com/oauth/`) stays. Changing the base means reconnecting every Pinterest
account (old tokens answer 401: publishing marks the account "Needs reconnect"; a refresh refused does the same).

## Tasks
1. **Base, read in one place** — `server/integrations/pinterest-api.ts`: `pinterestApi()` reads `PINTEREST_API_BASE`
   (default `https://api.pinterest.com/v5`), parses with `new URL`, accepts only origin `https://api.pinterest.com` or
   `https://api-sandbox.pinterest.com` with path `/v5` (trailing slash ok), no credentials, query or hash; anything
   else throws. Called by publishers (Pin, boards list, board create), channel analytics (only for Pinterest),
   providers (token exchange, refresh, user_account), and `assertPinterestApi()` at api/worker startup (all
   environments, not only production). TDD: accepted/refused values incl. `api.pinterest.com.evil.io`, `http://`,
   `/v4`, userinfo.
   - Pin create resolves the base before `beforePublish`, so a bad env never lands after the irreversible step.
2. **Boards list follows the bookmark** (sandbox can return an empty page with a bookmark): page_size 100, at most 5
   pages. TDD.
3. **Create a board** — `createPinterestBoard(token, { name, privacy })` in publishers (POST `/boards`, JSON body
   `{ name, privacy }`), and `POST …/connections/[connectionId]/pinterest/boards`: `publish.execute` (the publish
   permission), zod `{ name: trim 1–50, privacy: PUBLIC|SECRET }`, connection by id + workspace + brand + PINTEREST +
   ACTIVE (else 404), `hitRateLimit("pin-board:<user>", 20 / hour)`, answers `201 { id, name }`. Errors: 401 →
   reconnect message; 429 → busy; other 4xx → "Pinterest refused the board: <their message>" (Trial 403 shown as
   Pinterest says it); timeout/5xx → "Pinterest didn't answer. Check Pinterest before trying again: the board may have
   been made." (502). TDD with fetch and the DB mocked.
4. **Secret boards need their scopes** — Pinterest scopes `boards:read_secret`, `boards:write_secret`,
   `pins:write_secret` exist; without them a secret board can't be created, listed or pinned to. Added to the connect
   scopes (takes effect on reconnect, which the sandbox switch needs anyway). Separate commit so it can be dropped.
5. **Web: "+ New board"** under Board in the publish form: inline name field (maxLength 50), "Secret board" checkbox,
   Create (`type="button"`, Enter in the field creates instead of submitting the publish form), Cancel. On success the
   board joins that account's list (kept locally per account and merged into each reload, so a poll doesn't drop it)
   and is selected. On failure the error shows inline (destructive, role=alert). Focus moves to the field on open and
   back to the toggle on close.
6. **Web: visible disabled reasons** — a pure `publishBlocker()` in `components/workspace/release.ts` (tested) returns
   the reason; the form shows it as a visible line with an icon, linked by `aria-describedby`. Boards: loading /
   couldn't load / none yet ("create one below") / not chosen. Also images, links, video link, upload in progress,
   time missing or past. Approve's `approve-why`, the upload button at its maximum and "Posted by hand" on a studio
   reel without a link get the same visible line.

## Not done (said in the report)
- A needs-reconnect Pinterest account isn't in the payload (`releaseState` lists ACTIVE only); the existing "Connect an
  account … Open Connections" line covers it. Adding it would be a server payload change.
- Sandbox Pin links point at `www.pinterest.com/pin/<id>/`, which only the developer can see.

## Four-lens review of this plan
- **Correctness**: OAuth must follow the base (above). Base resolved before `beforePublish`. Boards created on the
  page survive the panel's reloads. Enter inside the new-board field must not arm "Confirm: post".
- **Security**: exact origin check via `URL`, not a prefix (`api.pinterest.com.evil.io`). Connection looked up within
  the tenant and ACTIVE; permission is the publish one; rate limited per user; name length capped server-side; the
  token stays in the Authorization header; Pinterest's error text is shown (as publishing already does) but never
  logged with the token.
- **Performance**: board list pages bounded (5 × 100). One extra Pinterest call per created board. The env is parsed per
  call (a string parse; no cache needed).
- **Maintainability**: one getter; the route follows the existing brand-route + zod + problemResponse pattern; reasons
  in one pure function the tests cover; no new dependency.
