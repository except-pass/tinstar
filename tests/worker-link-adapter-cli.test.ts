import { afterEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { tswProjectId } from '../src/server/reconciliation/tswIdentity'

const exec = promisify(execFile), dirs: string[] = []
// Assert application diagnostics independently of Node's experimental SQLite warning.
const cli = (args: string[], jiraCensus = '') => exec(process.execPath, ['--disable-warning=ExperimentalWarning', '--import',
  `data:text/javascript,${encodeURIComponent(`
    globalThis.fetch = async (url, init) => {
      if (url === ${JSON.stringify(jiraCensus)} && init?.method === 'POST' &&
          JSON.parse(init.body).jql.includes('status = "To Do"')) {
        return Response.json({ issues: [], isLast: true })
      }
      process.stderr.write('Unexpected outbound request')
      throw new Error('Offline fixture')
    }
  `)}`,
  '--import', 'tsx', resolve('scripts/worker-link-adapter.ts'), ...args], { timeout: 20_000 })
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

const fixtureJira = {
  mode: 'work', url: 'https://fixture.atlassian.net', cloudId: '11111111-1111-4111-a111-111111111111',
  projectId: tswProjectId, token: 'fixture-token', issueTypes: { Task: '10001' }, blocksLinkTypeId: '10002',
  fields: { owner: 'customfield_10101', decisions: 'customfield_10102', blockerType: 'customfield_10103',
    blockerTarget: 'customfield_10104', blockerCondition: 'customfield_10105' },
}

describe('coordinator adapter CLI', () => {
  it('runs report-only without reaching the retired board even with leftover config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tinstar-adapter-cli-')); dirs.push(dir)
    await writeFile(join(dir, 'config.json'), JSON.stringify({ reconciliation: {
      fleet: [], notion: { token: 'retired-fixture-token', dataSourceId: 'a'.repeat(32) },
    } }))
    const audit = join(dir, 'audit.jsonl')
    const result = await cli(['--config-home', dir, '--audit-file', audit])
    expect(JSON.parse(result.stdout)).toMatchObject({ mode: 'report-only', stopped: false, tsw: [] })
    expect(result.stderr).toBe('')
    expect(await readFile(audit, 'utf8')).toBe('')
  })
  it('refuses apply without explicit batch bounds before reading source or token paths', async () => {
    await expect(cli(['--apply', '--audit-file', '/nonexistent/audit', '--tsw'])).rejects.toMatchObject({
      code: 1, stderr: 'Worker-link adapter failed; check arguments, audit path, source coverage and credential access.\n',
    })
  })
  it('requires an explicit apply scope and accepts Jira-only pilot and periodic invocations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tinstar-adapter-cli-')); dirs.push(dir)
    await writeFile(join(dir, 'config.json'), JSON.stringify({ reconciliation: { fleet: [], jira: fixtureJira } }))
    const audit = join(dir, 'audit.jsonl')
    const args = ['--config-home', dir, '--audit-file', audit, '--apply', '--max-cards', '1']
    await expect(cli(args)).rejects.toMatchObject({ code: 1 })
    await expect(readFile(audit, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

    const jiraCensus = `https://api.atlassian.com/ex/jira/${fixtureJira.cloudId}/rest/api/3/search/jql`
    for (const scope of [['--card', 'TSW-1'], ['--tsw']]) {
      const { stdout, stderr } = await cli([...args, ...scope], jiraCensus)
      expect(JSON.parse(stdout)).toMatchObject({ mode: 'apply', stopped: false, tsw: [] })
      expect(stderr).toBe('')
    }
    expect(await readFile(audit, 'utf8')).toBe('')
  })
  it('rejects retired board IDs before opening the audit file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tinstar-adapter-cli-')); dirs.push(dir)
    const audit = join(dir, 'audit.jsonl')
    await expect(cli([
      '--config-home', dir, '--audit-file', audit, '--apply', '--max-cards', '1',
      '--card', '40f50ce6d42281b08375d793820e2e40', '--card', 'TSW-1',
    ])).rejects.toMatchObject({
      code: 1, stderr: '--card requires a Jira TSW issue key.\n',
    })
    await expect(readFile(audit, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('exposes usage through the executable interface', async () => {
    const { stdout } = await cli(['--help'])
    expect(stdout).toContain('--apply with --tsw or a TSW --card')
  })
})
