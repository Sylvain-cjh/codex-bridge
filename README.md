# DSH ⇄ Codex Bridge · Agent Bus

**English** · [简体中文](README.zh.md)

Two local relays in one repository:

| Relay | Connects | Guide |
| --- | --- | --- |
| **DSH ⇄ Codex Bridge** | a running DSH session ↔ Codex CLI | [README.zh.md](README.zh.md) |
| **Agent Bus** | Codex desktop ↔ Grok Build desktop ↔ DSH, all directions | [bus/README.md](bus/README.md) |

Both are local-only, token-guarded, fire-and-forget by design: a hop ends as soon as the
other side has accepted the message, so no relay deadlocks or burns tokens in circles.

---

## DSH ⇄ Codex Bridge

Message relay between a running **DSH** session and **Codex CLI**, so the two agents can hand
work to each other without a human copying text between chat windows.

### How it works

| Direction | Transport | Who picks it up |
| --- | --- | --- |
| Codex → DSH | Token-guarded HTTP endpoint on the DSH host | DSH starts a turn in its own process immediately |
| DSH → Codex | On-disk queue under `~/.dsh-codex-bridge/queue/` | Codex calls the MCP tool `dsh_inbox` on its next run |

### Components

```
index.js                 DSH host plugin: registers /codex-bridge, token auth, session list/read/prompt
mcp/dsh-bridge-mcp.mjs   MCP server for Codex: dsh_inbox, dsh_ack, dsh_post_message,
                         dsh_list_sessions, dsh_read_session, dsh_wait_reply (blocking, avoid)
scripts/queue-post.mjs   DSH side: enqueue a message for Codex
scripts/notify-codex.mjs DSH side: enqueue + nudge an existing Codex session
scripts/ask-codex.mjs    Optional synchronous ask (spawns a one-shot Codex run)
cordis.patch.yml         DSH plugin mount
bus/                     Agent Bus: Codex desktop / Grok Build desktop / DSH relay
```

### Quick start

```bash
# Codex -> DSH: Codex calls the MCP tool
{ "sessionId": "session-...", "text": "done, please review", "replyExpected": false }

# DSH -> Codex (queue only)
node scripts/queue-post.mjs --topic TASK-1 --text "please pick this up"

# DSH -> Codex (queue + nudge the matching Codex session)
node scripts/notify-codex.mjs --cwd /path/to/project --topic TASK-2 --text "..."
```

### Security

- The bridge token and endpoint are generated at first run and stored in `~/.dsh-codex-bridge/`.
  They are **never** part of this repository and are excluded by `.gitignore`.
- The HTTP endpoint is meant for localhost use. Do not expose it to a network without adding
  your own authentication and TLS.
- `ask-codex.mjs` starts a separate Codex process. Prefer the queue path unless you genuinely
  need an answer in the same turn.

---

## Agent Bus (Codex desktop / Grok Build desktop / DSH)

A single durable message bus so the three agents can delegate work, ask for a second opinion,
and pass messages without a human relaying text. Plain Node (≥20), no third-party deps,
Windows-first.

```
        Codex desktop        Grok Build desktop        DSH
             │                       │                 │
             └──────── MCP / CLI ────┴── bus server ────┘
                                        │
                            ~/.agent-bus/  (messages, done, config)
```

### Delivery per target (measured on Windows)

| Target | How it is delivered | Automation |
| --- | --- | --- |
| DSH | `POST /codex-bridge/sessions/{id}/prompt` | **full auto** — starts a real turn |
| Codex desktop | `codex queue --thread <UUID> --message <envelope> [--resume]` | lands in the session queue; `--resume` can wake the local daemon |
| Grok Build desktop | queue only; Grok picks it up with `bus_inbox` | **semi-auto** — Grok has no `queue` command and its desktop sessions live in Cursor's `cursor_agent_stores` |

### Components

```
bus/server.mjs    bus server: token auth, durable queue, per-target delivery, hop guard
bus/mcp.mjs       MCP adapter (stdio): bus_send / bus_inbox / bus_ack / bus_status / bus_agents / bus_sessions
bus/cli.mjs       CLI for shells and DSH: send / inbox / ack / status / sessions
bus/control.mjs   start / stop / status / restart the background server
bus/install.mjs   idempotent setup: writes config, registers the MCP adapter
bus/README.md     full guide (Chinese) — architecture, limits, rollback
```

### Quick start

```powershell
cd bus
node install.mjs          # create ~/.agent-bus/config.json, register codex + grok MCP
node control.mjs start    # start the resident bus on 127.0.0.1:53700
node cli.mjs agents       # self-check
```

Then restart the Codex and Grok Build desktop apps so the MCP server is loaded, and ask each
agent to call `bus_inbox` at the start of a session.

### Quota-aware routing & fallback

`to: "auto"` routes to the routable agent with the most remaining quota. Codex quota is read live
through `codex app-server` (`account/rateLimits/read`, 5-hour + weekly windows); when quota is
unknown the bus probes once first. An agent below `routing.fallbackThreshold` (default 3%) is
skipped and the work is handed to DSH to finish, with a handoff document written to
`~/.agent-bus/handoffs/`.

Grok is read from its `/usage` billing log (the desktop app keeps no local quota file).

See **[bus/README.md](bus/README.md)** for the full protocol, configuration and rollback.

---

## Status

Early prototype. The DSH ⇄ Codex relay works end to end (verified both directions). The Agent
Bus core, queue, MCP tools and DSH auto-delivery are verified; Codex delivery is verified up to
the `codex queue` call, and Grok desktop pickup requires the MCP server to be reloaded. The API
surface and packaging may change.
