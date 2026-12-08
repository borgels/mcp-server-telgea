# Security

Report vulnerabilities as described in [SECURITY.md](../SECURITY.md).

## Guarantees

- **eSIM credentials are redacted everywhere else.** Telgea returns the eSIM activation code and PIN/PUK on every line and plan read, and whoever holds the activation code can install the line on their own phone. Every tool except `telgea_get_sim_credentials` replaces those fields, but keeps the ICCID. That one tool has its own switch and requires a `reason`, so a gateway can also gate it with a separate group.
- **Changes that cost money or cannot be undone take two steps.** These are new plans and lines, SIM swaps, port-ins, terminations and user deletion.
  - **Prepare** reads the target and returns an HMAC-signed preview with warnings. Nothing is sent.
  - **Commit** accepts only an unaltered operation that this server signed. It must arrive within 15 minutes and come from the user who prepared it, and its step must still pass the endpoint allowlist.
  - **Commit is safe to repeat.** The `Idempotency-Key` is derived from the operation hash, so committing twice makes Telgea replay its first answer instead of ordering a second line.
  - **Port-ins are checked first.** Telgea validates them during prepare, and invalid data stops the operation there.
- **The daily budget is protected.** Telgea allows **1000 requests per key per 24 hours** across every endpoint.
  - The server counts its own requests in a rolling window and refuses locally once `TELGEA_DAILY_REQUEST_BUDGET` is reached. `TELGEA_BUDGET_STATE` keeps the count across restarts.
  - Lists fetch one page unless `maxPages` asks for more. `telgea_server_status` shows what is left.
- **No answer is stored.** Every call reads fresh from Telgea; the server keeps no copy of what Telgea answers, not even briefly in memory.
- **Writes need `TELGEA_ENABLE_WRITES=true`.** The tool policy checks this, and so does every write path.
- **Attribution goes in the audit log.** Telgea records every change against the API key. The JSONL audit (`TELGEA_AUDIT_LOG`) records:
  - the gateway-verified user (`X-MCP-User`) and the tool;
  - a SHA-256 hash of the identifiers, never the values;
  - the operation hash, for commits.
- **Forwarded identity requires the bearer token.**
  - The HTTP transport refuses to start when `TELGEA_TRUST_FORWARDED_USER=true` but no `MCP_HTTP_TOKEN` is set.
  - With trust on, it refuses requests that lack `X-MCP-User`.
  - The token is compared in constant time.
- **Ids cannot redirect requests.** An id with a separator, a dot segment, a query or percent-encoding is rejected before it reaches a URL. The client only calls `/v1/…` and sends the key only over HTTPS (or to loopback, for mocks).

## Security model

- The server calls Telgea with one shared, organisation-scoped API key. Every caller acts with that key's permissions; the forwarded user (`X-MCP-User`) is recorded in the audit log and bound to prepared operations, but Telgea itself only sees the key.
- Per-user authorization belongs in an identity-aware gateway in front of this server. `MCP_HTTP_TOKEN` only authenticates that gateway; it must strip `X-MCP-User` from client traffic and set it itself.
- Tool access is not data access: the switches and gateway rules limit which tools can be called, not what the API key can read.
- The HTTP server does not terminate TLS. Run it on a private network or behind a TLS-terminating proxy.
- Upstream redirects are never followed, so `x-api-key` is only sent to `TELGEA_BASE_URL`. Error bodies are read up to 64 KB, the key is redacted before error text is truncated, and error URLs omit query strings.
