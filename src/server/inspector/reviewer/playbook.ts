import {
  INSPECTOR_PLAYBOOK_SCHEMA,
  playbookStoreSchema,
  type PlaybookEntry,
  type PlaybookStore,
} from './types'

export interface OwnerConfirmation {
  confirmedBy: string
  confirmedAt: string
  sourceLink: string
}

export class PlaybookAuthorityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PlaybookAuthorityError'
  }
}

export function createEmptyPlaybook(nowIso = new Date().toISOString()): PlaybookStore {
  return {
    schema: INSPECTOR_PLAYBOOK_SCHEMA,
    version: 1,
    updatedAt: nowIso,
    entries: [],
  }
}

/**
 * Built-in baseline rules derived from Tin Star review invariants. Uses generic
 * scope labels only so public repository code carries no private card data.
 */
export function seedDefaultPlaybook(nowIso = '2026-12-01T00:00:00Z'): PlaybookStore {
  return playbookStoreSchema.parse({
    schema: INSPECTOR_PLAYBOOK_SCHEMA,
    version: 1,
    updatedAt: nowIso,
    entries: [
      {
        id: 'rule-full-scope-no-silent-omission',
        version: 1,
        ruleType: 'rule',
        status: 'active',
        productScope: 'global',
        effectiveFrom: '2026-12-01T00:00:00Z',
        retiredAt: null,
        retirementReason: null,
        summary: 'Every criterion in the approved scope must be checked; an omitted subset blocks acceptance.',
        guidance: 'Compare every requested behavior or hardware/register scope against the delivered proof. Do not accept partial coverage unless the owner explicitly split scope.',
        sourceLinks: ['https://demo.example.com/playbook/full-scope'],
        precedence: 100,
        conflictsWith: [],
        ownerConfirmed: true,
        ownerConfirmationRef: 'owner:baseline-2026-12-01',
        grantFutureAuthority: true,
        keywords: ['scope', 'omitted', 'all', 'every', 'criterion'],
      },
      {
        id: 'rule-no-pass-on-timeout-or-missing-step',
        version: 1,
        ruleType: 'rule',
        status: 'active',
        productScope: 'global',
        effectiveFrom: '2026-12-01T00:00:00Z',
        retiredAt: null,
        retirementReason: null,
        summary: 'A timed-out, unverified, or skipped test step must not be counted as passing.',
        guidance: 'If any required check timed out or remained unverified in the submission, reject or hold for re-run rather than extrapolating from adjacent passes.',
        sourceLinks: ['https://demo.example.com/playbook/timeout-missing-step'],
        precedence: 100,
        conflictsWith: [],
        ownerConfirmed: true,
        ownerConfirmationRef: 'owner:baseline-2026-12-01',
        grantFutureAuthority: true,
        keywords: ['timeout', 'timed out', 'not verified', 'missing proof', 'rerun'],
      },
      {
        id: 'rule-one-time-waiver-never-propagates',
        version: 1,
        ruleType: 'rule',
        status: 'active',
        productScope: 'global',
        effectiveFrom: '2026-12-01T00:00:00Z',
        retiredAt: null,
        retirementReason: null,
        summary: 'A one-time owner waiver applies only to that card/cycle and never grants standing permission.',
        guidance: 'Preserve waived checks explicitly with source and scope; keep the card out of unattended batch acceptance unless a fresh owner confirmation applies.',
        sourceLinks: ['https://demo.example.com/playbook/one-time-waiver'],
        precedence: 95,
        conflictsWith: [],
        ownerConfirmed: true,
        ownerConfirmationRef: 'owner:baseline-2026-12-01',
        grantFutureAuthority: true,
        keywords: ['waiver', 'waived', 'exception', 'once'],
      },
      {
        id: 'rule-later-conflict-cancels-old-proof',
        version: 1,
        ruleType: 'rule',
        status: 'active',
        productScope: 'global',
        effectiveFrom: '2026-12-01T00:00:00Z',
        retiredAt: null,
        retirementReason: null,
        summary: 'A later conflicting comment, blocker, or production hold invalidates prior DEV/CI proof.',
        guidance: 'Always inspect comments newer than the latest proof artifact. If a production hold, blocker, or regression appears after DEV proof, cancel any positive accept recommendation.',
        sourceLinks: ['https://demo.example.com/playbook/later-conflict'],
        precedence: 110,
        conflictsWith: [],
        ownerConfirmed: true,
        ownerConfirmationRef: 'owner:baseline-2026-12-01',
        grantFutureAuthority: true,
        keywords: ['blocker', 'hold', 'prod', 'dev', 'conflict', 'regression'],
      },
      {
        id: 'rule-split-scope-preserve-followon',
        version: 1,
        ruleType: 'rule',
        status: 'active',
        productScope: 'global',
        effectiveFrom: '2026-12-01T00:00:00Z',
        retiredAt: null,
        retirementReason: null,
        summary: 'When owner explicitly splits scope to a follow-on card, evaluate only the retained scope.',
        guidance: 'Verify the follow-on card exists and matches the owner split before accepting the retained scope; never treat unsplit missing work as split scope.',
        sourceLinks: ['https://demo.example.com/playbook/split-scope'],
        precedence: 90,
        conflictsWith: [],
        ownerConfirmed: true,
        ownerConfirmationRef: 'owner:baseline-2026-12-01',
        grantFutureAuthority: true,
        keywords: ['split', 'follow-on', 'tracked separately'],
      },
    ],
  })
}

