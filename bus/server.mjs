#!/usr/bin/env node
/**
 * Agent Bus server — a single durable message queue plus per-target delivery.
 *
 *   HTTP 127.0.0.1:<port>   token guarded (header x-bus-token)
 *   POST /send     { from, to, text, topic?, sessionId?, replyTo?, replyExpected? }
 *   GET  /inbox    ?agent=codex&topic=       -> pending messages for that agent (marked delivered)
 *   POST /ack      { ids: [] }
 *   GET  /status   [?id=]                    -> counts / one message / recent
 *   GET  /agents                             -> configured agents + liveness
 *   GET  /sessions ?agent=codex|grok|dsh
 *   GET  /health
 *
 * Delivery is fire-and-forget: a message is written to disk first, so nothing is
 * lost if the target is closed. Per-target dispatch:
 *   dsh    -> POST the DSH bridge prompt endpoint (starts a real turn)
 *   codex  -> `codex queue --thread <id> --message <envelope> [--resume]`
 *   grok   -> queue only by default; `mode: "exec"` runs `grok` headless resume
 */
import { createServer } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  BUS_DIR, CONFIG_PATH, MAX_HOPS, archiveMessage, buildEnvelope, ensureDirs, getMessage,
  isProcessAlive, listMessages, loadConfig, logLine, newId, readJson, resolveDshEndpoint,
  saveMessage, writeJsonAtomic, fileMtime,
} from './lib.mjs'

const PORT_OVERRIDE = Number(process.env.AGENT_BUS_PORT ?? 0) || 0
const HOST = '127.0.0.1'
const MAX_BODY = 2 * 1024 * 1024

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
      resolve({ ok: code === 0, code, stdout: stdout.slice(-4000), stderr: stderr.slice(-2000) })
    })
  })
}

function runCodex(args, options) {
  const entry = resolveCodexEntry()
  if (entry) return runArgv(process.execPath, [entry, ...args], options)
  // fallback: codex is a .cmd shim on Windows, needs shell
  return runArgv(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'codex', ...args], options)
}

// ------------------------------------------------------------------ delivery

async function deliverDsh(agent, message, envelope) {
  const { url, token } = resolveDshEndpoint(agent)
  const sessionId = message.sessionId || agent.defaultSession
  if (!sessionId) return { mode: 'queue', ok: false, detail: 'no DSH sessionId (pass sessionId or set agents.dsh.defaultSession)' }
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
    let hop = Number(body.hop ?? 0)
    if (!body.hop && body.replyTo) {
      const parent = getMessage(body.replyTo)
      if (parent) hop = Number(parent.hop ?? 0) + 1
    }
    if (hop > MAX_HOPS) return sendJson(response, 409, { error: `hop limit ${MAX_HOPS} reached — refusing to relay further` })
    const message = {
      id: body.id ?? newId(),
      from: String(body.from),
      to: String(body.to),
      text: String(body.text),
      topic: body.topic ?? null,
      sessionId: body.sessionId ?? null,
      replyTo: body.replyTo ?? null,
      replyExpected: Boolean(body.replyExpected),
      conversationId: body.conversationId ?? body.replyTo ?? null,
      hop,
      ts: Date.now(),
      status: 'pending',
      delivery: null,
    }
    saveMessage(message)
    logLine(`SEND ${message.from}->${message.to} id=${message.id} hop=${hop} bytes=${message.text.length}`)
    // fire and forget — the HTTP reply does not wait for the target
    dispatch(message).then((delivery) => {
      const current = getMessage(message.id) ?? message
      current.delivery = { ...delivery, at: Date.now() }
      if (delivery.ok === false && delivery.mode === 'queue') current.lastError = delivery.detail
      saveMessage(current)
      logLine(`DELIVER ${message.id} -> ${message.to} mode=${delivery.mode} ok=${delivery.ok} ${String(delivery.detail ?? '').slice(0, 160)}`)
    }).catch((error) => logLine(`DELIVER ${message.id} crashed: ${error?.message ?? error}`))
    return sendJson(response, 202, { accepted: true, id: message.id, from: message.from, to: message.to, hop })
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
      messages: delivered.map((m) => ({ id: m.id, from: m.from, to: m.to, topic: m.topic, text: m.text, hop: m.hop, ts: m.ts, replyTo: m.replyTo })),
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
      .map((m) => ({ id: m.id, from: m.from, to: m.to, status: m.status, ts: m.ts, delivery: m.delivery?.mode ?? null, deliveryOk: m.delivery?.ok ?? null }))
    const done = listMessages(join(BUS_DIR, 'done')).length
    return sendJson(response, 200, { ok: true, pid: process.pid, total: all.length, archived: done, byAgent, recent })
  }

  if (request.method === 'GET' && url.pathname === '/agents') {
    const summary = {}
    for (const [name, agent] of Object.entries(config.agents ?? {})) {
      summary[name] = {
        kind: agent.kind ?? null,
        autoDeliver: agent.autoDeliver !== false,
        mode: agent.mode ?? 'queue',
        defaultSession: agent.defaultSession ?? null,
      }
    }
    return sendJson(response, 200, { agents: summary })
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
