# Connect an AI client

AI clients such as Claude, Codex and Cursor can use OpenHawk's tools. They can query your events, look into errors and recordings, and build dashboards.

## 1. Find your address

| How you installed OpenHawk                           | Address                                 |
| ---------------------------------------------------- | --------------------------------------- |
| [With EveryApp](self-hosting.md)                     | `https://<your Gateway's hostname>/mcp` |
| [Without EveryApp](self-hosting-without-everyapp.md) | `https://<STANDALONE_HOSTNAME>/mcp`     |

With EveryApp, one connection covers all your apps. If you already connected your Gateway and allowed all apps, you're done.

## 2. Add it to your client

For Claude Code, run:

```bash
claude mcp add --scope user --transport http openhawk <address>
claude mcp login openhawk
```

For Codex, run:

```bash
codex mcp add openhawk --url <address>
```

If Codex doesn't open a sign-in page, run `codex mcp login openhawk`.

For Cursor, add this to `~/.cursor/mcp.json`:

```json
{ "mcpServers": { "openhawk": { "url": "<address>" } } }
```

In Claude, open **Customize → Connectors** and add a custom connector. On a Team or Enterprise plan, an owner adds it in **Organization settings → Connectors**.

In ChatGPT, open **Plugins**, select **+** and add a custom MCP server.

## 3. Sign in

Sign in on the page that opens and allow the client. It can do what you can do in OpenHawk, so only allow clients you trust. With EveryApp, you can also choose read-only access.

## Without EveryApp

- You sign in again after a week.
- Claude and Cursor work on the web. Any client on your own computer works too.
