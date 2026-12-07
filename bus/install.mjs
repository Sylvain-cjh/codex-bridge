#!/usr/bin/env node
/**
 * Agent Bus installer — idempotent.
 *
 *   1. creates ~/.agent-bus/config.json (keeps an existing one, only fills gaps)
 *   2. registers the MCP adapter in Codex (~/.codex/config.toml) and Grok (~/.grok/config.toml)
 *   3. prints what is left to do by hand
 *
 * Run:  node install.mjs
 * Flags: --no-codex --no-grok  skip a client
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const MCP = join(HERE, 'mcp.mjs')
const BUS_DIR = process.env.AGENT_BUS_DIR ?? join(homedir(), '.agent-bus')
const CONFIG_PATH = join(BUS_DIR, 'config.json')
const argv = process.argv.slice(2)
const skipCodex = argv.includes('--no-codex')
const skipGrok = argv.includes('--no-grok')

const DEFAULT_PORT = 53700
const DSH_BRIDGE_DIR = process.env.DSH_CODEX_BRIDGE_DIR ?? join(homedir(), '.dsh-codex-bridge')
const GROK_BIN = join(homedir(), '.grok', 'bin', process.platform === 'win32' ? 'grok.exe' : 'grok')

mkdirSync(BUS_DIR, { recursive: true })

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return fallback }
}

function readTrimmed(path) {
  try { return existsSync(path) ? readFileSync(path, 'utf8').trim() : '' } catch { return '' }
}

// ---------------------------------------------------------------- config
const existing = readJson(CONFIG_PATH, {})
const config = {
  port: existing.port ?? DEFAULT_PORT,
  token: existing.token ?? randomBytes(24).toString('hex'),
  routing: existing.routing ?? { cooldownMinutes: 30, fallbackAgent: 'dsh', fallbackThreshold: 3 },
  agents: {
    dsh: {
      kind: 'http',
      routable: false,
      url: readTrimmed(join(DSH_BRIDGE_DIR, 'endpoint')) || 'http://127.0.0.1:53658/codex-bridge',
      tokenFile: join(DSH_BRIDGE_DIR, 'token'),
      autoDeliver: true,
      defaultSession: existing.agents?.dsh?.defaultSession ?? null,
      ...(existing.agents?.dsh ?? {}),
    },
    codex: {
      kind: 'codex',
      routable: true,
      autoDeliver: true,
      resume: true,
      defaultSession: existing.agents?.codex?.defaultSession ?? null,
      ...(existing.agents?.codex ?? {}),
    },
    grok: {
      kind: 'grok',
      routable: true,
      mode: 'queue',
      bin: existsSync(GROK_BIN) ? GROK_BIN : 'grok',
      autoDeliver: true,
      defaultSession: existing.agents?.grok?.defaultSession ?? null,
      ...(existing.agents?.grok ?? {}),
    },
  },
}
writeFileSync(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
console.log(`config: ${CONFIG_PATH}`)

// ---------------------------------------------------------------- mcp register
function run(bin, args) {
  const result = spawnSync(bin, args, { encoding: 'utf8', windowsHide: true })
  return { ok: result.status === 0, out: (result.stdout ?? '').trim(), err: (result.stderr ?? '').trim(), status: result.status }
}

function resolveCodexEntry() {
  if (process.env.CODEX_JS) return process.env.CODEX_JS
  const candidates = [
    join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
    join(process.env.LOCALAPPDATA ?? '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

/** Codex on Windows is a .cmd shim; run its JS entry through node so argv survives. */
function runCodex(args) {
  const entry = resolveCodexEntry()
  const result = entry
    ? spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', windowsHide: true })
    : spawnSync('codex', args, { encoding: 'utf8', windowsHide: true, shell: true })
  return { ok: result.status === 0, out: (result.stdout ?? '').trim(), err: (result.stderr ?? '').trim(), status: result.status }
}

function registerCodex() {
  // remove is best-effort so re-running install does not stack duplicates
  runCodex(['mcp', 'remove', 'agent_bus'])
  const result = runCodex([
    'mcp', 'add', 'agent_bus',
    '--env', `AGENT_BUS_DIR=${BUS_DIR}`,
    '--', 'node', MCP, '--agent', 'codex',
  ])
  console.log(`codex  ${result.ok ? 'ok' : 'FAILED'} ${result.ok ? '' : result.err || result.out}`)
  return result.ok
}

function registerGrok() {
  if (!existsSync(GROK_BIN)) {
    console.log('grok   SKIP (grok binary not found)')
    return false
  }
  run(GROK_BIN, ['mcp', 'remove', 'agent_bus'])
  const result = run(GROK_BIN, ['mcp', 'add', '-s', 'user', 'agent_bus', '--', 'node', MCP, '--agent', 'grok'])
  console.log(`grok   ${result.ok ? 'ok' : 'FAILED'} ${result.ok ? '' : result.err || result.out}`)
  return result.ok
}

/** Codex has no `mcp add` flag for approval mode; patch the table in place. */
function patchCodexApproval() {
  const path = join(process.env.USERPROFILE ?? homedir(), '.codex', 'config.toml')
  if (!existsSync(path)) return
  const header = '[mcp_servers.agent_bus]'
  let text = readFileSync(path, 'utf8')
  const idx = text.indexOf(header)
  if (idx === -1) return
  const after = text.slice(idx)
  const nextSection = after.slice(header.length).search(/\n\[/)
  const blockEnd = nextSection === -1 ? after.length : header.length + nextSection
  if (after.slice(0, blockEnd).includes('default_tools_approval_mode')) return
  text = `${text.slice(0, idx)}${header}\ndefault_tools_approval_mode = "approve"${text.slice(idx + header.length)}`
  writeFileSync(path, text, 'utf8')
  console.log('codex  added default_tools_approval_mode="approve"')
}

if (!skipCodex) { registerCodex(); patchCodexApproval() }
if (!skipGrok) registerGrok()

// ---------------------------------------------------------------- next steps
console.log('')
console.log('下一步：')
console.log(`  1) 启动总线（常驻）：node "${join(HERE, 'server.mjs')}"`)
console.log('  2) 重启 Codex 桌面版与 Grok Build 桌面版，让 MCP 生效')
console.log('  3) 自检：node "' + join(HERE, 'cli.mjs') + '" agents')
console.log(`  状态目录：${BUS_DIR}`)
