import { open } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { getConfigRoot } from '../src/server/configRoot'
import { loadReconciliationConfig } from '../src/server/reconciliation/config'
import { ReconciliationSources } from '../src/server/reconciliation'
import { runTswStatusSync } from '../src/coordinator/tswStatusSync'
import { tswKey, tswProjectId } from '../src/server/reconciliation/tswSnapshot'

async function main() {
  const { values } = parseArgs({ options: {
    'config-home': { type: 'string' }, 'audit-file': { type: 'string' },
    apply: { type: 'boolean', default: false }, tsw: { type: 'boolean' }, 'max-cards': { type: 'string' }, card: { type: 'string', multiple: true }, help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log([
      'Usage: npm run --silent worker-links:adapter -- --audit-file FILE [--config-home DIR] [--tsw] [--card TSW-n ...] [--apply --max-cards 1..5]',
      'Defaults to report-only. Jira writes require --apply with --tsw or a TSW --card. Use --card for a pilot and --tsw for the bounded periodic pass. Keep the audit file and adjacent TSW checkpoint across runs.',
    ].join('\n'))
    return
  }
  const maxCards = values['max-cards'] === undefined ? undefined : Number(values['max-cards'])
  const auditFile = values['audit-file']
  if (!auditFile || values.apply && (!Number.isInteger(maxCards) || maxCards! < 1 || maxCards! > 5)) {
    throw new Error('Audit path and explicit apply bounds required')
  }
  if (values.card?.some(key => !tswKey(key))) {
    console.error('--card requires a Jira TSW issue key.')
    process.exitCode = 1
    return
  }
  if (values.apply && !values.tsw && !values.card?.length) throw new Error('Jira apply requires --tsw or a TSW --card')
  const root = values['config-home'] ?? getConfigRoot()
  const { fleet, warnings, jiraWork } = loadReconciliationConfig(root)
  const sources = new ReconciliationSources({ fleet, warnings, jiraWork: jiraWork?.projectId === tswProjectId ? jiraWork : undefined }, fetch, undefined, root)
  if (values.apply && !sources.jiraWork) throw new Error('Jira apply requires configured TSW work credentials')
  const file = await open(auditFile, 'a', 0o600)
  try {
    await file.chmod(0o600)
    const audit = async (entry: unknown) => { await file.writeFile(`${JSON.stringify(entry)}\n`); await file.sync() }
    const { audits, stopped } = await runTswStatusSync(await sources.fleetSnapshot(), {
      jira: sources.jiraWork, apply: values.apply, maxCards, cards: values.card, audit, stateFile: `${auditFile}.tsw-state.json`,
    })
    console.log(JSON.stringify({ mode: values.apply ? 'apply' : 'report-only', stopped,
      tsw: audits.map(({ cardId, result, from, target, transitions }) => ({ cardId, result, from, target, transitions })) }, null, 2))
    if (stopped) process.exitCode = 1
  } finally { await file.close() }
}

main().catch(() => { console.error('Worker-link adapter failed; check arguments, audit path, source coverage and credential access.'); process.exitCode = 1 })
