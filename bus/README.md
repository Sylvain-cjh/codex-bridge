# Agent Bus — Codex / Grok Build / DSH 三端互通

**简体中文** · [English](README.en.md)

在原有 **DSH ⇄ Codex Bridge** 基础上扩展出来的一条本机消息总线：三个 agent 互相派活、传消息、要第二意见。
Windows 原生 Node（≥20），无第三方依赖，状态全部落在 `~/.agent-bus/`。

```
        Codex 桌面版        Grok Build 桌面版        DSH
             │                     │                 │
             └────── MCP / CLI ────┴──── bus server ──┘
                                    │
                        ~/.agent-bus/（messages + done + config）
```

## 与旧 DSH ⇄ Codex 桥接的关系

- 原有 `index.js` + `mcp/dsh-bridge-mcp.mjs`（`dsh_inbox` / `dsh_post_message` 等）**保留不动**，仍是 DSH ⇄ Codex CLI 的通道。
- `bus/` 是并存的第二条通道，把 **桌面版 Codex、桌面版 Grok Build、DSH** 一起纳入，统一队列与投递。
- 两者互不依赖；不想用时可以直接停掉/删除 `bus/`，旧桥不受影响。

## 文件

| 文件 | 作用 |
|---|---|
| `server.mjs` | 总线服务端（HTTP 127.0.0.1:53700，token 鉴权，队列 + 投递 + hop 防环） |
| `mcp.mjs` | MCP 适配器（stdio），给 Codex / Grok 挂载；工具 `bus_send` / `bus_inbox` / `bus_ack` / `bus_status` / `bus_agents` / `bus_sessions` |
| `cli.mjs` | 命令行，给 DSH 或脚本用（`send` / `inbox` / `ack` / `status` / `sessions`） |
| `install.mjs` | 生成配置、注册 MCP（幂等，可重复运行） |
| `control.mjs` | `start` / `stop` / `status` / `restart` 后台服务 |
| `lib.mjs` | 共享工具（路径、原子写、信封、HTTP 客户端） |

## 安装

```powershell
cd D:\deepseek-harness\default-workspace\codex-bridge\bus
node install.mjs          # 生成 ~/.agent-bus/config.json，注册 codex / grok 的 MCP
node control.mjs start    # 启动常驻总线
node cli.mjs agents       # 自检
```

重启 **Codex 桌面版** 与 **Grok Build 桌面版**，让 MCP 生效。

## 三端能力矩阵（实测）

| 目标 | 投递方式 | 自动程度 |
|---|---|---|
| DSH | `POST /codex-bridge/sessions/{id}/prompt` | **全自动**：直接进会话并开 turn |
| Codex 桌面版 | `codex queue --thread <UUID> --message <信封> [--resume]` | 进会话队列；`--resume` 可唤醒本地 daemon |
| Grok Build 桌面版 | 仅入队，等对方 `bus_inbox` 取 | **手动取件**（Grok 没有 queue 命令） |

> 为什么 Grok 只能手动取：本机 Grok Build 桌面版实为 Cursor 3.x 内核，会话存在
> `~/.grok/agent-host-daemon/cursor_agent_stores/<uuid>`，CLI 的 `grok sessions` 看不到，
> 也没有对外的注入 API。因此 Grok 端只能"进队列 + 由它自己取"。
> 已在 Grok 的 MCP 里挂了 `bus_inbox`，建议在 Grok 全局规则里要求每轮先取件。

## 用法

```bash
# DSH / 脚本
node cli.mjs sessions --agent codex
node cli.mjs send --from dsh --to codex --text "帮我审一下这个 diff" --session <thread-uuid>
node cli.mjs send --from dsh --to grok  --text "给个第二意见" --session <grok-session-id>
node cli.mjs status
```

```text
# Codex / Grok 的模型侧（MCP 工具）
bus_inbox()                                  # 每轮开始先取件
bus_send(to="grok", text="...", sessionId="...")
bus_ack(ids=["msg_..."])
bus_sessions(agent="grok")
```

信封格式（对方模型看到的内容）：

```
=== AGENT BUS MESSAGE ===
from: codex
to: grok
id: msg_xxx
reply-to: msg_yyy
conversation: msg_yyy | hop 1/6

<正文>

---
处理完后调用 bus_ack({ "ids": ["msg_xxx"] }) 归档；
若要回话，用 bus_send({ "to": "codex", ... })。
```

## 配置 `~/.agent-bus/config.json`

