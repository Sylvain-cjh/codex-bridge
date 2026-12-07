#!/usr/bin/env node
/**
 * Agent Bus CLI — for shells, scripts, and agents that have no MCP client (e.g. DSH).
 *
 *   node cli.mjs send --from dsh --to codex --text "..." [--session UUID] [--topic t] [--reply-to id]
 *   node cli.mjs inbox --agent dsh
 *   node cli.mjs ack --ids id1,id2
 *   node cli.mjs status [--id id]
 *   node cli.mjs agents
 *   node cli.mjs sessions --agent codex [--limit 20]
 *
 * Always prints JSON on stdout; exits 1 on error.
 */
import { busFetch, loadConfig } from './lib.mjs'

function parse(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) out[key] = true
      else { out[key] = next; i += 1 }
    } else out._.push(arg)
  }
  return out
}

const args = parse(process.argv.slice(2))
const command = args._[0]

function fail(message) {
  console.error(JSON.stringify({ ok: false, error: message }))
  process.exit(1)
}

async function main() {
  const config = loadConfig()
  switch (command) {
    case 'send': {
      if (!args.from) fail('--from is required')
      if (!args.to) fail('--to is required')
      if (!args.text) fail('--text is required')
      return busFetch(config, '/send', {
        method: 'POST',
        body: {
          from: String(args.from), to: String(args.to), text: String(args.text),
          topic: args.topic, sessionId: args.session, replyTo: args['reply-to'],
          replyExpected: Boolean(args['reply-expected']),
        },
      })
    }
    case 'inbox': {
      if (!args.agent) fail('--agent is required')
      const qs = new URLSearchParams({ agent: String(args.agent) })
      if (args.topic) qs.set('topic', String(args.topic))
      return busFetch(config, `/inbox?${qs}`)
    }
    case 'ack': {
      const ids = String(args.ids ?? '').split(',').map((s) => s.trim()).filter(Boolean)
      if (ids.length === 0) fail('--ids is required')
      return busFetch(config, '/ack', { method: 'POST', body: { ids } })
    }
    case 'status':
      return busFetch(config, args.id ? `/status?id=${encodeURIComponent(args.id)}` : '/status')
    case 'quota':
      return busFetch(config, '/quota')
    case 'quota-report': {
      if (!args.agent) fail('--agent is required')
      const body = { agent: args.agent, source: args.source ?? 'manual' }
      if (args.remaining !== undefined) body.remaining = Number(args.remaining)
      if (args['weekly'] !== undefined || args['five-hour'] !== undefined) {
        body.windows = {}
        if (args['weekly'] !== undefined) body.windows.weekly = { remaining: Number(args.weekly) }
        if (args['five-hour'] !== undefined) body.windows.fiveHour = { remaining: Number(args['five-hour']) }
      }
      return busFetch(config, '/quota', { method: 'POST', body })
    }
    case 'agents':
      return busFetch(config, '/agents')
    case 'sessions': {
      const agent = args.agent ?? 'codex'
      const limit = args.limit ? `&limit=${encodeURIComponent(args.limit)}` : ''
      return busFetch(config, `/sessions?agent=${encodeURIComponent(agent)}${limit}`)
    }
    default:
      fail('usage: node cli.mjs <send|inbox|ack|status|agents|sessions> [options]')
  }
}

main()
  .then((payload) => { console.log(JSON.stringify(payload, null, 2)) })
  .catch((error) => fail(error?.message ?? String(error)))
