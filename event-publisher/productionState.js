import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { retryJournalBusy } from './journal.js'
import { tagRepository } from './releaseTags.js'
import { recordStatePoll } from './state.js'

export const productionInterval = 60
const freshnessMs = 5 * 60_000
const digest = /^sha256:[a-f0-9]{64}$/
const taskDefinition = /^arn:[a-z0-9-]+:ecs:[a-z0-9-]+:\d{12}:task-definition\/[a-zA-Z0-9_-]+:\d+$/

export const productionSource = {
  source_id: 'deployment:cmsandbox:prod:readback', provider: 'deployment', type: 'deployment', mode: 'live', home_path: null,
  coverage: 'operator-configured components with fresh runtime identity', command: 'cmsandbox live production snapshot readback',
}

export function productionConfig(raw) {
  if (raw === undefined) return null
  const { snapshotFile, components } = raw ?? {}
  if (typeof snapshotFile !== 'string' || !isAbsolute(snapshotFile) || !Array.isArray(components) || !components.length ||
      components.some(name => typeof name !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(name))) {
    throw new Error('productionDeployment needs an absolute snapshotFile and exact component names')
  }
  return { snapshotFile, components: [...new Set(components)] }
}

function componentState(component) {
  if (component?.status !== 'observed' || typeof component.artifact_digest !== 'string' || !digest.test(component.artifact_digest) ||
      !Array.isArray(component.drift) || component.drift.length ||
      !Array.isArray(component.drift_gaps) || component.drift_gaps.length) return null
  const revision = component.task_definition === null ? component.artifact_digest : component.task_definition
  if (component.task_definition !== null && (typeof revision !== 'string' || !taskDefinition.test(revision))) return null
  return { revision, artifactDigest: component.artifact_digest }
}

export function productionObserver({ snapshotFile, components }, { readSnapshot = readFile, now = () => new Date() } = {}) {
  return async (journal, signal) => {
    const startedAt = now().toISOString()
    let snapshot
    try {
      const result = JSON.parse(await readSnapshot(snapshotFile, { encoding: 'utf8', signal }))
      if (result.schema === 'cmsandbox.release.prod-snapshot' && result.schema_version === 1 && result.mode === 'live') snapshot = result
    } catch { /* source health records the unavailable read */ }
    if (signal?.aborted) return
    const observedAt = now().toISOString()
    const revision = typeof snapshot?.captured_at === 'string' ? Date.parse(snapshot.captured_at) : NaN
    const captured = Number.isFinite(revision) && revision <= Date.parse(observedAt)
    return retryJournalBusy(() => recordStatePoll(journal, productionSource, { startedAt, observedAt, maxAgeMs: freshnessMs,
      reason: captured ? null : 'live production snapshot unavailable',
      samples: components.map(component => {
        const state = captured ? componentState(snapshot.components?.[component]) : null
        return { id: `deployment:cmsandbox:prod:${component}`,
          topic: `tinstar.state.deployment.cmsandbox.prod.${component}`,
          state, measuredAt: captured ? snapshot.captured_at : undefined, revision: captured ? revision : undefined,
          evidence: { source_reference: { repository: tagRepository, environment: 'prod', component,
            captured_at: captured ? snapshot.captured_at : undefined,
            ...(state ? { task_definition: state.revision === state.artifactDigest ? null : state.revision } : {}) },
            confidence_basis: 'component identity in the native live production snapshot' },
        }
      }),
    }), { signal, tracker: journal?.busyTracker })
  }
}