function nextVersion(store: PlaybookStore, id: string): number {
  const existing = store.entries.filter(entry => entry.id === id)
  if (existing.length === 0) return 1
  return Math.max(...existing.map(entry => entry.version)) + 1
}

/**
 * Record a one-time waiver notice for auditability. Structural guard: one-time
 * waivers NEVER grant future authority (`grantFutureAuthority: false`).
 */
export function recordOneTimeWaiver(
  store: PlaybookStore,
  input: {
    id: string
    productScope: string
    effectiveFrom: string
    summary: string
    guidance: string
    sourceLinks: string[]
    keywords?: string[]
  },
): PlaybookStore {
  const entry: PlaybookEntry = {
    id: input.id,
    version: nextVersion(store, input.id),
    ruleType: 'waiver_notice',
    status: 'active',
    productScope: input.productScope,
    effectiveFrom: input.effectiveFrom,
    retiredAt: null,
    retirementReason: null,
    summary: input.summary,
    guidance: input.guidance,
    sourceLinks: input.sourceLinks,
    precedence: 10,
    conflictsWith: [],
    ownerConfirmed: false,
    ownerConfirmationRef: null,
    grantFutureAuthority: false,
    keywords: input.keywords ?? ['waiver'],
  }
  return playbookStoreSchema.parse({
    ...store,
    version: store.version + 1,
    updatedAt: input.effectiveFrom,
    entries: [...store.entries, entry],
  })
}

/**
 * Propose an exception candidate from an observed episode. It stays `candidate`
 * with `grantFutureAuthority: false` until the owner explicitly confirms it.
 */
export function proposeExceptionCandidate(
  store: PlaybookStore,
  input: {
    id: string
    productScope: string
    effectiveFrom: string
    summary: string
    guidance: string
    sourceLinks: string[]
    precedence?: number
    keywords?: string[]
  },
): PlaybookStore {
  const entry: PlaybookEntry = {
    id: input.id,
    version: nextVersion(store, input.id),
    ruleType: 'exception_candidate',
    status: 'candidate',
    productScope: input.productScope,
    effectiveFrom: input.effectiveFrom,
    retiredAt: null,
    retirementReason: null,
    summary: input.summary,
    guidance: input.guidance,
    sourceLinks: input.sourceLinks,
    precedence: input.precedence ?? 50,
    conflictsWith: [],
    ownerConfirmed: false,
    ownerConfirmationRef: null,
    grantFutureAuthority: false,
    keywords: input.keywords ?? [],
  }
  return playbookStoreSchema.parse({
    ...store,
    version: store.version + 1,
    updatedAt: input.effectiveFrom,
    entries: [...store.entries, entry],
  })
}

/**
 * Promote an exception candidate to an active standing rule ONLY with explicit
 * non-Inspector owner confirmation. Rejects waiver notices and self-confirmation.
 */
