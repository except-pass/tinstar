import { GitHubReadError, repositoryPattern } from './github.js'
import { recordStatePoll, subjectToken } from './state.js'

const workflowPath = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/
const shaPattern = /^[a-f0-9]{40}$/
const pageSize = 10
export const workflowInterval = 60

export function workflowRunsConfig(raw = []) {
  if (!Array.isArray(raw) || raw.some(entry => typeof entry?.repository !== 'string' ||
      !repositoryPattern.test(entry.repository) || typeof entry.path !== 'string' || !workflowPath.test(entry.path))) {
    throw new GitHubReadError('github.workflows must list exact repository and workflow paths')
  }
  const workflows = raw.map(({ repository, path }) => ({ repository: repository.toLowerCase(), path }))
  return [...new Map(workflows.map(workflow => [workflowRunSource(workflow).source_id, workflow])).values()]
}

export function workflowRunSource({ repository, path }) {
  return {
    source_id: `github:workflow:${repository}:${path}`, provider: 'github', type: 'workflow',
    home_path: null, mode: 'live', command: 'GitHub REST list workflow runs',
    coverage: `latest ${pageSize} completed runs of a configured workflow`,
  }
}

function runSamples(body, { repository, path }) {
  if (!Array.isArray(body?.workflow_runs) || body.workflow_runs.length > pageSize) {
    throw new GitHubReadError('unreadable workflow run page')
  }
  const seen = new Set()
  return body.workflow_runs.map(run => {
    const { id, run_attempt: attempt, conclusion, head_sha: revision, updated_at: updatedAt } = run ?? {}
    if (!Number.isSafeInteger(id) || id < 1 || seen.has(id) || !Number.isSafeInteger(attempt) || attempt < 1 ||
        run.repository?.full_name?.toLowerCase() !== repository || run.path?.split('@')[0] !== path ||
        run.status !== 'completed' || typeof conclusion !== 'string' || !/^[a-z_]+$/.test(conclusion) ||
        typeof revision !== 'string' || !shaPattern.test(revision) || !Number.isFinite(Date.parse(updatedAt))) {
      throw new GitHubReadError('unverified workflow run response')
    }
    seen.add(id)
    return {
      id: `${repository}:${id}:${attempt}`, topic: `tinstar.state.github.workflow.${subjectToken(repository)}.${id}.${attempt}`,
      state: { status: 'completed', conclusion, revision, runId: id, attempt },
      evidence: {
        source_reference: { repository, workflow: path, run_id: id, attempt, revision, updated_at: updatedAt },
        confidence_basis: 'native completed workflow run and exact attempt',
      },
    }
  })
}

export function workflowRunObserver(workflow, reader, now = () => new Date()) {
  const source = workflowRunSource(workflow)
  const filename = workflow.path.split('/').at(-1)
  const requestPath = `repos/${workflow.repository}/actions/workflows/${filename}/runs?status=completed&per_page=${pageSize}`
  let cache
  return async (journal, signal) => {
    const startedAt = now().toISOString()
    let samples = [], reason
    try {
      cache = await reader.sample(requestPath, cache, body => runSamples(body, workflow), signal)
      samples = cache.value
      if (!samples.length) reason = 'no completed workflow runs in the current observation'
    } catch (error) {
      reason = error instanceof GitHubReadError ? error.message : 'workflow run read unavailable'
    }
    if (signal?.aborted) return false
    recordStatePoll(journal, source, { startedAt, observedAt: now().toISOString(),
      maxAgeMs: 3 * workflowInterval * 1000, samples, reason })
    return samples.length > 0
  }
}
