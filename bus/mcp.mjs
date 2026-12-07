#!/usr/bin/env node
/**
 * Agent Bus MCP adapter (stdio, newline-delimited JSON-RPC 2.0).
 *
 * Mount the same file in every client, telling it who it is:
 *   node mcp.mjs --agent codex
 *   node mcp.mjs --agent grok
 *
 * Tools are thin wrappers over the local bus server; posting never blocks on the peer.
 */
import { createInterface } from 'node:readline'
import { busFetch, loadConfig } from './lib.mjs'

function parseAgent() {
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--agent') return argv[i + 1] ?? null
    if (argv[i].startsWith('--agent=')) return argv[i].slice('--agent='.length)
  }
  return process.env.AGENT_BUS_SELF ?? null
}

const SELF = parseAgent()

const TOOLS = [
  {
    name: 'bus_send',
    description:
      '把消息投给另一个 agent（codex / grok / dsh），或 to="auto" 让总线按剩余额度自动选一个（额度少的、限流的会被跳过，低于兜底线会自动转给 DSH 收尾）。立即返回，不等对方回复。消息先落盘再投递，对方没开着也不会丢。要回话时把 replyTo 设成收到的消息 id。',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', enum: ['codex', 'grok', 'dsh', 'auto'], description: '目标 agent；auto = 按剩余额度自动路由。' },
        text: { type: 'string', description: '消息正文；开头写一句主题，便于对方路由。' },
        topic: { type: 'string', description: '可选主题标签。' },
        sessionId: { type: 'string', description: '目标会话 id（各端不同：Codex thread UUID、DSH sessionId、Grok session id）。省略则用该端配置的 defaultSession。' },
        replyTo: { type: 'string', description: '若要回应某条消息，填它的 id。' },
        replyExpected: { type: 'boolean', description: '是否需要对方回话。默认 false。' },
        exclude: { type: 'array', items: { type: 'string' }, description: 'to="auto" 时排除的 agent 名单。' },
      },
      required: ['to', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'bus_inbox',
    description:
      '取出投给本 agent 的待处理消息。每轮会话开始时先调用一次。返回的每条消息会被标记为 delivered，但仍在队列里，直到 bus_ack 归档。带 fallback 字段的是额度兜底转来的收尾任务。',
    inputSchema: {
      type: 'object',
      properties: { topic: { type: 'string', description: '可选主题过滤。' } },
      additionalProperties: false,
    },
  },
  {
    name: 'bus_ack',
    description: '把处理完的消息归档（从 inbox 移到 done）。只对确实处理完的 id 调用。',
    inputSchema: {
      type: 'object',
      properties: { ids: { type: 'array', items: { type: 'string' }, description: 'bus_inbox 返回的消息 id。' } },
      required: ['ids'],
      additionalProperties: false,
    },
  },
  {
    name: 'bus_status',
    description: '查看总线状态：各 agent 的待处理/已投递数量、最近消息（含路由模式）；给 id 则返回单条消息及其投递结果。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '可选：单条消息 id。' } },
      additionalProperties: false,
    },
  },
  {
    name: 'bus_agents',
    description: '列出总线里配置的 agent、投递方式与路由/兜底设置。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'bus_quota',
    description: '查看各 agent 的剩余额度与健康分：周额度 / 5 小时额度、是否在冷却、连续失败次数、是否低于兜底线（低于阈值会转 DSH 收尾）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'bus_quota_report',
    description: '上报某 agent 的剩余额度（百分比 0-100），可分别给周额度与 5 小时额度。低于阈值时后续投递会自动转 DSH 收尾。',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['codex', 'grok', 'dsh'], description: '上报哪个 agent。' },
        remaining: { type: 'number', description: '总剩余百分比 0-100（无窗口细分时用）。' },
        weekly: { type: 'number', description: '周额度剩余百分比 0-100。' },
        fiveHour: { type: 'number', description: '5 小时额度剩余百分比 0-100。' },
        source: { type: 'string', description: '来源标记，默认 manual。' },
      },
      required: ['agent'],
      additionalProperties: false,
    },
  },
  {
    name: 'bus_sessions',
    description: '列出某个 agent 的最近会话，拿到 sessionId 后可指定投递目标。agent 取 codex / grok / dsh。',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['codex', 'grok', 'dsh'], description: '要列哪一端的会话，默认 codex。' },
        limit: { type: 'number', description: '返回条数，默认 20。' },
      },
      additionalProperties: false,
    },
  },
]

