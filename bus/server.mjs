#!/usr/bin/env node
/**
 * Agent Bus server — a single durable message queue plus per-target delivery.
 *
 *   HTTP 127.0.0.1:<port>   token guarded (header x-bus-token)
 *   POST /send     { from, to, text, topic?, sessionId?, replyTo?, replyExpected?, exclude? }
 *                  to="auto" | "sub" picks the routable agent with the most remaining quota
 *   GET  /inbox    ?agent=codex&topic=       -> pending messages for that agent (marked delivered)
 *   POST /ack      { ids: [] }
 *   GET  /status   [?id=]                    -> counts / one message / recent
 *   GET  /agents                             -> configured agents + liveness
 *   GET  /quota                              -> per-agent quota / health (probes if unknown)
 *   POST /quota    { agent, remaining? | windows?, resetAt?, source?, clearCooldown? }
 *   POST /quota/probe { agent }              -> run one quota probe now
 *   GET  /sessions ?agent=codex|grok|dsh
 *   GET  /health
 *
 * Quota probing:
 *   codex -> `codex app-server` JSON-RPC `account/rateLimits/read`
 *   grok  -> `grok usage --json` (best effort; may be unavailable on this build)
 *   other -> agents.<name>.quotaProbe.cmd (first number in stdout is the percentage)
 *
 * Routing & fallback:
 *   - when quota is unknown or stale, probe once before routing (TTL routing.probeTtlSeconds)
 *   - an agent below routing.fallbackThreshold (default 3%) is skipped
 *   - a usage-limit failure cools the agent down and re-routes to routing.fallbackAgent (DSH)
 *   - every fallback writes a handoff document under ~/.agent-bus/handoffs/
 */
import { createServer } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  BUS_DIR, CONFIG_PATH, MAX_HOPS, archiveMessage, buildEnvelope, ensureDirs, getMessage,
  listMessages, loadAgentState, loadConfig, logLine, newId, resolveDshEndpoint, saveAgentState,
  saveMessage, writeJsonAtomic, fileMtime,
} from './lib.mjs'

const PORT_OVERRIDE = Number(process.env.AGENT_BUS_PORT ?? 0) || 0
const HOST = '127.0.0.1'
const MAX_BODY = 2 * 1024 * 1024
const QUOTA_FAIL_RE = /(usage limit|quota|rate limit|insufficient|too many requests|\b429\b|额度|out of codex messages)/i
const DEFAULT_COOLDOWN_MIN = 30
const DEFAULT_FALLBACK_THRESHOLD = 3
const DEFAULT_PROBE_TTL_SECONDS = 300
const HANDOFF_DIR = join(BUS_DIR, 'handoffs')

// ------------------------------------------------------------------ utilities

function resolveCodexEntry() {
  if (process.env.CODEX_JS) return process.env.CODEX_JS
  const candidates = [
    join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
    join(process.env.LOCALAPPDATA ?? '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

/** Run a command with an argv array (no shell, so Chinese text survives on Windows). */
function runArgv(bin, args, { timeoutMs = 120000, cwd } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(bin, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ ok: false, error: String(error?.message ?? error) })
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
        else child.kill('SIGKILL')
      } catch { /* ignore */ }
    }, timeoutMs)
    child.on('error', (error) => { clearTimeout(timer); resolve({ ok: false, error: String(error?.message ?? error) }) })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, code, stdout: stdout.slice(-8000), stderr: stderr.slice(-2000) })
    })
  })
}

function runCodex(args, options) {
  const entry = resolveCodexEntry()
  if (entry) return runArgv(process.execPath, [entry, ...args], options)
  return runArgv(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'codex', ...args], options)
}

// ------------------------------------------------------------------ quota state

function readState() {
  const state = loadAgentState()
  state.agents = state.agents ?? {}
  return state
}

/** Effective remaining quota as a percentage 0..100, or null when unknown. */
function effectiveRemaining(entry) {
  const quota = entry?.quota
  if (!quota || quota.stale) return null
  const values = []
  if (quota.windows && typeof quota.windows === 'object') {
    for (const window of Object.values(quota.windows)) {
      if (typeof window?.remaining === 'number') values.push(window.remaining)
    }
  }
  if (typeof quota.remaining === 'number') values.push(quota.remaining)
  if (values.length === 0) return null
  return Math.min(...values)
}

