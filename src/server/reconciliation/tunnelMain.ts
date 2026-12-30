import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { getConfigRoot } from '../configRoot'
import { createTunnelFacade } from './tunnel'
import { privateCredential } from './credentials'

const { values } = parseArgs({ options: {
  port: { type: 'string', default: '5296' }, 'upstream-port': { type: 'string', default: '5281' },
  'caller-id': { type: 'string' }, 'caller-token-file': { type: 'string' },
  'read-only': { type: 'boolean', default: false }, 'allow-view': { type: 'boolean', default: false }, help: { type: 'boolean' },
} })
async function main() {
  if (values.help) {
    console.log('Usage: tinstar-mcp-tunnel --caller-id NAME --caller-token-file FILE [--read-only | --allow-view] [--port 5296] [--upstream-port 5281]\nBinds 127.0.0.1 only. TINSTAR_CONFIG_HOME selects the backend install token. Caller file must be owner-only and contain one line: Bearer <separate-token-of-at-least-32-characters> (optional trailing newline). The private org tunnel is the caller boundary; tunnel-client injects this file via --mcp.extra-headers Authorization: file:PATH. ChatGPT needs no extra credential. The default allows reads and workflow changes. Use --read-only for reads alone or --allow-view to also allow presentation changes.')
    return
  }
  if (values['read-only'] && values['allow-view']) {
    console.error('--read-only cannot be combined with --allow-view because view tools change presentation.')
    process.exitCode = 1
    return
  }
  const port = Number(values.port)
  if (!values['caller-id'] || !values['caller-token-file'] || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Explicit caller config and valid port required')
  const facade = createTunnelFacade({ readOnly: values['read-only'], upstreamPort: Number(values['upstream-port']),
    installToken: privateCredential(join(getConfigRoot(), 'mcp-token')),
    caller: { id: values['caller-id'], token: privateCredential(values['caller-token-file'], true), allowView: values['allow-view']! },
  })
  await facade.listen(port)
  const mode = values['read-only'] ? 'restricted --read-only' : values['allow-view'] ? 'read + view' : 'read only'
  console.log(`Tin Star MCP facade listening on 127.0.0.1:${port} (${mode})`)
}
main().catch(() => { console.error('Tin Star MCP facade failed; check private credential files, caller policy and loopback ports'); process.exitCode = 1 })
