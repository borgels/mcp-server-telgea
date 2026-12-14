# Changelog

## 0.8.0

- Gateway: answers in a fixed form. A tool can now declare the form of its
  answer, and the catalog and `telgeaGatewayTools` carry it as
  `outputSchema` (JSON Schema, object root). The gateway checks the final,
  redacted answer against it: one that fits comes as `structuredContent`, one
  that does not goes on as text only, without `structuredContent`, behind
  `OUTPUT_NOT_IN_FORM_NOTE`.
- `get_usage_analytics` has a fixed form. Telgea's buckets (`usage`,
  `metadata`) are as before, except that every series and summary is now
  there, `null` when Telgea left it out, and the answer adds the `period`, the filters, `totals` over the whole window
  (data in bytes, calls in seconds and SMS as a count, local and
  international), `dataByRegion`, one row per interval (`intervals`,
  `intervalCount`) and `complete`, false when Telgea left a series or a number
  out (that total is then `null`). The highest and lowest interval in
  `metadata`, which were dropped before, are now passed on.
- New read tool `get_usage_by_user`: who used the most in a period. It reads
  the subscriptions, then Telgea's monthly usage totals once per person (at
  most 100 people per call, five at a time), and ranks them by data (default),
  calls, international calls or SMS. Every row holds every measure, with data
  per region; `totals` cover everyone read, `personCount`, `readCount` and
  `rowCount` say how many, and `complete` is false when not everyone could be
  listed or read (also when Telgea counts more subscriptions than it lists).
  Telgea's request limit (429) stops the requests not yet sent; a refused key
  or one without access to usage (401 or 403) stops at once and fails the
  call, and so does any failure when nobody could be read. Never single calls or messages, and no prices.

## 0.7.1

- No answer from Telgea is stored anymore. The MCP server no longer reuses
  GET answers for 60 seconds: every call reads fresh from Telgea, so two calls
  in a row see the data as it is at each call. `TELGEA_CACHE_TTL_MS` is gone
  and ignored when set. The gateway already kept no cache and is unchanged.
- CI: every checkout runs with `persist-credentials: false`, so the job's token
  is not left in the checked-out repository.

## 0.7.0

- Gateway: four new tools, off by default like every change, for ordering and
  ending subscriptions and lines.
  - `order_user_plan` (`write`) sends `POST /v1/user-plans` with only the user
    and the market, for a user without a subscription; `order_line` (`write`)
    sends `POST /v1/numbers` with the user, the market and
    `additionalNumber: true`, for a user whose subscription is active and not
    ending, and who has no other number still being set up (`PENDING`,
    `PROVISIONING` or no state yet, read from `GET /v1/numbers?userId`), so a
    retry after a lost answer cannot buy a second number. Both are billed under the organisation's existing Telgea contract;
    no price, billing entity, payment method or recipient can be given. Each
    reads first and refuses, sending nothing, what does not fit, and reads
    back the status (or state) after, `"unknown"` when that read fails.
  - `terminate_user_plan` and `terminate_line` (`destructive`) send
    `POST .../termination` with only the date (today or later; never
    `deleteUser`). Each reads first and refuses, sending nothing, what is not
    in service or already scheduled to end; returns what was there in
    `before` (with `linesTruncated` and `lineCount` when Telgea counts more
    than the 100 lines listed); and reads again after: `termination: "scheduled"` with
    `scheduledEnd` only when Telgea shows the end date, otherwise
    `"unknown"` with a fixed note. Telgea suspends the lines on the date,
    switches them off 14 days later, does not prorate billing, and has no way
    to undo a termination.
- The embedded client refuses any change that is not on its fixed list
  (`GATEWAY_WRITES`), method and path, before anything is sent.

## 0.6.0

- Gateway: new tool `remove_cost_threshold` (`riskLevel: 'destructive'`, off
  by default like every change). It reads the cost thresholds first and
  refuses, sending nothing, when the cap of that usage type and scope
  (organisation, team or user) is not there or the answer has no list; it
  then sends `DELETE /v1/cost-thresholds` with the usage type and scope, and
  reads again: `removed: true` only when the cap is gone, otherwise
  `removed: "unknown"` with a fixed note. The answer gives the removed cap in
  `before` (amount, currency, usage type and scope), so it can be set again,
  and, since it is not documented whether a removal without `teamId` or
  `userId` reaches only the organisation's cap, every cap of the usage type is
  read before and after, and any other that disappeared is listed in
  `alsoGone`.
- `TelgeaGatewayClient.remove` sends a DELETE with a query; the read-only view
  refuses it.

## 0.5.1

- Licensor and copyright holder corrected to Borgels Services ApS in `LICENSE`,
  `NOTICE` and `CONTRIBUTING.md`. The license is unchanged (FSL-1.1-ALv2).

## 0.5.0

- License changed from Apache-2.0 to the Functional Source License, Version 1.1,
  ALv2 Future License (FSL-1.1-ALv2). You may read, run, modify and use the code
  internally and contribute changes; offering it as a competing commercial
  product or service is not allowed. Each version becomes Apache-2.0 two years
  after its release. Versions released before 0.5.0 remain under Apache-2.0
  (see `NOTICE`).