/** Score in [0,1]; -1 means "do not pick" (cooling down). */
function scoreOf(entry) {
  const now = Date.now()
  if (entry?.cooldownUntil && entry.cooldownUntil > now) {
    return { score: -1, reason: `cooling until ${new Date(entry.cooldownUntil).toISOString()}` }
  }
  const remaining = effectiveRemaining(entry)
  if (remaining !== null) {
    return { score: Math.max(0, Math.min(1, remaining / 100)), reason: `remaining ${remaining}%` }
  }
  const fails = Number(entry?.consecutiveFails ?? 0)
  return { score: Math.max(0.1, 1 - fails * 0.25), reason: `no quota data; fails=${fails}` }
}

function recordOutcome(name, delivery) {
  const state = readState()
  const entry = state.agents[name] ?? {}
  const now = Date.now()
  const text = String(delivery.detail ?? '')
  if (delivery.ok) {
    entry.lastOkAt = now
    entry.consecutiveFails = 0
    entry.cooldownUntil = 0
    entry.lastError = null
  } else {
    entry.lastFailAt = now
    entry.consecutiveFails = Number(entry.consecutiveFails ?? 0) + 1
    entry.lastError = text.slice(0, 300)
    if (QUOTA_FAIL_RE.test(text)) {
      const minutes = Number(loadConfig().routing?.cooldownMinutes ?? DEFAULT_COOLDOWN_MIN)
      entry.cooldownUntil = now + minutes * 60000
      entry.quota = { ...(entry.quota ?? {}), remaining: 0, source: 'exhausted', updatedAt: now }
    }
  }
  state.agents[name] = entry
  saveAgentState(state)
}

// ------------------------------------------------------------------ quota probing

/** Read Codex plan usage through the local app-server JSON-RPC endpoint. */
function probeCodex() {
  return new Promise((resolve) => {
    const entryPath = resolveCodexEntry()
    const bin = entryPath ? process.execPath : (process.env.ComSpec ?? 'cmd.exe')
    const args = entryPath ? [entryPath, 'app-server'] : ['/d', '/s', '/c', 'codex', 'app-server']
    let child
    try {
      child = spawn(bin, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch {
      return resolve(null)
    }
    let buffer = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* ignore */ }
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), 12000)
    child.on('error', () => { clearTimeout(timer); finish(null) })
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        let message
        try { message = JSON.parse(line) } catch { continue }
        if (message.id === 2 && message.result?.rateLimits) {
          clearTimeout(timer)
          const limits = message.result.rateLimits
          const windows = {}
          if (limits.primary) {
            windows.fiveHour = {
              remaining: Math.max(0, 100 - Number(limits.primary.usedPercent ?? 0)),
              resetAt: limits.primary.resetsAt ?? null,
              windowMins: limits.primary.windowDurationMins ?? null,
            }
          }
          if (limits.secondary) {
            windows.weekly = {
              remaining: Math.max(0, 100 - Number(limits.secondary.usedPercent ?? 0)),
              resetAt: limits.secondary.resetsAt ?? null,
              windowMins: limits.secondary.windowDurationMins ?? null,
            }
          }
          finish({ windows, planType: limits.planType ?? null, source: 'codex-app-server' })
        }
      }
    })
    const send = (payload) => {
      try { child.stdin.write(`${JSON.stringify(payload)}\n`) } catch { /* ignore */ }
    }
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-bus-probe', version: '0' } } })
    send({ jsonrpc: '2.0', method: 'initialized', params: {} })
    send({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} })
  })
}

/** Read Grok quota from the engine's own `/usage` billing log — no CLI invocation. */
function probeGrokFromLogs(agent) {
  const home = agent?.home ?? join(homedir(), '.grok')
  const logPath = join(home, 'logs', 'unified.jsonl')
  if (!existsSync(logPath)) return null
  let text
  try {
    text = readFileSync(logPath, 'utf8')
  } catch {
    return null
  }
  let last = null
  for (const line of text.split('\n')) {
    if (!line.includes('billing: fetched credits config')) continue
    try {
      const record = JSON.parse(line)
      if (record?.ctx?.config && typeof record.ctx.config.creditUsagePercent === 'number') last = record
    } catch { /* skip bad line */ }
  }
  if (!last) return null
  const config = last.ctx.config
  const remaining = Math.max(0, Math.min(100, 100 - config.creditUsagePercent))
  const period = String(config.currentPeriod?.type ?? '')
  const windowKey = /WEEK/i.test(period) ? 'weekly' : (/FIVE|HOUR/i.test(period) ? 'fiveHour' : 'weekly')
  const windows = {}
  windows[windowKey] = {
    remaining,
    resetAt: config.billingPeriodEnd ? Date.parse(config.billingPeriodEnd) : null,
    period,
  }
  const ts = last.ts ?? null
  const ageMs = ts ? Date.now() - Date.parse(ts) : Number.POSITIVE_INFINITY
  return {
    windows,
    source: 'grok-usage-log',
    subscriptionTier: last.ctx.subscriptionTier ?? null,
    logTs: ts,
    stale: !(ageMs < 12 * 3600 * 1000),
  }
}

