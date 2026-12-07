#!/usr/bin/env node
/**
 * Agent Bus — start/stop helpers for the shared bus server.
 *
 *   node control.mjs start     start the server in the background (detached)
 *   node control.mjs stop      stop the running server
 *   node control.mjs status    show whether it is running
 *   node control.mjs restart
 *
 * The server binds 127.0.0.1 only and stores state under ~/.agent-bus/.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER = join(HERE, 'server.mjs')
const BUS_DIR = process.env.AGENT_BUS_DIR ?? join(homedir(), '.agent-bus')
const RUNNING = join(BUS_DIR, 'running.json')
const LOG = join(BUS_DIR, 'logs', 'server.out.log')

function readRunning() {
  try { return JSON.parse(readFileSync(RUNNING, 'utf8')) } catch { return null }
}

function alive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

function status() {
  const running = readRunning()
  const ok = running && alive(running.pid)
  console.log(JSON.stringify({ running: Boolean(ok), ...(running ?? {}) }, null, 2))
  return Boolean(ok)
}

function start() {
  const running = readRunning()
  if (running && alive(running.pid)) {
    console.log(`already running (pid ${running.pid}, port ${running.port})`)
    return
  }
  const child = spawn(process.execPath, [SERVER], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
  })
  child.unref()
  console.log(`started pid ${child.pid}`)
  setTimeout(status, 800)
}

function stop() {
  const running = readRunning()
  if (!running || !alive(running.pid)) {
    console.log('not running')
    return
  }
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(running.pid), '/T', '/F'], { windowsHide: true })
  else process.kill(running.pid, 'SIGTERM')
  console.log(`stopped pid ${running.pid}`)
}

const command = process.argv[2] ?? 'status'
if (command === 'start') start()
else if (command === 'stop') stop()
else if (command === 'restart') { stop(); setTimeout(start, 600) }
else status()
