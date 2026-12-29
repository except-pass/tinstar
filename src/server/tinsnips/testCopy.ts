import { ReconciliationSources } from '../reconciliation'
import { loadReconciliationConfig } from '../reconciliation/config'
import type { JiraWork } from '../reconciliation/jiraWork'
import { loadTinsnipsConfig, type LoadedTinsnipsConfig } from './config'
import { JiraCardSource, type CardListResult } from './source'

export const TEST_BANNER = 'TEST COPY - cards named TEST CARD only'

async function listTestCards(jira: JiraWork, keys: string[]): Promise<CardListResult> {
  const targets: CardListResult['targets'] = []
  const unread: string[] = []
  for (const key of keys) {
    try {
      const card = await jira.readCardByKey(key)
      if (card.status === 'Ready for Review') {
        targets.push({ id: card.id, key: card.key, title: card.name, ...(card.updated_at ? { lastEdited: card.updated_at } : {}) })
      }
    } catch { unread.push(key) }
  }
  return { targets, expected: targets.length + unread.length, complete: unread.length === 0,
    reason: unread.length ? `Could not read ${unread.join(', ')}` : null }
}

/** The cards of the test copy, read and moved with its own Jira access. Null without a test identity. */
export function openTestCopy(config: LoadedTinsnipsConfig, root: string, fetcher: typeof fetch = fetch) {
  const identity = config.testIdentity
  if (!identity) return null
  if (config.source !== 'jira') throw new Error('tinsnips.test_identity needs tinsnips.source "jira".')
  const { jiraWork, warnings } = loadReconciliationConfig(root)
  if (!jiraWork) throw new Error(['The test copy has no Jira access.', ...warnings].join(' '))
  // Only Jira: without the other sources nothing runs in the background.
  const sources = new ReconciliationSources({ fleet: [], jiraWork, warnings: [] }, fetcher, undefined, root)
  const jira = sources.jiraWork!
  const testCardKeys = async () => {
    const current = (await loadTinsnipsConfig(root)).testIdentity
    return current?.name === identity.name ? current.cards : []
  }
  return { identity, source: new JiraCardSource(jira, async () => listTestCards(jira, await testCardKeys()), sources.workflow, testCardKeys) }
}

/** Adds the banner to the page and to every open dialog, which covers the page behind it. */
export const testPage = (html: string) => html.replace('</head>', `<meta name="tinsnips-test-copy"><style>body::before,dialog[open]::before{content:"${TEST_BANNER}";`
  + 'display:block;padding:8px;background:#ffd180;color:#101216;font-weight:700;text-align:center}</style></head>')