async function probeGrok(agent) {
  // an explicit quotaProbe.cmd is handled by the generic branch in doProbe
  if (Array.isArray(agent?.quotaProbe?.cmd) && agent.quotaProbe.cmd.length > 0) return null
  return probeGrokFromLogs(agent)
}

async function doProbe(name, config) {
  const agent = config.agents?.[name]
  if (!agent) return null
  let result = null
  try {
    if (Array.isArray(agent.quotaProbe?.cmd) && agent.quotaProbe.cmd.length > 0) {
      const [command, ...rest] = agent.quotaProbe.cmd
      const run = await runArgv(command, rest, { timeoutMs: agent.quotaProbe.timeoutMs ?? 10000 })
      if (run.ok) {
        const match = /(\d+(?:\.\d+)?)/.exec(String(run.stdout ?? ''))
        if (match) result = { remaining: Math.max(0, Math.min(100, Number(match[1]))), source: 'quotaProbe' }
      }
    } else if (name === 'codex') result = await probeCodex()
    else if (name === 'grok') result = await probeGrok(agent)
  } catch {
    result = null
  }
  const state = readState()
  const entry = state.agents[name] ?? {}
  entry.quotaProbeAt = Date.now()
  entry.quotaProbeOk = Boolean(result)
  if (result) {
    entry.quota = { ...(entry.quota ?? {}), ...result, updatedAt: Date.now() }
    const remaining = effectiveRemaining(entry)
    const threshold = Number(config.routing?.fallbackThreshold ?? DEFAULT_FALLBACK_THRESHOLD)
    if (remaining !== null && remaining >= threshold) entry.cooldownUntil = 0
  }
  state.agents[name] = entry
  saveAgentState(state)
  logLine(`PROBE ${name} ok=${Boolean(result)} remaining=${effectiveRemaining(entry)}`)
  return result
}

/** Probe once when quota is unknown or stale, then return the (possibly updated) entry. */
async function ensureQuota(name, config) {
  const agent = config.agents?.[name]
  if (!agent || agent.routable === false) return readState().agents[name] ?? {}
  const entry = readState().agents[name] ?? {}
  const ttl = Number(config.routing?.probeTtlSeconds ?? DEFAULT_PROBE_TTL_SECONDS) * 1000
  const fresh = entry.quotaProbeAt && Date.now() - entry.quotaProbeAt < ttl
  const known = effectiveRemaining(entry) !== null
  if (known && fresh) return entry
  if (config.routing?.probeBeforeRoute === false && !known) return entry
  const result = await doProbe(name, config)
  return result ? (readState().agents[name] ?? entry) : entry
}

async function needsFallback(name, config) {
  const fallback = config.routing?.fallbackAgent
  if (!fallback || name === fallback) return false
  const entry = await ensureQuota(name, config)
  const remaining = effectiveRemaining(entry)
  const threshold = Number(config.routing?.fallbackThreshold ?? DEFAULT_FALLBACK_THRESHOLD)
  return remaining !== null && remaining < threshold
}

async function chooseAuto(config, exclude = []) {
  const candidates = []
  for (const [name, agent] of Object.entries(config.agents ?? {})) {
    if (agent.routable === false) continue
    if (exclude.includes(name)) continue
    const entry = await ensureQuota(name, config)
    const remaining = effectiveRemaining(entry)
    const threshold = Number(config.routing?.fallbackThreshold ?? DEFAULT_FALLBACK_THRESHOLD)
    if (remaining !== null && remaining < threshold) continue // below fallback floor
    const { score, reason } = scoreOf(entry)
    candidates.push({ name, score, reason })
  }
  candidates.sort((a, b) => b.score - a.score)
  const usable = candidates.filter((c) => c.score >= 0)
  return { name: usable[0]?.name ?? null, candidates }
}

// ------------------------------------------------------------------ handoff

