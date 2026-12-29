import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { eventerEnvironmentSchema } from '../../shared/eventer'
import { loadOwnerRouting, mateToken } from '../../../event-publisher/ownerRouting.js'
import { natsName } from '../../../event-publisher/jetstream.js'
import { getConfigRoot } from '../configRoot'

const absolutePath = z.string().refine(isAbsolute, 'expected an absolute path')
const credentialFreeHttpUrl = z.string().trim().min(1).max(2048).refine(value => {
  if (value.charCodeAt(0) < 32 || value.startsWith('//') || value.includes('\\') || /[\t\r\n]/.test(value)) return false
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname))) &&
      !url.username && !url.password
  } catch {
    return false
  }
}, 'expected a credential-free HTTPS URL (or loopback HTTP URL)')
const natsServerUrl = z.string().refine(value => {
  const url = URL.parse(value)
  return !!url && ['nats:', 'tls:'].includes(url.protocol) && !!url.hostname &&
    !url.username && !url.password && !url.search && !url.hash && (!url.pathname || url.pathname === '/')
}, 'expected a credential-free NATS server URL')
const fleetSource = z.object({
  home: absolutePath,
  label: z.string().optional(),
  machine: z.string().min(1).optional(),
  parentHome: absolutePath.optional(),
  snapshotFile: absolutePath.optional(),
})
export type FleetSource = z.infer<typeof fleetSource>
const fleetSchema = z.array(fleetSource).max(32)
const notionSchema = z.object({
  dataSourceId: z.string().regex(/^[a-fA-F0-9-]{32,36}$/),
  token: z.string().min(1),
})
const jiraSchema = z.object({
  // These restrictions protect real Jira projects during the authorized pilot.
  url: z.literal('https://fortresspower-jira.atlassian.net'),
  projectId: z.literal('10638'),
  email: z.string().min(1), token: z.string().min(1),
})
export type JiraConfig = z.infer<typeof jiraSchema>
const jiraId = z.string().regex(/^[1-9]\d*$/)
const jiraFieldId = z.string().regex(/^customfield_[1-9]\d*$/)
const jiraWorkSchema = z.object({
  mode: z.literal('work'),
  url: z.string().regex(/^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.atlassian\.net$/),
  cloudId: z.string().uuid(),
  projectId: jiraId,
  issueTypes: z.object({ Task: jiraId, Epic: jiraId.optional() })
    .refine(({ Task, Epic }) => Task !== Epic, 'Jira issue type IDs must be distinct'),
  fields: z.object({ owner: jiraFieldId, decisions: jiraFieldId, blockerType: jiraFieldId, blockerTarget: jiraFieldId, blockerCondition: jiraFieldId, nextCheckInAt: jiraFieldId.optional() })
    .refine(fields => {
      const ids = Object.values(fields).filter((id): id is string => id !== undefined)
      return new Set(ids).size === ids.length
    }, 'Jira field IDs must be distinct'),
  blocksLinkTypeId: jiraId,
  token: z.string().min(1),
})
export type JiraWorkConfig = z.infer<typeof jiraWorkSchema>
const workWaitSchema = z.object({
  server: natsServerUrl,
  routes: z.array(z.object({ mate: z.string().regex(mateToken), home: absolutePath })).min(1)
    .refine(routes => new Set(routes.map(route => route.home)).size === routes.length &&
      new Set(routes.map(route => route.mate)).size === routes.length, 'configure each mate and home once'),
  respentNudgeHours: z.number().finite().min(0).optional(),
})
export type WorkWaitConfig = z.infer<typeof workWaitSchema> & { ownerRouting?: ReturnType<typeof loadOwnerRouting> }
const tendTransitionSchema = z.object({
  id: jiraId.optional(),
  name: z.string().trim().min(1).optional(),
})
const hasTransition = (value: { id?: string; name?: string }) => value.id !== undefined || value.name !== undefined
const transitionMessage = 'Specify a transition name or ID'
const tswTendSchema = z.object({
  enabled: z.boolean().default(true),
  dryRun: z.boolean().default(true),
  assembleReviewPacket: z.boolean().optional(),
  server: natsServerUrl.optional(),
  stream: z.string().regex(natsName).default('TINSTAR_FACTS'),
  durable: z.string().regex(natsName).default('tsw-tend'),
  filterSubject: z.string().trim().min(1).default('tinstar.fact.jira.ticket.>'),
  projectKeys: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)).min(1),
  debounceMs: z.number().int().min(0).max(300_000).default(20_000),
  missingUnblockLabel: z.string().trim().min(1).regex(/^\S+$/, 'Jira labels cannot contain whitespace').default('missing-unblock-condition'),
  fields: z.object({
    flagged: jiraFieldId.optional(),
  }).default({}),
  transitions: z.object({
    epicClose: tendTransitionSchema.extend({ to: z.string().trim().min(1).optional() }).refine(hasTransition, transitionMessage).default({ name: 'Close' }),
    resolveWait: tendTransitionSchema.refine(hasTransition, transitionMessage).default({ name: 'Resolve Wait' }),
  }).default({}),
  teammates: z.array(z.string().trim().min(1)).default([]),
  ownerReviewers: z.array(z.string().trim().min(1)).default([]),
  reviewListHourUtc: z.number().int().min(0).max(23).default(13),
  neverQueue: z.array(z.string().trim().min(1)).default([]),
  holdOwners: z.array(z.string().trim().min(1)).default([]),
  holdPhrases: z.array(z.string().trim().min(1)).default([]),
})
export type TswTendConfig = Omit<z.infer<typeof tswTendSchema>, 'server'> & { server: string }
export type TswTendPolicyConfig = z.infer<typeof tswTendSchema>
const eventerTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    target_id: z.string().trim().min(1).max(256),
    kind: z.literal('mate'),
    mate: z.string().regex(mateToken),
    home: absolutePath,
    local: z.boolean().optional(),
    display_name: z.string().trim().min(1).max(256).optional(),
  }).strict(),
  z.object({
    target_id: z.string().trim().min(1).max(256),
    kind: z.literal('bot'),
    bot_id: z.string().trim().min(1).max(256),
    route: z.string().trim().min(1).max(256),
    display_name: z.string().trim().min(1).max(256).optional(),
    home: absolutePath.optional(),
    local: z.boolean().optional(),
    webhookUrl: credentialFreeHttpUrl.optional(),
    webhookTokenFile: absolutePath.optional(),
  }).strict(),
  z.object({
    target_id: z.string().trim().min(1).max(256),
    kind: z.literal('endpoint'),
    endpoint_id: z.string().trim().min(1).max(256),
    url: credentialFreeHttpUrl,
    tokenFile: absolutePath.optional(),
    display_name: z.string().trim().min(1).max(256).optional(),
  }).strict(),
])

