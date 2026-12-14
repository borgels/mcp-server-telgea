# Embedding (`./gateway`)

`mcp-server-telgea/gateway` is an embeddable entry point in the shape of `mcp-server-template`, for a host (such as an MCP gateway that does its own per-user authorization) that runs one instance per organisation:

```ts
import { createTelgeaGateway, telgeaToolCatalog } from 'mcp-server-telgea/gateway';

const gateway = createTelgeaGateway({
  apiKey,                       // the organisation's Telgea API key; required, never read from the environment
  timeoutMs: 30_000,            // optional, per request
  policy: { enableWrites: true, disabledTools: [], audit: record => log(record) },
});
gateway.tools;                                                  // tools enabled on this instance
await gateway.callTool('list_lines', { state: 'SUSPENDED' }, { caller: 'user-17' });
```

- **Only what the host gives.** The key comes from the host; the instance reads no `TELGEA_*` variable (key, base URL, timeout, cache, request budget, tier switches, audit log). It talks to `https://api.telgea.com` only, never follows a redirect and keeps no cache between calls.
- **Host policy.** `enableWrites` (default false), `disabledTools` (must name gateway tools) and `audit` (a sink that receives every audit record; without it none are written). A tool runs only after its start record was accepted. The caller is written as an HMAC pseudonym, the target as a hash and an error as a fixed code (`http_<status>`, `timeout`, `error`).
- **Our own words.** An HTTP error starts `Telgea API request failed with HTTP <status> (<method>).` with our hint and `retry-after`; Telgea's body is never read. An answer that is not JSON is refused.
- **Failure metadata.** When Telgea answered with an HTTP error or a redirect (which is not followed), the error result also has `failure: { httpStatus, requestId? }`: the status, and Telgea's request id from a response header (`REQUEST_ID_HEADERS` in `src/errors.ts`; never from the body) only when it is a hex id of 8 to 64 characters (one run of hex digits, or groups of four or more joined by single hyphens, as in a UUID) and does not hold the shape of a personal number. It is checked again after redaction. A host can count failures from it without reading their text. Never the response body, Telgea's error code or message.
- **Key admission and the sink check.** A key must be printable ASCII of at least 16 characters and share no 6-character piece with this package's own texts. Every result, error and audit record is redacted and checked in its final form; one that still holds a piece of the key is replaced by a fixed text.
- **Catalog.** `telgeaToolCatalog` (deeply frozen) lists every tool with its definition, the Telgea requests it may make (`upstream`) and `broad` (false for all).

### Gateway tools

| Kind | Tools |
| --- | --- |
| Read (enabled by default) | `search_capabilities`, `check_connection`, `list_users`, `list_teams`, `list_user_plans`, `get_user_plan` (by userId, email or phone number), `list_lines`, `get_line`, `get_usage_analytics`, `get_usage_by_user`, `list_data_pools`, `list_data_pool_members`, `list_rates`, `list_cost_thresholds`, `get_user_cost_threshold` |
| Write (off by default) | `set_cost_threshold`, `set_data_restriction` (restrict or restore), `set_line_suspension` (suspend or restore) |
| Order (off by default) | `order_user_plan`, `order_line` |
| Destructive (off by default) | `remove_cost_threshold`, `terminate_user_plan`, `terminate_line` |

Every answer is projected onto an allowlist of fields. Never returned: the SIM of a line (ICCID, eSIM activation code, PIN, PUK) or its previous SIMs. Not in the gateway at all: SIM credentials, number port-ins, raw usage records (single calls and messages), live network data (IMEI, serving network), SIM swaps, deleting users, and creating or changing users and teams. Each setting (cost threshold, data restriction, suspension) can be undone with the same tool. One tool deletes: `remove_cost_threshold` (`riskLevel: 'destructive'`) removes one spending cap of one usage type for the organisation, a team or a user. It reads the caps first and refuses when that exact cap is not there (or the answer has no list), and reads again after: `removed` is `true` only when the cap is gone, otherwise `"unknown"`. The answer gives the removed cap in `before` (amount, currency, usage type and scope), so `set_cost_threshold` can set it again, and lists in `alsoGone` any other cap of the same usage type that disappeared with it (every cap of the type is read before and after). Without the cap, that usage is not capped.

**Ordering and ending.** `order_user_plan` orders a subscription (a local number on an eSIM in the given market) for a user who has none; `order_line` orders another number for a user whose subscription is active (the organisation must have several numbers per person enabled). Both are billed under the organisation's existing Telgea contract at the price it sets: the only inputs are the user and the market, so no price, billing entity, payment method or recipient can be chosen, and any other field is refused. Each reads first and refuses, sending nothing, when the user already has a subscription (or, for `order_line`, has no active one, it is ending, or another number is still being set up, so a retry after a lost answer cannot buy a second number), and reads back after: `status` / `state` is Telgea's (`PROVISIONING`, then `ACTIVE` / `READY`), or `"unknown"` with a fixed note. The eSIM activation code is never returned.

`terminate_user_plan` (every number of the user) and `terminate_line` (one number) are `riskLevel: 'destructive'`. Telgea ends on a date, today or later: the lines are suspended on that date and switched off at the network 14 days later, and billing is not prorated but runs to `activeUntil`. A termination cannot be undone through Telgea's API, and the user is never deleted with it (`deleteUser` is never sent). Each reads first and refuses, sending nothing, what is not in service (`ACTIVE` subscription, `READY` or `SUSPENDED` line) or already scheduled to end, or a past date; it returns what was there in `before` (status, team, and each line's number, type, state and start date), and reads again after: `termination` is `"scheduled"` with `scheduledEnd` only when Telgea shows the end date, otherwise `"unknown"`. `terminate_line` lists in `alsoEndingNumberIds` any other line (a travel eSIM) Telgea says ends with it.

**Answers in a fixed form.** `get_usage_analytics` and `get_usage_by_user` have an `outputSchema` in the catalog and in `telgeaGatewayTools`: a successful answer comes as `structuredContent` in that form, checked by the gateway after redaction; an answer that does not fit goes on as text only, without `structuredContent`, behind a fixed note (`OUTPUT_NOT_IN_FORM_NOTE`). `get_usage_analytics` keeps Telgea's buckets (`usage`, `metadata`; a series or summary Telgea left out is `null`) and adds the `period`, the filters, `totals` over the whole window (data in bytes, calls in seconds, SMS as a count, each local and international), `dataByRegion`, one row per interval and `complete` (false when Telgea left a series or a number out; that total is then `null`). `get_usage_by_user` reads the subscriptions and then Telgea's monthly totals once per person, at most 100 people per call (one request each, against the key's daily limit of 1000), five at a time, and ranks them by data, calls, international calls or SMS; every row holds every measure and data per region, `totals` cover everyone read, and `complete` is false when not everyone was listed or read (Telgea's request limit stops the rest; a refused key or one without access to usage, 401 or 403, stops at once and fails the call). Neither reads single calls or messages, and neither has prices: Telgea's API has no subscription price.

Every change the embedded client sends must be on its fixed list (`GATEWAY_WRITES` in `src/telgea/gateway-client.ts`); anything else is refused before it is sent.
