import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { feedbackCategories } from '../src/shared/snipFeedback'
import { getConfigRoot } from '../src/server/configRoot'
import { qualityRows } from '../src/server/tinsnips/quality'
import { proposal } from '../src/server/tinsnips/qualityReport'
import { tinsnipsStorePath } from '../src/server/tinsnips/store'

const [dir, period = '30', threshold = '3'] = process.argv.slice(2)
const days = Number(period), minimum = Number(threshold)
if (!dir || ![days, minimum].every(n => Number.isSafeInteger(n) && n > 0)) {
  throw new Error('Usage: tsx scripts/snip-quality.ts NEW_DIRECTORY [DAYS] [MINIMUM_COUNT]')
}
const db = new DatabaseSync(tinsnipsStorePath(), { readOnly: true })
const report = (() => {
  try { return proposal(qualityRows(db, getConfigRoot()), days, minimum) } finally { db.close() }
})()
const lines = ['# Snip writing proposals', '', 'Human approval required before changing instructions.',
  '', `Last ${days} days ending ${report.asOf} · Minimum ${minimum} complaints`, '']
if (!report.proposals.length) lines.push('No complaints meet the threshold.')
for (const g of report.proposals) {
  const reason = feedbackCategories[g.reason as keyof typeof feedbackCategories]
  const type = { snip: 'With clip', summary: 'Written summary', group: 'Group' }[g.type]
  lines.push(`## ${reason} (${g.count})`, '', `${type} · Instructions ${g.template} · Model ${g.model}`, '', g.edit, '')
  for (const example of g.examples) lines.push('    ' + example.replaceAll('\n', '\n    '), '')
}
await mkdir(dir, { mode: 0o700 })
await writeFile(join(dir, 'proposal.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
await writeFile(join(dir, 'proposal.md'), lines.join('\n'), { mode: 0o600 })