function writeHandoff({ reason, originalTo, message, config }) {
  ensureDirs()
  mkdirSync(HANDOFF_DIR, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const file = join(HANDOFF_DIR, `${stamp}-${message.id}.md`)
  const state = readState()
  const entry = state.agents[originalTo] ?? {}
  const remaining = effectiveRemaining(entry)
  const rows = [
    `# 交接文档 — ${message.id}`,
    '',
    `- 生成时间：${new Date().toISOString()}`,
    `- 兜底原因：${reason}`,
    `- 原目标 agent：${originalTo}`,
    `- 剩余额度：${remaining === null ? '未知' : `${remaining}%`}`,
    `- 额度窗口：${entry.quota?.windows ? JSON.stringify(entry.quota.windows) : '(无)'}`,
    `- 兜底目标：${config.routing?.fallbackAgent ?? 'dsh'}`,
    `- 原会话：${message.sessionId ?? '(未指定)'}`,
    `- 消息主题：${message.topic ?? '(无)'}`,
    `- 来源 agent：${message.from}`,
    '',
    '## 原消息正文',
    '',
    message.text ?? '',
    '',
    '## 收尾指令',
    '',
    `1. 接手上述任务，在 DSH 中完成收尾（不要继续向 ${originalTo} 派活）。`,
    '2. 记录已完成/未完成项，更新本文件或产出新的阶段交接文档。',
    `3. 完成后调用 bus_ack({ "ids": ["${message.id}"] }) 归档，并结束工作。`,
  ]
  writeFileSync(file, `${rows.join('\n')}\n`, 'utf8')
  return file
}

// ------------------------------------------------------------------ delivery

async function deliverDsh(agent, message, envelope) {
  const { url, token } = resolveDshEndpoint(agent)
  let sessionId = message.sessionId || agent.defaultSession
  if (!sessionId) {
    const recent = await discoverDsh(agent, 1)
    sessionId = recent[0]?.id ?? null
  }
  if (!sessionId) return { mode: 'queue', ok: false, detail: 'no DSH session id (pass sessionId or set agents.dsh.defaultSession)' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const response = await fetch(`${url}/sessions/${encodeURIComponent(sessionId)}/prompt`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', 'x-bridge-token': token },
      body: JSON.stringify({ text: envelope, mode: 'queue', waitSeconds: 0 }),
    })
    const text = await response.text()
    if (!response.ok) return { mode: 'prompt', ok: false, detail: `DSH ${response.status}: ${text.slice(0, 300)}` }
    return { mode: 'prompt', ok: true, detail: text.slice(0, 300) }
  } catch (error) {
    return { mode: 'prompt', ok: false, detail: String(error?.message ?? error) }
  } finally {
    clearTimeout(timer)
  }
}

async function deliverCodex(agent, message, envelope) {
  const thread = message.sessionId || agent.defaultSession
  if (!thread) return { mode: 'queue', ok: false, detail: 'no Codex thread id (pass sessionId or set agents.codex.defaultSession)' }
  if (agent.autoDeliver === false) return { mode: 'queue', ok: true, detail: 'queued only (agents.codex.autoDeliver=false)' }
  const args = ['queue', '--thread', thread, '--message', envelope]
  if (agent.resume !== false) args.push('--resume')
  const result = await runCodex(args, { timeoutMs: agent.timeoutMs ?? 60000 })
  if (!result.ok) return { mode: 'queue', ok: false, detail: `${result.error ?? result.stderr ?? result.code}`.slice(0, 400) }
  return { mode: 'queue', ok: true, detail: (result.stdout || '').trim().slice(0, 300) }
}

async function deliverGrok(agent, message, envelope) {
  const session = message.sessionId || agent.defaultSession
  if (agent.mode !== 'exec') {
    return { mode: 'queue', ok: true, detail: 'queued for grok (MCP bus_inbox; set agents.grok.mode="exec" for headless resume)' }
  }
  if (!session) return { mode: 'queue', ok: false, detail: 'no Grok session id' }
  const bin = agent.bin || join(homedir(), '.grok', 'bin', process.platform === 'win32' ? 'grok.exe' : 'grok')
  const args = ['agent', 'headless', '--resume', session, '--message', envelope]
  const result = await runArgv(bin, args, { timeoutMs: agent.timeoutMs ?? 180000, cwd: agent.cwd })
  return { mode: 'exec', ok: result.ok, detail: (result.error ?? result.stderr ?? result.stdout ?? '').slice(0, 400) }
}

