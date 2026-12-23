import { statSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { getConfigRoot } from '../configRoot'
import { resolveEventerCaller, type EventerCallerIdentity } from '../reconciliation/callerGrants'
import { privateCredential } from '../reconciliation/credentials'
import { loadReconciliationConfig } from '../reconciliation/config'
import { EventerService } from './service'

export interface EventerCliOptions {
  root?: string
  service?: EventerService
  stdout?: (line: string) => void
  stderr?: (line: string) => void
}

function assertLocalConfigOwnership(root: string): void {
  const uid = process.getuid?.()
  if (uid === undefined) return
  for (const path of [root, join(root, 'config.json')]) {
    try {
      const info = statSync(path)
      if (info.uid !== uid) {
        throw new Error(`Refusing local CLI access: ${path} is not owned by the current OS user`)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
  }
}

export async function runEventerCli(
  argv: readonly string[],
  options: EventerCliOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? (line => { process.stdout.write(line + '\n') })
  const stderr = options.stderr ?? (line => { process.stderr.write(line + '\n') })

  const [tool] = argv
  if (tool !== 'events' && tool !== 'publish' && tool !== 'subscriptions') {
    stderr('Usage: tinstar <events|publish|subscriptions> <subcommand> [options]')
    return 2
  }
  const parsed = parseArgs({
    args: [...argv.slice(1)],
    allowPositionals: true,
    options: {
      'config-root': { type: 'string' },
      input: { type: 'string' },
      family: { type: 'string' },
      'event-type': { type: 'string' },
      kind: { type: 'string' },
      after: { type: 'string' },
      limit: { type: 'string' },
      'event-id': { type: 'string' },
      'operation-id': { type: 'string' },
      label: { type: 'string' },
      condition: { type: 'string' },
      lifetime: { type: 'string' },
      'watch-action': { type: 'string' },
      'target-id': { type: 'string' },
      message: { type: 'string' },
      'listener-id': { type: 'string' },
      'delivery-id': { type: 'string' },
      reason: { type: 'string' },
      status: { type: 'string' },
      'caller-token-file': { type: 'string' },
      'caller-id': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })

  if (parsed.values.help || !parsed.positionals[0]) {
    if (tool === 'publish') {
      stdout('Usage: tinstar publish <register|fact|state|create|list|pause|resume|cancel> [observer-id] --caller-id NAME --caller-token-file FILE [--operation-id ID] [--input JSON] [--config-root DIR]')
      return 0
    }
    stdout(tool === 'events'
      ? 'Usage: tinstar events <discover|sources|history|inspect|wait_report> [event-id] [--family F] [--event-type T] [--after C] [--limit N] [--input JSON] [--config-root DIR]\nOutput is always JSON.'
      : 'Usage: tinstar subscriptions <create|list|inspect|pause|resume|cancel|redeliver> [id] [--operation-id ID] [--label L] [--condition JSON] [--lifetime JSON] [--watch-action JSON] [--input JSON] [--config-root DIR]\nOutput is always JSON.')
    return 0
  }

  const action = parsed.positionals[0]
  const idArg = parsed.positionals[1]
  const root = parsed.values['config-root'] ?? options.root ?? getConfigRoot()
  let ownedService = false
  let service = options.service
  try {
    if (!service) {
      assertLocalConfigOwnership(root)
      const config = loadReconciliationConfig(root)
      if (!config.eventer) {
        stdout(JSON.stringify({
          ok: false,
          code: 'not_configured',
          message: 'Eventer service is not configured in config.json (reconciliation.eventer).',
        }, null, 2))
        return 1
      }
      service = new EventerService(config.eventer, {
        configRoot: root,
        readOnly: tool === 'events' && action === 'wait_report',
      })
      ownedService = true
    }

    const baseInput: Record<string, unknown> = parsed.values.input
      ? JSON.parse(parsed.values.input) as Record<string, unknown>
      : {}
    const payload: Record<string, unknown> = { ...baseInput, action }

    if (tool === 'events') {
      if (parsed.values.family) payload.family = parsed.values.family
      if (parsed.values['event-type']) payload.event_type = parsed.values['event-type']
      if (parsed.values.kind) payload.kind = parsed.values.kind
      if (parsed.values.after) payload.after = parsed.values.after
      if (parsed.values.limit) payload.limit = Number(parsed.values.limit)
      if (parsed.values['event-id'] ?? (action === 'inspect' ? idArg : undefined)) {
        payload.event_id = parsed.values['event-id'] ?? idArg
      }
      const res = service.eventsTool(payload)
      stdout(JSON.stringify(res, null, 2))
      return res.ok ? 0 : 1
    }

    if (parsed.values['operation-id']) payload.operation_id = parsed.values['operation-id']
    if (tool === 'publish') {
      const id = parsed.values['caller-id']
      const file = parsed.values['caller-token-file']
      if (!id || !file) throw new Error('Publishing requires a mate caller ID and caller token file.')
      const caller = await resolveEventerCaller({ headers: {
        authorization: 'Bearer ' + privateCredential(join(root, 'mcp-token')),
        'x-tinstar-caller': id,
        'x-tinstar-caller-authorization': 'Bearer ' + privateCredential(file, true),
      } }, id, { root })
      if (idArg) payload.observer_id = idArg
      const res = service.publishTool(payload, caller)
      stdout(JSON.stringify(res, null, 2))
      return res.ok ? 0 : 1
    }
    if (parsed.values.label) payload.label = parsed.values.label
    if (parsed.values.family) payload.family = parsed.values.family
    if (parsed.values.condition) payload.condition = JSON.parse(parsed.values.condition)
    if (parsed.values.lifetime) payload.lifetime = JSON.parse(parsed.values.lifetime)
    if (parsed.values['watch-action']) payload.watch_action = JSON.parse(parsed.values['watch-action'])
    if (parsed.values['target-id'] || parsed.values.message) {
      const existingAction = (payload.watch_action && typeof payload.watch_action === 'object')
        ? payload.watch_action as Record<string, unknown>
        : {}
      payload.watch_action = {
        ...existingAction,
        ...(parsed.values['target-id'] ? { target_id: parsed.values['target-id'] } : {}),
        ...(parsed.values.message ? { message: parsed.values.message } : {}),
      }
    }
    if (parsed.values['listener-id'] ?? (['inspect', 'pause', 'resume', 'cancel'].includes(action) ? idArg : undefined)) {
      payload.listener_id = parsed.values['listener-id'] ?? idArg
    }
    if (parsed.values['delivery-id'] ?? (action === 'redeliver' ? idArg : undefined)) {
      payload.delivery_id = parsed.values['delivery-id'] ?? idArg
    }
    if (parsed.values.reason) payload.reason = parsed.values.reason
    if (parsed.values.status) payload.status = parsed.values.status
    if (parsed.values['caller-id']) payload.caller_id = parsed.values['caller-id']
    if (parsed.values.limit) payload.limit = Number(parsed.values.limit)

    const cliCaller: EventerCallerIdentity = {
      id: 'cli',
      kind: 'cli',
      verification: 'proven',
    }
    const res = await service.subscriptionsTool(payload, cliCaller)
    stdout(JSON.stringify(res, null, 2))
    return res.ok ? 0 : 1
  } catch (error) {
    stdout(JSON.stringify({
      ok: false,
      code: 'cli_error',
      message: error instanceof Error ? error.message : String(error),
    }, null, 2))
    return 1
  } finally {
    if (ownedService) service?.stop()
  }
}