const INSTRUCTIONS = [
  SELF ? `你是 agent bus 里的「${SELF}」。` : '你接入了 agent bus。',
  '每轮会话开始先调用 bus_inbox 取件；有消息就处理，处理完用 bus_ack 归档。',
  '需要别的 agent 帮忙时用 bus_send；不确定派给谁就用 to="auto"，总线会按剩余额度选。',
  'replyExpected 默认 false，能结束链路就不要要求回复，避免无限互相调用。',
  '若收到 fallback 字段的消息，说明原 agent 额度不足，请在本地完成收尾并结束。',
].join(' ')

function textResult(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
}

async function callTool(name, args) {
  const config = loadConfig()
  switch (name) {
    case 'bus_send': {
      if (!SELF) throw new Error('MCP adapter started without --agent; cannot set from')
      if (!args?.to) throw new Error('to is required')
      if (!args?.text) throw new Error('text is required')
      const payload = await busFetch(config, '/send', {
        method: 'POST',
        body: {
          from: SELF, to: args.to, text: String(args.text), topic: args.topic,
          sessionId: args.sessionId, replyTo: args.replyTo, replyExpected: Boolean(args.replyExpected),
          exclude: Array.isArray(args.exclude) ? args.exclude : undefined,
        },
      })
      return textResult({ ...payload, note: '已受理，投递在后台进行；本轮可以直接结束。' })
    }
    case 'bus_inbox': {
      if (!SELF) throw new Error('MCP adapter started without --agent; cannot read inbox')
      const qs = new URLSearchParams({ agent: SELF })
      if (args?.topic) qs.set('topic', String(args.topic))
      return textResult(await busFetch(config, `/inbox?${qs}`))
    }
    case 'bus_ack': {
      const ids = Array.isArray(args?.ids) ? args.ids : []
      if (ids.length === 0) throw new Error('ids is required')
      return textResult(await busFetch(config, '/ack', { method: 'POST', body: { ids } }))
    }
    case 'bus_status': {
      const qs = args?.id ? `?id=${encodeURIComponent(args.id)}` : ''
      return textResult(await busFetch(config, `/status${qs}`))
    }
    case 'bus_agents':
      return textResult(await busFetch(config, '/agents'))
    case 'bus_quota':
      return textResult(await busFetch(config, '/quota'))
    case 'bus_quota_report': {
      if (!args?.agent) throw new Error('agent is required')
      const windows = {}
      if (typeof args.weekly === 'number') windows.weekly = { remaining: args.weekly }
      if (typeof args.fiveHour === 'number') windows.fiveHour = { remaining: args.fiveHour }
      const body = { agent: args.agent, source: args.source ?? 'manual' }
      if (typeof args.remaining === 'number') body.remaining = args.remaining
      if (Object.keys(windows).length > 0) body.windows = windows
      return textResult(await busFetch(config, '/quota', { method: 'POST', body }))
    }
    case 'bus_sessions': {
      const agent = args?.agent ?? 'codex'
      const limit = args?.limit ? `&limit=${encodeURIComponent(args.limit)}` : ''
      return textResult(await busFetch(config, `/sessions?agent=${encodeURIComponent(agent)}${limit}`))
    }
    default:
      throw new Error(`unknown tool: ${name}`)
  }
}

function respond(id, result) { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`) }
function respondError(id, code, message) { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`) }

async function handle(message) {
  const { id, method, params } = message
  if (method === undefined) return
  switch (method) {
    case 'initialize':
      return respond(id, {
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: `agent-bus-${SELF ?? 'client'}`, version: '0.2.0' },
        instructions: INSTRUCTIONS,
      })
    case 'notifications/initialized':
    case 'initialized':
      return
    case 'ping':
      return respond(id, {})
    case 'tools/list':
      return respond(id, { tools: TOOLS })
    case 'tools/call': {
      try {
        return respond(id, await callTool(params?.name, params?.arguments ?? {}))
      } catch (error) {
        return respond(id, { content: [{ type: 'text', text: `bus call failed: ${error instanceof Error ? error.message : String(error)}` }], isError: true })
      }
    }
    default:
      if (id !== undefined) respondError(id, -32601, `method not found: ${method}`)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let message
  try { message = JSON.parse(trimmed) } catch { process.stderr.write('agent-bus: ignoring non-JSON line\n'); return }
  void handle(message).catch((error) => process.stderr.write(`agent-bus: ${error?.message ?? error}\n`))
})