- Published to npm and the MCP Registry from tagged releases.

## 0.4.0

- Gateway error results carry failure metadata: when Telgea answered with an HTTP error or a redirect (which is not followed), the result has `failure: { httpStatus, requestId? }`, so a host can count failures by status without reading their text. `requestId` is Telgea's id from a response header (`REQUEST_ID_HEADERS`), never from the body, kept only when it is a hex id of 8 to 64 characters (one run of hex digits, or groups of four or more joined by single hyphens, as in a UUID) and does not hold the shape of a personal number. It is checked again after redaction, so an id that shared a piece with the key is dropped. Never the body, Telgea's error code or message. The helpers are in `src/errors.ts` (`vendorRequestId`, `requestIdFrom`, `failureMetadata`).

## 0.3.0

- New package export `./gateway` in the shape of `mcp-server-template`: `createTelgeaGateway`, `telgeaGatewayTools` and the frozen `telgeaToolCatalog` (with `upstream` and `broad`). The key comes only from the host, no `TELGEA_*` variable is read, the address is fixed to `https://api.telgea.com`, redirects are never followed, and there is no cache or budget between calls.
- Host policy (writes, disabled tools, audit sink), a call scope per call, redaction per instance, key admission and the sink check.
- 14 narrow reads and 3 reversible changes (cost threshold, data restriction, line suspension). Answers are projected onto allowlisted fields: SIM data (ICCID, activation code, PIN, PUK) is never returned, and SIM credentials, port-ins, raw usage records, live network data, orders, terminations and deletions are not in the gateway.
- The MCP server's own tools are unchanged.

## 0.2.0

### Upgrade notes

- The HTTP server refuses to start on a non-loopback bind (`MCP_HTTP_HOST`/`HOST`
  other than 127.0.0.1/localhost/::1), or with `MCP_ALLOW_ANY_ORIGIN=true`, unless
  `MCP_HTTP_TOKEN` is set. `MCP_HTTP_ALLOW_UNAUTHENTICATED=true` is an explicit
  escape hatch for networks restricted by other means.
- `MCP_HTTP_TOKEN` must be at least 32 printable ASCII characters
  (e.g. `openssl rand -hex 32`).
- `TELGEA_DAILY_REQUEST_BUDGET`, `TELGEA_CACHE_TTL_MS`, `TELGEA_TIMEOUT_MS`, `PORT`,
  `MCP_MAX_BODY_BYTES` and the boolean `MCP_*` flags are validated as integers /
  booleans; invalid values stop the server at startup. A blank
  `TELGEA_DAILY_REQUEST_BUDGET` now means the default (1000).
- Ranges: `TELGEA_DAILY_REQUEST_BUDGET` at least 1, `TELGEA_CACHE_TTL_MS` 0-86400000
  (24 hours), `TELGEA_TIMEOUT_MS` 1-600000 (10 minutes). A larger value that was
  previously accepted now stops the server at startup.
- The HTTP server validates the Telgea client configuration at startup.
- New optional variables: `MCP_HTTP_ALLOW_UNAUTHENTICATED`, `MCP_ALLOWED_HOSTS`,
  `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS`.

### Changes

- HTTP: 401 responses carry `WWW-Authenticate: Bearer`; invalid JSON gets 400
  (JSON-RPC parse error) instead of 500; oversized bodies get 413 before the body
  is read when `Content-Length` is too large.
- HTTP: failed authentication is counted per client address; after the limit
  further failures get 429 with `Retry-After`. Valid tokens are never throttled.
- HTTP: `Host` header check on loopback binds; `GET /healthz`; graceful shutdown
  on SIGTERM/SIGINT; one log line per rejected request.
- Telgea client: redirects are never followed, so `x-api-key` is only sent to
  `TELGEA_BASE_URL`. Error bodies are read up to 64 KB; the key is redacted by
  value before error text is truncated; query strings are not included in error
  URLs.
- The server reports the package version.
- Dependencies updated within their ranges; container images are published only
  after CI passes, with SBOM and provenance attestations.

## 0.1.0

Initial release.

- Read tools for users, teams, user plans, lines (numbers), live connection
  status, port-ins, usage records, usage analytics, data pools, rates and
  cost thresholds.
- Direct writes behind TELGEA_ENABLE_WRITES: users, teams, cost thresholds,
  line suspension and mobile-data restriction.
- Two-step prepare/commit for plans, lines, SIM replacement, port-ins,
  terminations and user deletion: HMAC-signed preview, 15-minute expiry,
  bound to the preparing user, allowlisted steps, and an Idempotency-Key
  derived from the operation hash so a repeated commit is replayed rather
  than executed twice. Port-ins are validated with Telgea at prepare.
- eSIM activation codes and PIN/PUK redacted from every read; only
  telgea_get_sim_credentials returns them, behind TELGEA_ENABLE_SIM_SECRETS.
- Rolling 24-hour request budget (Telgea allows 1000/key/day), optionally
  persisted; short GET cache cleared on writes; one retry on 503.
- JSONL audit with the gateway-verified user (X-MCP-User) and hashed targets.
- Stateless streamable HTTP transport with constant-time bearer auth, and
  refusal to start when forwarded identity is trusted without a token.
