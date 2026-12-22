#!/usr/bin/env node
import { join } from 'node:path'

const commands = new Set([
  'doctor', 'status', 'reach', 'ask-puller', 'voice', 'events', 'subscriptions',
  'install-service', 'uninstall-service', 'start', 'stop', 'restart', 'logs', 'help',
])

async function main() {
  const command = process.argv[2]
  if (command && !command.startsWith('-')) {
    if (!commands.has(command)) {
      console.error(`Unknown command: ${command}`)
      process.exitCode = 1
      return
    }
    if (command === 'help') {
      console.log('Usage: tinstar [--port PORT] [--host ADDRESS] [--no-open] [--no-setup] [--no-reach]')
      console.log('Commands: doctor, status, reach, ask-puller, install-service, uninstall-service, start, stop, restart, logs')
      console.log('Ask: tinstar ask-puller install|uninstall|enable|disable|status|restart')
      console.log('Voice: tinstar voice install|status')
      console.log('Eventer: tinstar events <discover|sources|history|inspect> ... | tinstar subscriptions <create|list|inspect|pause|resume|cancel|redeliver> ...')
      console.log('Ask journal: tinstar ask-puller journal retire|resume --origin URL --reason TEXT')
      return
    }
    if (command === 'events' || command === 'subscriptions') return (await import('../dist/server/cliMain.js'))
    if (command === 'doctor') return (await import('./doctor.js')).doctor()
    if (command === 'status') return (await import('./tinstar/status.js')).run(process.argv)
    if (command === 'reach') return (await import('./tinstar/commands/reach.js')).run(process.argv.slice(3))
    if (command === 'voice') return (await import('./tinstar/voice.js')).run()
    if (command === 'ask-puller') return (await import('./tinstar/ask-puller.js')).run()
    return (await import('./tinstar/commands/service.js')).run(process.argv)
  }

  const args = process.argv.slice(2)
  const portIdx = args.indexOf('--port')
  const port = portIdx === -1 ? 5273 : Number(args[portIdx + 1])
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid --port')
  const hosts = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--host' && args[i + 1]) {
      hosts.push(...args[i + 1].split(',').map(s => s.trim()).filter(Boolean))
      i++
    }
  }
  if (!hosts.length && process.env.TINSTAR_HOST) hosts.push(...process.env.TINSTAR_HOST.split(',').map(s => s.trim()).filter(Boolean))
  // --no-setup is still accepted so installed service units keep starting.
  const { startServer } = await import('../dist/server/standalone.js')
  startServer({
    port, host: hosts, clientDir: join(import.meta.dirname, '..', 'dist', 'client'),
    open: !args.includes('--no-open'), force: args.includes('--force'),
  })
}

main().catch(error => { console.error(error); process.exitCode = 1 })