async function dispatch(message) {
  const config = loadConfig()
  const agent = config.agents?.[message.to]
  if (!agent) return { mode: 'queue', ok: false, detail: `unknown target "${message.to}"` }
  const envelope = buildEnvelope(message)
  try {
    if (message.to === 'dsh') return await deliverDsh(agent, message, envelope)
    if (message.to === 'codex') return await deliverCodex(agent, message, envelope)
    if (message.to === 'grok') return await deliverGrok(agent, message, envelope)
    return { mode: 'queue', ok: true, detail: 'no dispatcher — stays queued for MCP pickup' }
  } catch (error) {
    return { mode: 'queue', ok: false, detail: String(error?.message ?? error) }
  }
}

/** After a quota failure, re-route the same work to the fallback agent with a handoff doc. */
async function routeToFallback(message, delivery, reasonText) {
  const config = loadConfig()
  const fallback = config.routing?.fallbackAgent
  if (!fallback || message.fallback || message.to === fallback) return null
  const handoff = writeHandoff({ reason: reasonText, originalTo: message.to, message, config })
  const forwarded = {
    ...message,
    id: newId(),
    to: fallback,
    sessionId: config.agents?.[fallback]?.defaultSession ?? null,
    status: 'pending',
    ts: Date.now(),
    delivery: null,
    routing: { mode: 'fallback', picked: fallback, handoff, reason: reasonText },
    fallback: { from: message.to, reason: reasonText, handoff, originalId: message.id },
    text: `【额度兜底】${message.to} 无法继续（${reasonText}），请在 ${fallback} 完成本次收尾并结束工作。\n交接文档：${handoff}\n\n原消息：\n${message.text}`,
  }
  saveMessage(forwarded)
  logLine(`FALLBACK ${message.id} -> ${fallback} handoff=${handoff}`)
  const result = await dispatch(forwarded)
  const current = getMessage(forwarded.id) ?? forwarded
  current.delivery = { ...result, at: Date.now() }
  saveMessage(current)
  recordOutcome(fallback, result)
  return { id: forwarded.id, to: fallback, handoff, delivery: result }
}

// ------------------------------------------------------------------ sessions

function decodeCwd(name) {
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}

function discoverCodex(agent, limit) {
  const codexHome = agent?.home ?? join(homedir(), '.codex')
  const index = join(codexHome, 'session_index.jsonl')
  if (!existsSync(index)) return []
  const rows = []
  for (const line of readFileSync(index, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (row?.id) rows.push({ id: row.id, name: row.thread_name ?? null, updatedAt: row.updated_at ?? null, kind: 'codex' })
    } catch { /* skip bad line */ }
  }
  rows.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  return rows.slice(0, limit)
}

function discoverGrok(agent, limit) {
  const grokHome = agent?.home ?? join(homedir(), '.grok')
  const out = []
  const sessionsRoot = join(grokHome, 'sessions')
  if (existsSync(sessionsRoot)) {
    for (const cwdDir of readdirSync(sessionsRoot)) {
      const cwdPath = join(sessionsRoot, cwdDir)
      let stat
      try { stat = statSync(cwdPath) } catch { continue }
      if (!stat.isDirectory()) continue
      for (const sessionId of readdirSync(cwdPath)) {
        const sessionDir = join(cwdPath, sessionId)
        const history = join(sessionDir, 'prompt_history.jsonl')
        if (!existsSync(sessionDir) || !existsSync(history)) continue
        out.push({ id: sessionId, cwd: decodeCwd(cwdDir), kind: 'grok-cli', updatedAt: new Date(fileMtime(history)).toISOString() })
      }
    }
  }
  const desktopRoot = join(grokHome, 'agent-host-daemon', 'cursor_agent_stores')
  if (existsSync(desktopRoot)) {
    for (const id of readdirSync(desktopRoot)) {
      if (id.startsWith('u')) continue // user partition, not a session
      const dir = join(desktopRoot, id)
      try {
        if (!statSync(dir).isDirectory()) continue
      } catch { continue }
      out.push({ id, cwd: null, kind: 'grok-desktop', updatedAt: new Date(fileMtime(dir)).toISOString() })
    }
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return out.slice(0, limit)
}

async function discoverDsh(agent, limit) {
  const { url, token } = resolveDshEndpoint(agent)
  try {
    const response = await fetch(`${url}/sessions?limit=${limit}`, { headers: { 'x-bridge-token': token } })
    if (!response.ok) return []
    const payload = await response.json()
    return (payload.sessions ?? payload ?? []).map((s) => ({
      id: s.sessionId ?? s.id, name: s.title ?? null, cwd: s.cwd ?? null, updatedAt: s.updatedAt ?? null, kind: 'dsh',
    }))
  } catch {
    return []
  }
}

// ------------------------------------------------------------------ http

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) { reject(new Error('body too large')); request.destroy(); return }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch (error) { reject(new Error(`invalid JSON: ${error.message}`)) }
    })
    request.on('error', reject)
  })
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload, null, 2)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}