const observerSource = z.object({
  name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/),
  // A scheduled request may never carry a URL token or follow a caller-supplied destination.
  url: credentialFreeHttpUrl.refine(value => !/[?#]/.test(value)).transform(value => new URL(value).href),
  fields: z.array(z.string()).min(1),
  environments: z.array(eventerEnvironmentSchema).min(1),
  minIntervalMs: z.number().int().min(1000).max(86_400_000),
}).strict()

const eventerSchema = z.object({
  cardNotices: z.object({
    recipients: z.record(z.array(z.string().min(1)).min(1)),
    alwaysAtOnce: z.array(z.string().min(1)),
    signingAccountId: z.string().min(1),
    atOncePhrases: z.array(z.string().min(1)).optional(),
    until: z.string().datetime({ offset: true }),
  }).optional(),
  publish: z.object({
    enabled: z.boolean().default(false),
    environments: z.array(eventerEnvironmentSchema).default([]),
    sources: z.array(observerSource).default([]).refine(sources =>
      new Set(sources.map(s => s.name)).size === sources.length &&
      new Set(sources.map(s => s.url)).size === sources.length, 'Use one name per address to share reads and enforce cadence'),
  }).strict().optional(),
  dbPath: absolutePath.optional(),
  journalPath: absolutePath.optional(),
  relayName: z.string().trim().min(1).max(256).optional(),
  requireWaitRegistration: z.boolean().default(false),
  retention: z.object({
    maxEvents: z.number().int().min(1).max(100_000).default(1000),
    maxDeltas: z.number().int().min(1).max(500_000).default(5000),
    maxAgeMs: z.number().int().min(1000).nullable().default(7 * 24 * 3600_000),
    processedRetentionMs: z.number().int().min(1000).nullable().default(35 * 24 * 3600_000),
    closedWatchRetentionMs: z.number().int().min(1000).nullable().default(35 * 24 * 3600_000),
  }).default({}),
  broker: z.object({
    server: natsServerUrl,
    factsStream: z.string().regex(natsName).default('TINSTAR_FACTS'),
    factsDurable: z.string().regex(natsName).default('eventer-facts'),
    statesStream: z.string().regex(natsName).default('TINSTAR_STATES'),
    statesDurable: z.string().regex(natsName).default('eventer-states'),
    workflowsStream: z.string().regex(natsName).default('TINSTAR_WORKFLOW_STATES'),
    workflowsDurable: z.string().regex(natsName).default('eventer-workflows'),
    inboxStream: z.string().regex(natsName).default('TINSTAR_INBOX'),
    catchupGraceMs: z.number().int().min(1000).max(3600_000).default(60_000),
  }).optional(),
  targets: z.array(eventerTargetSchema).default([]),
  delivery: z.object({
    maxAttempts: z.number().int().min(1).max(20).default(5),
    initialBackoffMs: z.number().int().min(100).max(60_000).default(1000),
    maxBackoffMs: z.number().int().min(1000).max(3600_000).default(60_000),
    timeoutMs: z.number().int().min(500).max(60_000).default(15_000),
  }).default({}),
}).strict()
export type EventerConfig = z.infer<typeof eventerSchema>

export interface ReconciliationConfig { fleet: FleetSource[]; notion?: z.infer<typeof notionSchema>; jira?: JiraConfig; jiraWork?: JiraWorkConfig; workWaits?: WorkWaitConfig; tswTend?: TswTendConfig; tswTendPolicy?: TswTendPolicyConfig; eventer?: EventerConfig; warnings: string[] }

export function loadReconciliationConfig(root = getConfigRoot()): ReconciliationConfig {
  try {
    const raw = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'))
    const warnings: string[] = []
    const legacyHomes = Array.isArray(raw.firstmate?.homes)
      ? raw.firstmate.homes.filter((home: unknown): home is string => typeof home === 'string' && isAbsolute(home)).map((home: string) => ({ home })) : []
    const parsedFleet = fleetSchema.safeParse(raw.reconciliation?.fleet ?? legacyHomes)
    let fleet = parsedFleet.success ? parsedFleet.data : []
    if (!parsedFleet.success) warnings.push('Invalid reconciliation fleet configuration; check absolute paths and the 32-home collection bound')
    if (new Set(fleet.map(source => source.home)).size !== fleet.length) {
      warnings.push('Configure each First Mate home once')
      fleet = []
    }
    // Independent credentials/config errors must not hide readable fleet data.
    const parsedNotion = notionSchema.optional().safeParse(raw.reconciliation?.notion)
    if (!parsedNotion.success) warnings.push('Invalid reconciliation Notion settings; configure dataSourceId and token')
    const jira = raw.reconciliation?.jira
    const workMode = jira?.mode === 'work'
    const credentials = jira ? { ...jira, email: process.env.TINSTAR_JIRA_EMAIL ?? jira.email, token: process.env.TINSTAR_JIRA_TOKEN ?? jira.token } : undefined
    const parsedJira = jiraSchema.optional().safeParse(workMode ? undefined : credentials)
    const parsedWork = jiraWorkSchema.optional().safeParse(workMode ? credentials : undefined)
    const parsedWaits = workWaitSchema.optional().safeParse(raw.reconciliation?.workWaits)
    const parsedTend = tswTendSchema.optional().safeParse(raw.reconciliation?.tswTend)
    let eventerInput = raw.reconciliation?.eventer
    let parsedEventer = eventerSchema.optional().safeParse(eventerInput)
    if (!parsedEventer.success && parsedEventer.error.issues.some(i => i.path[0] === 'cardNotices')) {
      warnings.push('Invalid card notice settings. Inbox delivery remains immediate.')
      eventerInput = { ...eventerInput, cardNotices: undefined }
      parsedEventer = eventerSchema.safeParse(eventerInput)
    }
    // A bad observer policy must fail closed without disabling existing watches.
    if (!parsedEventer.success && parsedEventer.error.issues.some(i => i.path[0] === 'publish')) {
      warnings.push('Publishing disabled because the Eventer publish settings are invalid')
      parsedEventer = eventerSchema.safeParse({ ...eventerInput, publish: undefined })
    }
    if (!parsedJira.success) warnings.push('Invalid Jira pilot settings; configure the authorized TSSPIKE site/project and credentials')
    if (!parsedWork.success) warnings.push('Invalid Jira work settings; check cloud/project, native field and issue type IDs, and the service token')
    if (!parsedWaits.success) warnings.push('Invalid work wait settings; check the broker and exact mate routes')
    if (!parsedTend.success) warnings.push('Invalid Jira tend settings; check projectKeys, field IDs, transition settings, and broker URL')
    if (!parsedEventer.success) warnings.push('Invalid Eventer settings; check paths, target configurations, and broker settings')
    let workWaits: WorkWaitConfig | undefined
    if (parsedWaits.success && parsedWaits.data) {
      try {
        const ownerRouting = loadOwnerRouting()
        const routes = parsedWaits.data.routes
        if (ownerRouting && Object.values(ownerRouting.owners).some(mate => mate !== null && !routes.some(route => route.mate === mate))) {
          warnings.push('Every Jira Owner destination requires an exact work wait inbox route')
        } else {
          workWaits = { ...parsedWaits.data, respentNudgeHours: parsedWaits.data.respentNudgeHours ?? 2, ownerRouting }
        }
      } catch {
        warnings.push('Invalid private Jira Owner routing file')
      }
    }
    let tswTend: TswTendConfig | undefined
    const tswTendPolicy: TswTendPolicyConfig | undefined = parsedTend.success ? parsedTend.data : undefined
    if (parsedTend.success && parsedTend.data?.enabled) {
      const server = parsedTend.data.server ?? workWaits?.server
      if (!server) warnings.push('Invalid Jira tend settings; configure server or workWaits.server')
      else tswTend = { ...parsedTend.data, server }
    }
    return { fleet, notion: parsedNotion.success ? parsedNotion.data : undefined, jira: parsedJira.success ? parsedJira.data : undefined,
      jiraWork: parsedWork.success ? parsedWork.data : undefined, workWaits, tswTend, tswTendPolicy,
      eventer: parsedEventer.success ? parsedEventer.data : undefined, warnings }
  } catch (error) {
    return { fleet: [], warnings: [(error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'Tin Star config.json is absent; sources are not configured' : 'Tin Star config.json could not be read'] }
  }
}
