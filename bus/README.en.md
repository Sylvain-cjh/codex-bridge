# Agent Bus — Codex / Grok Build / DSH

**English** · [简体中文](README.md)

A local message bus built on top of the original **DSH ⇄ Codex Bridge**: three agents can
delegate work, ask for a second opinion, and pass messages without a human relaying text.
Windows-first, plain Node (≥20), no third-party dependencies. All state lives in `~/.agent-bus/`.

```
        Codex desktop        Grok Build desktop        DSH
             │                       │                 │
             └──────── MCP / CLI ────┴── bus server ────┘
                                        │
                            ~/.agent-bus/  (messages, done, config)
```

## Relationship to the DSH ⇄ Codex Bridge

- The original `index.js` + `mcp/dsh-bridge-mcp.mjs` (`dsh_inbox` / `dsh_post_message`, …) stays
  untouched and remains the DSH ⇄ Codex CLI channel.
- `bus/` is a second, independent channel that also covers **Codex desktop**, **Grok Build
  desktop** and **DSH**, with one durable queue and one delivery path.
- They do not depend on each other: stop or delete `bus/` and the old bridge keeps working.

## Files

| File | Purpose |
|---|---|
| `server.mjs` | Bus server (HTTP 127.0.0.1:53700, token auth, durable queue, delivery, hop guard) |
| `mcp.mjs` | MCP adapter (stdio) for Codex / Grok: `bus_send` / `bus_inbox` / `bus_ack` / `bus_status` / `bus_agents` / `bus_sessions` |
| `cli.mjs` | CLI for shells and DSH: `send` / `inbox` / `ack` / `status` / `sessions` |
| `install.mjs` | Idempotent setup: writes config, registers the MCP adapter |
| `control.mjs` | `start` / `stop` / `status` / `restart` the background server |
| `lib.mjs` | Shared helpers (paths, atomic writes, envelope, HTTP client) |

## Install

```powershell
cd bus
node install.mjs          # create ~/.agent-bus/config.json, register codex + grok MCP
node control.mjs start    # start the resident bus
node cli.mjs agents       # self-check
```

Restart the Codex and Grok Build desktop apps so the MCP server is loaded.

## Delivery per target (measured on Windows)

| Target | How it is delivered | Automation |
|---|---|---|
| DSH | `POST /codex-bridge/sessions/{id}/prompt` | **full auto** — starts a real turn |
| Codex desktop | `codex queue --thread <UUID> --message <envelope> [--resume]` | lands in the session queue; `--resume` can wake the local daemon |
| Grok Build desktop | queue only; Grok picks it up with `bus_inbox` | **semi-auto** — Grok has no `queue` command |

> Why Grok is semi-auto: the local Grok Build desktop is a Cursor 3.x shell. Its sessions live in
> `~/.grok/agent-host-daemon/cursor_agent_stores/<uuid>` and are invisible to `grok sessions`;
> there is no external injection API. So its messages wait in the queue and Grok pulls them
> itself. `bus_inbox` is registered in Grok's MCP config; add a rule telling Grok to call it at
> the start of every session.

## Usage

```bash
# DSH / scripts
node cli.mjs sessions --agent codex
node cli.mjs send --from dsh --to codex --text "review this diff" --session <thread-uuid>
node cli.mjs send --from dsh --to grok  --text "second opinion" --session <grok-session-id>
node cli.mjs status
```

```text
# Model side in Codex / Grok (MCP tools)
bus_inbox()                                  # call first each session
bus_send(to="grok", text="...", sessionId="...")
bus_ack(ids=["msg_..."])
bus_sessions(agent="grok")
```

Envelope the peer model sees:

```
=== AGENT BUS MESSAGE ===
from: codex
to: grok
id: msg_xxx
reply-to: msg_yyy
conversation: msg_yyy | hop 1/6

<body>

---
Call bus_ack({ "ids": ["msg_xxx"] }) when done;
to reply, use bus_send({ "to": "codex", ... }).
```

## Config `~/.agent-bus/config.json`