```json
{
  "port": 53700,
  "token": "<自动生成>",
  "agents": {
    "dsh":   { "kind": "http", "url": "http://127.0.0.1:56632/codex-bridge", "tokenFile": "C:/Users/<you>/.dsh-codex-bridge/token", "autoDeliver": true, "defaultSession": null },
    "codex": { "kind": "codex", "autoDeliver": true, "resume": true, "defaultSession": null },
    "grok":  { "kind": "grok", "mode": "queue", "bin": "C:/Users/<you>/.grok/bin/grok.exe", "autoDeliver": true, "defaultSession": null }
  }
}
```

- `codex.resume=false`：只入队，不尝试唤醒会话（更安静）。
- `grok.mode="exec"`：改用 `grok agent headless --resume <id> --message` 直接跑（实验性；CLI 无 queue，风险自担）。

## 额度路由与兜底

### 额度从哪来

- **Codex**：通过 `codex app-server` 的 JSON-RPC `account/rateLimits/read` 读取真实额度，得到两个窗口：
  - `fiveHour`（primary，300 分钟）
  - `weekly`（secondary，10080 分钟）
  剩余百分比 = 100 − usedPercent；两者取较小值作为有效剩余。
- **Grok（桌面版）**：读取引擎自己 `/usage` 写出的 billing 日志（`~/.grok/logs/unified.jsonl` 里的 `billing: fetched credits config`，取 `creditUsagePercent`）。桌面版（Cursor 内核）没有本地额度文件、也没有对外接口，日志超过 12 小时视为 stale、不参与路由；也可配 `quotaProbe.cmd`，或用 `quota-report` 手动上报。
- **其它**：在 agent 配置里写 `quotaProbe.cmd`（取 stdout 第一个数字为百分比）。
- **手动**：`node cli.mjs quota-report --agent codex --weekly 5 --five-hour 20`。

额度未知或过期（默认 300 秒 TTL）时，下一次路由/查询会**先自动探测一次**再决定。

### 路由与兜底规则

1. `to: "auto"`：在可路由 agent 里挑剩余额度最多的（跳过冷却中的、低于阈值的）。
2. 显式目标若剩余 < `routing.fallbackThreshold`（默认 3%），**不投给它**，改投 `routing.fallbackAgent`（默认 dsh）收尾。
3. 投递报 usage limit 时，同样冷却该 agent 并转 DSH 收尾。
4. 每次兜底都在 `~/.agent-bus/handoffs/` 生成交接文档（原目标、剩余额度、原消息、收尾指令）。

### 命令

```bash
node cli.mjs quota                                   # 查看各端额度（未知会自动探测）
node cli.mjs quota-report --agent codex --weekly 5   # 手动上报周额度
node cli.mjs quota-report --agent grok --remaining 40
```

### 配置

```json
"routing": {
  "cooldownMinutes": 30,
  "fallbackAgent": "dsh",
  "fallbackThreshold": 3,
  "probeTtlSeconds": 300,
  "probeBeforeRoute": true
}
```

## 已知限制

1. **Codex headless 审批**：`codex exec` 这类非交互会话里，MCP 工具会被 `approval policy is never` 取消（Codex 上游已知问题）。桌面版交互界面里点一次"允许"即可；`~/.codex/config.toml` 的 `[mcp_servers.agent_bus]` 已加 `default_tools_approval_mode = "approve"` 减少弹窗。
2. **Grok 桌面版不自动收**：只能由 Grok 自己 `bus_inbox`。建议在 Grok 全局规则里加一行"每轮先调用 bus_inbox"。
3. **额度**：真实投递会触发目标端的模型轮次，消耗该端订阅额度。
4. **队列不加密**：本机 `~/.agent-bus`，目录权限随当前用户。

## 常见问题

- **发了没反应？** 先 `node cli.mjs status` 看 `delivery` / `deliveryOk`；再确认目标端在对应会话里。
- **Codex 说 no rollout found？** thread UUID 不存在或已被删除，用 `node cli.mjs sessions --agent codex` 重新取。
- **重复收到同一条？** 取件后未 `bus_ack` 会一直保留；处理完记得归档。
- **端口被占？** 改 `~/.agent-bus/config.json` 的 `port`，或用环境变量 `AGENT_BUS_PORT` 临时覆盖后 `restart`。

## 回滚

```powershell
node control.mjs stop
codex mcp remove agent_bus
C:\Users\<you>\.grok\bin\grok.exe mcp remove agent_bus
```

然后删除 `~/.agent-bus`、`~/.agents/skills/agent-bus`（如需）。原有 `dsh` MCP 配置不受影响。
