# mcp-server-telgea

A [Model Context Protocol](https://modelcontextprotocol.io) server for the [Telgea](https://telgea.com) Open API ([reference](https://developer.telgea.com), [OpenAPI spec](https://api.telgea.com/openapi.json)), a business mobile operator with eSIM-based plans. It lets Claude, or any other MCP-capable assistant, help whoever runs the company's mobile subscriptions: who has which number, what each line costs, which lines are suspended, and how usage develops. When changes are turned on, it can add users, set spending caps, suspend lines and order or end subscriptions.

This is an independent, unofficial project. It is not developed, endorsed or supported by Telgea.

- **Reads by default.** Changes run only when you turn them on.
- **Two steps for what costs money or cannot be undone.** New plans and lines, SIM swaps, port-ins and terminations are prepared first and committed separately.
- **eSIM codes stay hidden.** Activation codes and PIN/PUK are removed from every answer except one tool with its own switch.
- **Telgea's daily request limit is protected**, and no answer is stored.

## What you can ask

The answers below are shortened. The company, people and numbers are made up.

**"Who in Sales has a mobile plan, and which numbers?"**
> 12 people in the Sales team: 11 with one local number, and Maria Jensen with a local and a travel number.

Uses `telgea_list_users`, `telgea_list_teams` and `telgea_list_user_plans`.

**"Which lines used the most data abroad last month?"**
> 3 stand out: Peter Holm (9.2 GB in Germany), Ane Kirk (4.1 GB in Sweden) and Jon Berg (2.8 GB in the UK).

Uses `telgea_get_usage_analytics` (in the embedded gateway also `get_usage_by_user`, which ranks people by usage in one call).

**"Set a spending cap of 500 on roaming for the warehouse team."**
> The warehouse team now has a cap of 500 on roaming. It can be removed again at any time.

Uses `telgea_set_cost_threshold`.

**"Suspend the number of the phone Lars lost yesterday."**
> Lars Mortensen's number is suspended. It can be restored when the phone turns up or the SIM is replaced.

Uses `telgea_find_user_plan` and `telgea_set_line_suspension`.

**"Move our new hire's old number to Telgea."**
> The port-in data is valid. Here is the preview; confirm it to submit the port-in.

Uses `telgea_validate_port_in`, `telgea_prepare_change` and `telgea_commit_prepared_operation`.

## What it covers

| Area | What the assistant can do |
|---|---|
| Users and teams | Read; create and update (opt-in) |
| Plans and lines | Read plans, lines and live connection status; suspend or restore, restrict data (opt-in) |
| Orders and endings | New plans and lines, SIM swaps, terminations, deleting a user, in two steps (opt-in) |
| Port-ins | Requirements, validation and status; submit or discard in two steps (opt-in) |
| Usage and costs | Usage records and analytics, data pools, rates, spending caps |

Every tool is in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 22 or later and a Telgea API key for your organisation. Build from source:

```bash
git clone https://github.com/borgels/mcp-server-telgea.git
cd mcp-server-telgea
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add telgea \
  --env TELGEA_API_KEY=<key> \
  -- node /path/to/mcp-server-telgea/dist/transports/stdio.js
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "telgea": {
      "command": "node",
      "args": ["/path/to/mcp-server-telgea/dist/transports/stdio.js"],
      "env": {
        "TELGEA_API_KEY": "<key>"
      }
    }
  }
}
```

Add `TELGEA_ENABLE_WRITES=true` to allow changes. All settings, the HTTP transport and a typical deployment behind a gateway are in [docs/configuration.md](docs/configuration.md).

## Security in short

- Every caller acts with the permissions of one organisation-scoped Telgea API key. Limit the key to what you enable, and put per-user access control in a gateway in front of the server.
- The key is sent only to the Telgea API over HTTPS, and is redacted from errors, logs and results.
- Text from Telgea can be written by anyone with access to it, so treat it as untrusted input.
- Users, numbers and usage records contain personal data, which reaches the language model your client uses.

The guarantees and the security model are in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [docs/tools.md](docs/tools.md): every tool and the Telgea facts the server relies on.
- [docs/configuration.md](docs/configuration.md): all settings, the HTTP transport and deployment.
- [docs/security.md](docs/security.md): guarantees and security model.
- [docs/embedding.md](docs/embedding.md): running the tools inside your own application (`./gateway`) and its tool list.
- [docs/development.md](docs/development.md): running and testing locally.
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.
- **Earlier versions:** versions released before 0.5.0 were licensed under Apache-2.0 and remain so.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them. See also [NOTICE](NOTICE).