```json
{
  "port": 53700,
  "token": "<generated>",
  "agents": {
    "dsh":   { "kind": "http", "url": "http://127.0.0.1:56632/codex-bridge", "tokenFile": "C:/Users/<you>/.dsh-codex-bridge/token", "autoDeliver": true, "defaultSession": null },
    "codex": { "kind": "codex", "autoDeliver": true, "resume": true, "defaultSession": null },
    "grok":  { "kind": "grok", "mode": "queue", "bin": "C:/Users/<you>/.grok/bin/grok.exe", "autoDeliver": true, "defaultSession": null }
  }
}
```

- `codex.resume=false`: queue only, never try to wake a session (quieter).
- `grok.mode="exec"`: use `grok agent headless --resume <id> --message` instead (experimental).

## Quota-aware routing & fallback

### Where quota comes from

- **Codex**: the bus reads real plan usage through `codex app-server` JSON-RPC `account/rateLimits/read`. Two windows:
  - `fiveHour` (primary, 300 min)
  - `weekly` (secondary, 10080 min)
  Remaining % = 100 − usedPercent; the lower of the two is the effective remaining.
- **Grok (desktop)**: reads the engine's own `/usage` billing log (`billing: fetched credits config` in `~/.grok/logs/unified.jsonl`, field `creditUsagePercent`). The Cursor-based desktop app keeps no local quota file and exposes no API; a record older than 12 h is treated as stale and ignored for routing. You can also set `quotaProbe.cmd` or report manually with `quota-report`.
- **Other**: set `quotaProbe.cmd` on the agent (first number in stdout is the percentage).
- **Manual**: `node cli.mjs quota-report --agent codex --weekly 5 --five-hour 20`.

When quota is unknown or stale (default 300 s TTL), the next route/query **probes once first**.

### Routing & fallback rules

1. `to: "auto"` picks the routable agent with the most remaining quota (skips cooling-down and below-threshold agents).
2. An explicit target below `routing.fallbackThreshold` (default 3%) is **not used**; the message goes to `routing.fallbackAgent` (default dsh) instead.
3. A usage-limit failure cools the agent down and re-routes to DSH the same way.
4. Every fallback writes a handoff document under `~/.agent-bus/handoffs/`.

### Commands

```bash
node cli.mjs quota                                   # show quotas (auto-probes when unknown)
node cli.mjs quota-report --agent codex --weekly 5
node cli.mjs quota-report --agent grok --remaining 40
```

### Config

```json
"routing": {
  "cooldownMinutes": 30,
  "fallbackAgent": "dsh",
  "fallbackThreshold": 3,
  "probeTtlSeconds": 300,
  "probeBeforeRoute": true
}
```

## Known limitations

1. **Codex headless approval** — in non-interactive sessions (`codex exec`), MCP tools are
   cancelled by `approval policy is never` (upstream Codex issue). In the desktop UI approve once;
   `[mcp_servers.agent_bus]` already sets `default_tools_approval_mode = "approve"`.
2. **Grok desktop does not auto-receive** — it must call `bus_inbox` itself.
3. **Quota** — a real delivery triggers a model turn on the target and consumes its quota.
4. **Queue is not encrypted** — local `~/.agent-bus`, owned by the current user.

## FAQ

- **Sent but nothing happened?** `node cli.mjs status` and look at `delivery` / `deliveryOk`.
- **`no rollout found`?** The thread UUID does not exist; get a fresh one with
  `node cli.mjs sessions --agent codex`.
- **Receiving the same message twice?** It stays until `bus_ack`; archive after handling.
- **Port taken?** Change `port` in `~/.agent-bus/config.json` (or set `AGENT_BUS_PORT`) and restart.

## Rollback

```powershell
node control.mjs stop
codex mcp remove agent_bus
C:\Users\<you>\.grok\bin\grok.exe mcp remove agent_bus
```

Then delete `~/.agent-bus` and `~/.agents/skills/agent-bus` if you want. The existing `dsh` MCP
config is untouched.