function pendingFor(agent, topic) {
  return listMessages()
    .filter((m) => m.to === agent && m.status === 'pending')
    .filter((m) => !topic || m.topic === topic)
    .sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0))
}

async function handle(request, response) {
  const url = new URL(request.url ?? '/', `http://${HOST}`)
  const config = loadConfig()

  if (url.pathname === '/health') return sendJson(response, 200, { ok: true, uptimeSeconds: Math.round(process.uptime()), pid: process.pid })
  if ((request.headers['x-bus-token'] ?? '') !== (config.token ?? '')) return sendJson(response, 401, { error: 'bad token' })

  if (request.method === 'POST' && url.pathname === '/send') {
    const body = await readBody(request)
    if (!body.from || !body.to || !body.text) return sendJson(response, 400, { error: 'from, to and text are required' })
    let target = String(body.to)
    let routing = null
    let forwardedFrom = null

    if (target === 'auto' || target === 'sub') {
      const picked = await chooseAuto(config, Array.isArray(body.exclude) ? body.exclude : [])
      if (picked.name) {
        routing = { mode: 'auto', picked: picked.name, candidates: picked.candidates.map((c) => ({ name: c.name, score: Number(c.score.toFixed(2)), reason: c.reason })) }
        target = picked.name
      } else if (config.routing?.fallbackAgent) {
        target = config.routing.fallbackAgent
        routing = { mode: 'fallback', picked: target, reason: 'no routable agent left' }
      } else {
        return sendJson(response, 503, {
          error: 'no routable agent available (all cooling down or disabled)',
          candidates: picked.candidates.map((c) => ({ name: c.name, score: Number(c.score.toFixed(2)), reason: c.reason })),
        })
      }
    } else if (await needsFallback(target, config)) {
      const original = target
      const remaining = effectiveRemaining(readState().agents[original] ?? {})
      target = config.routing.fallbackAgent
      forwardedFrom = original
      routing = { mode: 'quota-fallback', picked: target, reason: `remaining ${remaining}% < ${config.routing.fallbackThreshold ?? DEFAULT_FALLBACK_THRESHOLD}%` }
    }

    let hop = Number(body.hop ?? 0)
    if (!body.hop && body.replyTo) {
      const parent = getMessage(body.replyTo)
      if (parent) hop = Number(parent.hop ?? 0) + 1
    }
    if (hop > MAX_HOPS) return sendJson(response, 409, { error: `hop limit ${MAX_HOPS} reached — refusing to relay further` })

    const message = {
      id: body.id ?? newId(),
      from: String(body.from),
      to: target,
      text: String(body.text),
      topic: body.topic ?? null,
      sessionId: body.sessionId ?? null,
      replyTo: body.replyTo ?? null,
      replyExpected: Boolean(body.replyExpected),
      conversationId: body.conversationId ?? body.replyTo ?? null,
      hop,
      ts: Date.now(),
      status: 'pending',
      routing,
      delivery: null,
    }

    if (forwardedFrom) {
      const handoff = writeHandoff({ reason: routing.reason, originalTo: forwardedFrom, message: { ...message, to: forwardedFrom }, config })
      message.fallback = { from: forwardedFrom, reason: routing.reason, handoff, originalId: body.id ?? null }
      routing.handoff = handoff
      message.text = `【额度兜底】${forwardedFrom} 剩余额度 ${effectiveRemaining(readState().agents[forwardedFrom] ?? {})}%（低于阈值），请在 ${target} 完成本次收尾并结束工作。\n交接文档：${handoff}\n\n原消息：\n${message.text}`
      message.sessionId = config.agents?.[target]?.defaultSession ?? null
      logLine(`PRE-FALLBACK -> ${target} handoff=${handoff}`)
    }

    saveMessage(message)
    logLine(`SEND ${message.from}->${message.to} id=${message.id} hop=${hop} routing=${routing?.mode ?? '-'}`)
    dispatch(message).then(async (delivery) => {
      const current = getMessage(message.id) ?? message
      current.delivery = { ...delivery, at: Date.now() }
      if (delivery.ok === false && delivery.mode === 'queue') current.lastError = delivery.detail
      saveMessage(current)
      recordOutcome(message.to, delivery)
      logLine(`DELIVER ${message.id} -> ${message.to} mode=${delivery.mode} ok=${delivery.ok} ${String(delivery.detail ?? '').slice(0, 160)}`)
      if (!delivery.ok && QUOTA_FAIL_RE.test(String(delivery.detail ?? ''))) {
        const forwarded = await routeToFallback(message, delivery, 'usage limit reached')
        if (forwarded) {
          const after = getMessage(message.id) ?? message
          after.fallback = { ...(after.fallback ?? {}), ...forwarded }
          saveMessage(after)
        }
      }
    }).catch((error) => logLine(`DELIVER ${message.id} crashed: ${error?.message ?? error}`))
    return sendJson(response, 202, { accepted: true, id: message.id, from: message.from, to: message.to, hop, routing })
  }

  if (request.method === 'GET' && url.pathname === '/inbox') {
    const agent = url.searchParams.get('agent')
    if (!agent) return sendJson(response, 400, { error: 'agent is required' })
    const topic = url.searchParams.get('topic') || null
    const messages = pendingFor(agent, topic)
    const delivered = messages.map((m) => {
      const next = { ...m, status: 'delivered', deliveredAt: Date.now() }
      saveMessage(next)
      logLine(`INBOX ${agent} picked ${m.id}`)
      return next
    })
    return sendJson(response, 200, {
      agent, count: delivered.length,
      messages: delivered.map((m) => ({ id: m.id, from: m.from, to: m.to, topic: m.topic, text: m.text, hop: m.hop, ts: m.ts, replyTo: m.replyTo, fallback: m.fallback ?? null })),
      hint: delivered.length === 0 ? '队列为空。' : '处理完调用 bus_ack({ids:[...]}) 归档；需要回话用 bus_send。',
    })
  }

  if (request.method === 'POST' && url.pathname === '/ack') {
    const body = await readBody(request)
    const ids = Array.isArray(body.ids) ? body.ids : []
    const acked = ids.filter((id) => archiveMessage(id))
    logLine(`ACK ${acked.length}/${ids.length}`)
    return sendJson(response, 200, { acked, missing: ids.filter((id) => !acked.includes(id)) })
  }

  if (request.method === 'GET' && url.pathname === '/status') {
    const id = url.searchParams.get('id')
    if (id) {
      const message = getMessage(id)
      return message ? sendJson(response, 200, message) : sendJson(response, 404, { error: `no message ${id}` })
    }
    const all = listMessages()
    const byAgent = {}
    for (const message of all) {
      byAgent[message.to] = byAgent[message.to] ?? { pending: 0, delivered: 0 }
      byAgent[message.to][message.status === 'pending' ? 'pending' : 'delivered'] += 1
    }
    const recent = all.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0)).slice(0, 20)
      .map((m) => ({ id: m.id, from: m.from, to: m.to, status: m.status, ts: m.ts, delivery: m.delivery?.mode ?? null, deliveryOk: m.delivery?.ok ?? null, routing: m.routing?.mode ?? null }))
    const done = listMessages(join(BUS_DIR, 'done')).length
    return sendJson(response, 200, { ok: true, pid: process.pid, total: all.length, archived: done, byAgent, recent })
  }

  if (request.method === 'GET' && url.pathname === '/agents') {
    const summary = {}
    for (const [name, agent] of Object.entries(config.agents ?? {})) {
      summary[name] = {
        kind: agent.kind ?? null,
        routable: agent.routable !== false,
        autoDeliver: agent.autoDeliver !== false,
        mode: agent.mode ?? 'queue',
        defaultSession: agent.defaultSession ?? null,
      }
    }
    return sendJson(response, 200, { agents: summary, routing: config.routing ?? {} })
  }

  if (request.method === 'GET' && url.pathname === '/quota') {
    const rows = {}
    for (const [name, agent] of Object.entries(config.agents ?? {})) {
      const entry = agent.routable === false ? (readState().agents[name] ?? {}) : await ensureQuota(name, config)
      const { score, reason } = scoreOf(entry)
      const remaining = effectiveRemaining(entry)
      rows[name] = {
        routable: agent.routable !== false,
        score: Number(score.toFixed(2)),
        selectable: score >= 0,
        reason,
        remaining,
        rawRemaining: entry.quota?.remaining ?? (entry.quota?.windows ? Object.values(entry.quota.windows).reduce((min, w) => (typeof w?.remaining === 'number' ? Math.min(min, w.remaining) : min), 100) : null),
        windows: entry.quota?.windows ?? null,
        source: entry.quota?.source ?? null,
        planType: entry.quota?.planType ?? null,
        stale: entry.quota?.stale ?? false,
        logTs: entry.quota?.logTs ?? null,
        subscriptionTier: entry.quota?.subscriptionTier ?? null,
        resetAt: entry.quota?.resetAt ?? null,
        probedAt: entry.quotaProbeAt ?? null,
        probeOk: entry.quotaProbeOk ?? null,
        cooldownUntil: entry.cooldownUntil ?? 0,
        consecutiveFails: entry.consecutiveFails ?? 0,
        lastError: entry.lastError ?? null,
        lastOkAt: entry.lastOkAt ?? null,
        belowFallback: remaining !== null && remaining < Number(config.routing?.fallbackThreshold ?? DEFAULT_FALLBACK_THRESHOLD),
      }
    }
    return sendJson(response, 200, {
      agents: rows,
      cooldownMinutes: config.routing?.cooldownMinutes ?? DEFAULT_COOLDOWN_MIN,
      fallbackAgent: config.routing?.fallbackAgent ?? null,
      fallbackThreshold: config.routing?.fallbackThreshold ?? DEFAULT_FALLBACK_THRESHOLD,
      probeTtlSeconds: config.routing?.probeTtlSeconds ?? DEFAULT_PROBE_TTL_SECONDS,
    })
  }

  if (request.method === 'POST' && url.pathname === '/quota/probe') {
    const body = await readBody(request)
    const name = body.agent
    if (!name) return sendJson(response, 400, { error: 'agent is required' })
    const result = await doProbe(name, config)
    const entry = readState().agents[name] ?? {}
    return sendJson(response, 200, { ok: Boolean(result), agent: name, probe: result, quota: entry.quota ?? null, effectiveRemaining: effectiveRemaining(entry) })
  }

  if (request.method === 'POST' && url.pathname === '/quota') {
    const body = await readBody(request)
    if (!body.agent) return sendJson(response, 400, { error: 'agent is required' })
    const state = readState()
    const entry = state.agents[body.agent] ?? {}
    const windows = body.windows && typeof body.windows === 'object' ? body.windows : entry.quota?.windows ?? null
    entry.quota = {
      remaining: typeof body.remaining === 'number' ? body.remaining : entry.quota?.remaining ?? null,
      windows,
      resetAt: body.resetAt ?? entry.quota?.resetAt ?? null,
      source: body.source ?? 'manual',
      updatedAt: Date.now(),
    }
    if (body.clearCooldown) entry.cooldownUntil = 0
    state.agents[body.agent] = entry
    saveAgentState(state)
    logLine(`QUOTA ${body.agent} remaining=${effectiveRemaining(entry)} source=${entry.quota.source}`)
    return sendJson(response, 200, { ok: true, agent: body.agent, quota: entry.quota, effectiveRemaining: effectiveRemaining(entry) })
  }

  if (request.method === 'GET' && url.pathname === '/sessions') {
    const agent = url.searchParams.get('agent') ?? 'codex'
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 20) || 20, 1), 200)
    let sessions = []
    if (agent === 'codex') sessions = discoverCodex(config.agents?.codex, limit)
    else if (agent === 'grok') sessions = discoverGrok(config.agents?.grok, limit)
    else if (agent === 'dsh') sessions = await discoverDsh(config.agents?.dsh, limit)
    else return sendJson(response, 400, { error: `unknown agent ${agent}` })
    return sendJson(response, 200, { agent, count: sessions.length, sessions })
  }

  return sendJson(response, 404, { error: `no route ${request.method} ${url.pathname}` })
}

const config = loadConfig()
const port = PORT_OVERRIDE || Number(config.port ?? 53700)
const server = createServer((request, response) => {
  handle(request, response).catch((error) => {
    logLine(`HTTP error ${request.method} ${request.url}: ${error?.message ?? error}`)
    if (!response.headersSent) sendJson(response, 500, { error: String(error?.message ?? error) })
    else response.end()
  })
})

server.on('error', (error) => {
  if (error?.code === 'EADDRINUSE') {
    console.error(`agent-bus: port ${port} already in use (another bus is probably running).`)
    process.exit(3)
  }
  console.error('agent-bus: server error', error)
  process.exit(1)
})

server.listen(port, HOST, () => {
  ensureDirs()
  writeJsonAtomic(join(BUS_DIR, 'running.json'), { pid: process.pid, port, startedAt: Date.now(), configPath: CONFIG_PATH })
  logLine(`BUS START pid=${process.pid} port=${port}`)
  console.log(`agent-bus listening on http://${HOST}:${port}  (state: ${BUS_DIR})`)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    logLine(`BUS STOP pid=${process.pid} signal=${signal}`)
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 1500)
  })
}
