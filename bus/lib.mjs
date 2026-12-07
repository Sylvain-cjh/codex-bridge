#!/usr/bin/env node
/**
 * Agent Bus — shared helpers (paths, config, envelope, message store, HTTP client).
 *
 * Everything is plain Node (>=20), no third-party deps, Windows-first.
 * The store is one JSON file per message under ~/.agent-bus/messages/; state changes
 * use write-temp-then-rename so a crash never leaves a half-written message.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

export const BUS_DIR = process.env.AGENT_BUS_DIR ?? join(homedir(), '.agent-bus')
export const MSG_DIR = join(BUS_DIR, 'messages')
export const DONE_DIR = join(BUS_DIR, 'done')
export const LOG_DIR = join(BUS_DIR, 'logs')
export const CONFIG_PATH = join(BUS_DIR, 'config.json')
export const LOG_PATH = join(LOG_DIR, 'bus.log')

export const MAX_HOPS = 6

export function ensureDirs() {
  for (const dir of [BUS_DIR, MSG_DIR, DONE_DIR, LOG_DIR]) mkdirSync(dir, { recursive: true })
}

export function readJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJsonAtomic(path, value) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, path)
}

export function loadConfig() {
  ensureDirs()
  const config = readJson(CONFIG_PATH)
  if (!config) throw new Error(`agent-bus config missing at ${CONFIG_PATH} — run: node install.mjs`)
  return config
}

export function newId(prefix = 'msg') {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
}

export function logLine(text) {
  try {
    ensureDirs()
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${text}\n`, 'utf8')
  } catch {
    /* logging must never break a delivery */
  }
}

function readFileTrimmed(path) {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8').trim() : ''
  } catch {
    return ''
  }
}

/** Resolve DSH's HTTP prompt endpoint + token (config may point at a token file). */
export function resolveDshEndpoint(agentConfig) {
  const url = (agentConfig?.url ?? 'http://127.0.0.1:53658/codex-bridge').replace(/\/$/, '')
  const token = agentConfig?.token
    ?? (agentConfig?.tokenFile ? readFileTrimmed(agentConfig.tokenFile.replace('~', homedir())) : '')
  return { url, token }
}

/** The envelope is what the peer's model actually reads: human header + body. */
export function buildEnvelope(message) {
  const hop = `${message.hop ?? 0}/${MAX_HOPS}`
  const lines = [
    '=== AGENT BUS MESSAGE ===',
    `from: ${message.from}`,
    `to: ${message.to}`,
    `id: ${message.id}`,
    `reply-to: ${message.replyTo ?? '(none)'}`,
    `conversation: ${message.conversationId ?? message.id} | hop ${hop}`,
  ]
  if (message.topic) lines.push(`topic: ${message.topic}`)
  lines.push('')
  lines.push(message.text ?? '')
  lines.push('')
  lines.push('---')
  lines.push(`处理完后调用 MCP 工具 bus_ack({ "ids": ["${message.id}"] }) 归档；`)
  lines.push(`若要回话，用 bus_send({ "to": "${message.from}", "text": "...", "replyTo": "${message.id}" })。`)
  return lines.join('\n')
}

export function listMessages(dir = MSG_DIR) {
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const message = readJson(join(dir, name))
    if (message && typeof message === 'object') out.push(message)
  }
  return out
}

export function getMessage(id) {
  return readJson(join(MSG_DIR, `${id}.json`))
}

export function saveMessage(message) {
  writeJsonAtomic(join(MSG_DIR, `${message.id}.json`), message)
}

export function archiveMessage(id) {
  const src = join(MSG_DIR, `${id}.json`)
  if (!existsSync(src)) return false
  const message = readJson(src, {})
  const dst = join(DONE_DIR, `${id}.json`)
  try {
    writeJsonAtomic(dst, { ...message, status: 'acked', ackedAt: Date.now() })
    unlinkSync(src)
  } catch {
    return false
  }
  return true
}

export function isProcessAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Small HTTP client for talking to the bus server from MCP / CLI adapters. */
export async function busFetch(config, pathname, { method = 'GET', body, timeoutMs = 15000 } = {}) {
  const base = `http://127.0.0.1:${config.port ?? 53700}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${base}${pathname}`, {
      method,
      signal: controller.signal,
      headers: { 'content-type': 'application/json', 'x-bus-token': config.token ?? '' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let payload = {}
    try {
      payload = text ? JSON.parse(text) : {}
    } catch {
      throw new Error(`bus returned non-JSON (${response.status}): ${text.slice(0, 200)}`)
    }
    if (!response.ok) throw new Error(`bus error ${response.status}: ${payload?.error ?? text.slice(0, 200)}`)
    return payload
  } finally {
    clearTimeout(timer)
  }
}

export function fileMtime(path) {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

/** Per-agent runtime state: quota reading, failure streak, cooldown. */
export const AGENTS_STATE_PATH = join(BUS_DIR, 'agents-state.json')

export function loadAgentState() {
  const state = readJson(AGENTS_STATE_PATH, null)
  if (!state || typeof state !== 'object') return { agents: {}, updatedAt: null }
  state.agents = state.agents && typeof state.agents === 'object' ? state.agents : {}
  return state
}

export function saveAgentState(state) {
  state.updatedAt = Date.now()
  writeJsonAtomic(AGENTS_STATE_PATH, state)
}