export function promoteExceptionToRule(
  store: PlaybookStore,
  id: string,
  confirmation: OwnerConfirmation,
): PlaybookStore {
  const confirmer = confirmation.confirmedBy.trim()
  if (!confirmer || confirmer.toLowerCase().startsWith('inspector:')) {
    throw new PlaybookAuthorityError('Owner confirmation cannot come from the Inspector itself')
  }
  if (!confirmation.sourceLink.trim()) {
    throw new PlaybookAuthorityError('Promoting an exception to a rule requires a source link')
  }

  const latest = store.entries
    .filter(entry => entry.id === id)
    .sort((a, b) => b.version - a.version)[0]
  if (!latest) {
    throw new PlaybookAuthorityError(`Unknown playbook entry: ${id}`)
  }
  if (latest.ruleType === 'waiver_notice') {
    throw new PlaybookAuthorityError('A one-time waiver grants no future authority and cannot be promoted directly into a standing rule')
  }

  const promoted: PlaybookEntry = {
    ...latest,
    version: latest.version + 1,
    ruleType: 'rule',
    status: 'active',
    effectiveFrom: confirmation.confirmedAt,
    retiredAt: null,
    retirementReason: null,
    sourceLinks: [...new Set([...latest.sourceLinks, confirmation.sourceLink])],
    ownerConfirmed: true,
    ownerConfirmationRef: `${confirmer} (${confirmation.sourceLink})`,
    grantFutureAuthority: true,
  }

  const retiredPrevious = store.entries.map(entry =>
    entry.id === id && entry.status !== 'retired'
      ? { ...entry, status: 'retired' as const, retiredAt: confirmation.confirmedAt, retirementReason: `Superseded by v${promoted.version}` }
      : entry,
  )

  return playbookStoreSchema.parse({
    ...store,
    version: store.version + 1,
    updatedAt: confirmation.confirmedAt,
    entries: [...retiredPrevious, promoted],
  })
}

export function retirePlaybookEntry(
  store: PlaybookStore,
  id: string,
  reason: string,
  retiredAt: string,
): PlaybookStore {
  let found = false
  const entries = store.entries.map(entry => {
    if (entry.id !== id || entry.status === 'retired') return entry
    found = true
    return {
      ...entry,
      status: 'retired' as const,
      retiredAt,
      retirementReason: reason,
    }
  })
  if (!found) {
    throw new PlaybookAuthorityError(`No active or candidate playbook entry found for ${id}`)
  }
  return playbookStoreSchema.parse({
    ...store,
    version: store.version + 1,
    updatedAt: retiredAt,
    entries,
  })
}

export function findPlaybookConflicts(store: PlaybookStore): Array<{ a: string; b: string; scope: string }> {
  const active = store.entries.filter(entry => entry.status === 'active')
  const pairs: Array<{ a: string; b: string; scope: string }> = []
  const seen = new Set<string>()
  for (const entry of active) {
    for (const conflictId of entry.conflictsWith) {
      const other = active.find(candidate => candidate.id === conflictId)
      if (!other) continue
      const key = [entry.id, other.id].sort().join('::')
      if (seen.has(key)) continue
      seen.add(key)
      pairs.push({ a: entry.id, b: other.id, scope: entry.productScope })
    }
  }
  return pairs
}

export interface LessonQuery {
  productScope: string
  text: string
  asOf?: string
  limit?: number
}

/**
 * Retrieve active, confirmed playbook rules effective as-of `query.asOf`.
 * Never retrieves future rules, retired rules, unconfirmed candidates, or
 * non-authoritative one-time waivers as standing authority.
 */
export function retrievePlaybookLessons(store: PlaybookStore, query: LessonQuery): PlaybookEntry[] {
  const asOfMs = query.asOf ? Date.parse(query.asOf) : Date.now()
  const haystack = query.text.toLowerCase()
  const limit = query.limit ?? 6

  const eligible = store.entries.filter(entry => {
    if (entry.status !== 'active') return false
    if (entry.ruleType !== 'rule' || !entry.ownerConfirmed || !entry.grantFutureAuthority) return false
    if (entry.productScope !== 'global' && entry.productScope !== query.productScope) return false
    const effectiveMs = Date.parse(entry.effectiveFrom)
    if (Number.isFinite(asOfMs) && Number.isFinite(effectiveMs) && effectiveMs > asOfMs) return false
    if (entry.retiredAt) {
      const retiredMs = Date.parse(entry.retiredAt)
      if (Number.isFinite(asOfMs) && Number.isFinite(retiredMs) && retiredMs <= asOfMs) return false
    }
    return true
  })

  return eligible
    .map(entry => {
      const scopeScore = entry.productScope === query.productScope ? 20 : 0
      const keywordHits = entry.keywords.filter(kw => haystack.includes(kw.toLowerCase())).length
      return { entry, score: entry.precedence + scopeScore + keywordHits * 5 }
    })
    .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
    .slice(0, limit)
    .map(row => row.entry)
}
