import type {
  CardGroup,
  EvidenceItem,
  PlanCriterion,
  QueueReport,
  ReviewDestination,
  ReviewPacket,
  TinSnip,
} from './types'

export const SAMPLE_GROUPS: CardGroup[] = [
  {
    group_id: 'grp-checkout',
    title: 'Checkout Flow Refresh',
    summary: '5 Inspector-eligible cards and 1 exception inside this group.',
  },
  {
    group_id: 'grp-telemetry',
    title: 'Telemetry & Alerts',
    summary: '5 Inspector-eligible cards covering chart sampling and alert schedules.',
  },
]

function makePlan(
  cardKey: string,
  given: string,
  when: string,
  expect: string,
  failsIf: string,
  reviewer = 'Inspector',
): PlanCriterion[] {
  return [
    {
      criterion_id: 'AC-01',
      outcome: { given, when, expect, fails_if: failsIf },
      method: 'Automated mobile UI check + frame capture',
      setup: {
        environment: 'Demo Lab A (iOS + Android)',
        role: 'Signed-in demo buyer',
        data: `Seeded fixture for ${cardKey}`,
        equipment: 'Phone viewport 390x844',
        steps: ['Open demo flow', 'Trigger target interaction', 'Capture video and DOM assertion'],
      },
      proof_required: 'Short screen capture + independent check',
      reviewer,
      owner_reserved: null,
      release_checks: ['Smoke check after deploy'],
    },
  ]
}

function makePassEvidence(
  cardKey: string,
  buildRevision: string,
  snip?: TinSnip,
): EvidenceItem[] {
  return [
    {
      evidence_id: `ev-${cardKey.toLowerCase()}-1`,
      criterion_ids: ['AC-01'],
      source: { kind: 'lab-run', id: `run-${cardKey.toLowerCase()}`, url: null },
      captured_at: '2026-12-22T11:40:00Z',
      environment: 'Demo Lab A',
      role: 'Inspector Runner',
      build_revision: buildRevision,
      reported_by: 'Sam',
      access: 'available',
      media: snip
        ? [
            {
              kind: 'video',
              url: snip.media_url,
              caption: `Captured walkthrough for ${cardKey}`,
            },
          ]
        : [
            {
              kind: 'log',
              url: '',
              caption: `All assertions passed on ${buildRevision}`,
            },
          ],
    },
  ]
}

interface EligibleSeed {
  key: string
  title: string
  owner: string
  groupId: string | null
  groupTitle: string | null
  dest: ReviewDestination
  intent: string
  buildRev: string
  snip?: TinSnip
}

const SNIP_06: TinSnip = {
  snip_id: 'snip-06',
  source_packet_version: 'pkt-2-v1',
  media_url: './clips/snip-06.mp4',
  poster_url: './clips/snip-06-poster.png',
  duration_s: 6,
  captions: [
    { start_s: 0, end_s: 2.5, text: 'Opening card entry form on mobile viewport.' },
    { start_s: 2.5, end_s: 6, text: 'On-screen keyboard slides up; Pay $42.00 stays pinned above.' },
  ],
  chapters: [
    {
      chapter_id: 'ch-06-1',
      card_key: 'DEMO-2',
      title: 'Keyboard avoidance',
      start_s: 0,
      end_s: 6,
      criterion_ids: ['AC-01'],
      open_question: null,
    },
  ],
}

const SNIP_07: TinSnip = {
  snip_id: 'snip-07',
  source_packet_version: 'pkt-10-v1',
  media_url: './clips/snip-07.mp4',
  poster_url: './clips/snip-07-poster.png',
  duration_s: 6,
  captions: [
    { start_s: 0, end_s: 3, text: 'Rendering 60Hz pack voltage sparkline trace.' },
    { start_s: 3, end_s: 6, text: 'Zero dropped frames over 5-minute simulated run.' },
  ],
  chapters: [
    {
      chapter_id: 'ch-07-1',
      card_key: 'DEMO-10',
      title: '60Hz trace scrub',
      start_s: 0,
      end_s: 6,
      criterion_ids: ['AC-01'],
      open_question: null,
    },
  ],
}

function makeEligiblePacket(seed: EligibleSeed): ReviewPacket {
  return {
    card_key: seed.key,
    card_title: seed.title,
    owner_name: seed.owner,
    group_id: seed.groupId,
    group_title: seed.groupTitle,
    review_cycle_id: `rc-${seed.key.toLowerCase()}-1`,
    contract_version: 'c-v0-demo',
    build: {
      kind: 'mobile-web',
      revision: seed.buildRev,
      url: null,
    },
    packet_version: `pkt-${seed.key.toLowerCase()}-v1`,
    assembled_at: '2026-12-22T12:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: makePlan(
      seed.key,
      'User opens the target flow in Demo Lab A',
      'User completes the primary tap or scroll action',
      seed.intent,
      'Layout clips, assertion fails, or console errors appear',
    ),
    evidence: makePassEvidence(seed.key, seed.buildRev, seed.snip),
    findings: [
      {
        criterion_id: 'AC-01',
        state: 'pass',
        basis: 'independent',
        verifier: 'Inspector',
        checked_at: '2026-12-22T12:02:00Z',
        evidence_ids: [`ev-${seed.key.toLowerCase()}-1`],
        note: 'Independent check verified expected behavior on target build.',
      },
    ],
    recommendation: {
      action: 'accept',
      destination: seed.dest,
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: seed.intent,
      unmet_criterion_ids: [],
    },
    snip: seed.snip ?? null,
  }
}

const ELIGIBLE_SEEDS: EligibleSeed[] = [
  {
    key: 'DEMO-2',
    title: 'Payment sheet keeps Pay CTA above keyboard',
    owner: 'Alex',
    groupId: 'grp-checkout',
    groupTitle: 'Checkout Flow Refresh',
    dest: 'Done',
    intent: 'Keep the Pay button visible above the mobile keyboard while typing card digits.',
    buildRev: 'v2.4.18',
    snip: SNIP_06,
  },
  {
    key: 'DEMO-3',
    title: 'Saved card expiry badge formats MM/YY consistently',
    owner: 'Alex',
    groupId: 'grp-checkout',
    groupTitle: 'Checkout Flow Refresh',
    dest: 'Done',
    intent: 'Normalize card expiry badges to two-digit month and year across locales.',
    buildRev: 'v2.4.18',
  },
  {
    key: 'DEMO-5',
    title: 'Mobile wallet express button aligns with total row',
    owner: 'Jordan',
    groupId: 'grp-checkout',
    groupTitle: 'Checkout Flow Refresh',
    dest: 'Done',
    intent: 'Align express checkout button edges with the order summary container.',
    buildRev: 'v2.4.18',
  },
  {
    key: 'DEMO-6',
    title: 'Order total tax rounding matches invoice preview',
    owner: 'Jordan',
    groupId: 'grp-checkout',
    groupTitle: 'Checkout Flow Refresh',
    dest: 'Waiting for Prod Release',
    intent: 'Use half-up cent rounding in both cart preview and final receipt.',
    buildRev: 'v2.4.18',
  },
  {
    key: 'DEMO-9',
    title: 'Promo code clear icon has 44px touch target',
    owner: 'Riley',
    groupId: 'grp-checkout',
    groupTitle: 'Checkout Flow Refresh',
    dest: 'Done',
    intent: 'Expand promo clear hit area to 44x44px without shifting input text.',
    buildRev: 'v2.4.18',
  },
  {
    key: 'DEMO-10',
    title: 'Battery telemetry sparkline holds 60Hz scrub',
    owner: 'Sam',
    groupId: 'grp-telemetry',
    groupTitle: 'Telemetry & Alerts',
    dest: 'Waiting for Prod Release',
    intent: 'Render 60Hz pack voltage traces smoothly on mobile touch scrub.',
    buildRev: 'v2.4.18',
    snip: SNIP_07,
  },
  {
    key: 'DEMO-12',
    title: 'Voltage threshold alert deduplicates burst spikes',
    owner: 'Sam',
    groupId: 'grp-telemetry',
    groupTitle: 'Telemetry & Alerts',
    dest: 'Waiting for Prod Release',
    intent: 'Collapse repeated threshold warnings inside a 30-second burst window.',
    buildRev: 'v2.4.18',
  },
  {
    key: 'DEMO-13',
    title: 'CSV export timestamps include UTC offset',
    owner: 'Riley',
    groupId: 'grp-telemetry',
    groupTitle: 'Telemetry & Alerts',
    dest: 'Done',
    intent: 'Format exported telemetry timestamps as ISO-8601 strings with explicit offset.',
    buildRev: 'v2.4.18',
  },
  {
    key: 'DEMO-15',
    title: 'Quiet-hours mute schedule handles midnight rollover',
    owner: 'Jordan',
    groupId: 'grp-telemetry',
    groupTitle: 'Telemetry & Alerts',
    dest: 'Waiting for Prod Release',
    intent: 'Evaluate mute windows crossing 00:00 in the device local timezone.',
    buildRev: 'v2.4.18',
  },
  {
    key: 'DEMO-16',
    title: 'Offline sensor status pill uses high-contrast amber token',
    owner: 'Alex',
    groupId: 'grp-telemetry',
    groupTitle: 'Telemetry & Alerts',
    dest: 'Done',
    intent: 'Replace low-contrast grey sensor pill with distinct offline amber styling.',
    buildRev: 'v2.4.18',
  },
  {
    key: 'DEMO-17',
    title: 'Empty alerts illustration adapts to dark surface',
    owner: 'Riley',
    groupId: null,
    groupTitle: null,
    dest: 'Done',
    intent: 'Use dark-surface contrast strokes on the empty-state alert illustration.',
    buildRev: 'v2.4.18',
  },
  {
    key: 'DEMO-18',
    title: 'Pull-to-refresh debounces rapid repeat gestures',
    owner: 'Alex',
    groupId: null,
    groupTitle: null,
    dest: 'Done',
    intent: 'Prevent duplicate refresh triggers when pulling twice within 800ms.',
    buildRev: 'v2.4.18',
  },
  {
    key: 'DEMO-19',
    title: 'Webhook retry backoff caps jitter below 60 seconds',
    owner: 'Sam',
    groupId: null,
    groupTitle: null,
    dest: 'Waiting for Prod Release',
    intent: 'Bound exponential retry jitter to 60s max so alerts stay timely.',
    buildRev: 'v2.4.18',
  },
  {
    key: 'DEMO-20',
    title: 'Notification toggle persists immediately on tap',
    owner: 'Jordan',
    groupId: null,
    groupTitle: null,
    dest: 'Done',
    intent: 'Persist alert preference changes optimistically with rollback on error.',
    buildRev: 'v2.4.18',
  },
  {
    key: 'DEMO-21',
    title: 'Session refresh runs 2 minutes before token expiry',
    owner: 'Sam',
    groupId: null,
    groupTitle: null,
    dest: 'Waiting for Prod Release',
    intent: 'Refresh auth session proactively before active mobile forms time out.',
    buildRev: 'v2.4.18',
  },
]

const SHARED_TWO_CARD_SNIP: TinSnip = {
  snip_id: 'snip-03',
  source_packet_version: 'pkt-reconnect-v1',
  media_url: './clips/snip-03.mp4',
  poster_url: './clips/snip-03-poster.png',
  duration_s: 10,
  captions: [
    { start_s: 0, end_s: 2.2, text: 'Ch 1 (DEMO-7): Connection drops to offline mode, then restores LTE.' },
    { start_s: 2.2, end_s: 5, text: 'Ch 1 (DEMO-7): Reconnect toast displays for 2.8s and auto-dismisses.' },
    { start_s: 5, end_s: 7.2, text: 'Ch 2 (DEMO-8): Sync queue badge briefly flashes 0 for 0.8s during hydrate.' },
    { start_s: 7.2, end_s: 10, text: 'Ch 2 (DEMO-8): Badge settles at 3 matching all queued offline actions.' },
  ],
  chapters: [
    {
      chapter_id: 'ch-03-1',
      card_key: 'DEMO-7',
      title: 'DEMO-7: Reconnect toast',
      start_s: 0,
      end_s: 5,
      criterion_ids: ['AC-01'],
      open_question: 'Does the 2.8s toast duration feel long enough to notice on reconnect?',
    },
    {
      chapter_id: 'ch-03-2',
      card_key: 'DEMO-8',
      title: 'DEMO-8: Queue badge sync',
      start_s: 5,
      end_s: 10,
      criterion_ids: ['AC-01'],
      open_question: 'Is the brief 0.8s zero flash on the queue badge acceptable before hydration?',
    },
  ],
}

const EXCEPTION_PACKETS: ReviewPacket[] = [
  {
    card_key: 'DEMO-1',
    card_title: 'Mobile cart sticky footer spacing comparison',
    owner_name: 'Alex',
    group_id: null,
    group_title: null,
    review_cycle_id: 'rc-demo-1-2',
    contract_version: 'c-v0-demo',
    build: { kind: 'mobile-web', revision: 'v2.4.18', url: null },
    packet_version: 'pkt-demo-1-v2',
    assembled_at: '2026-12-22T12:10:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [
      {
        criterion_id: 'AC-01',
        outcome: {
          given: 'Cart contains 3+ items on a 390px phone viewport',
          when: 'User scrolls to the bottom of the cart list',
          expect: 'Sticky checkout CTA clears bottom safe area without cramping item rows',
          fails_if: 'CTA overlaps the last cart item or feels cramped visually',
        },
        method: 'Side-by-side baseline vs updated wipe comparison',
        setup: {
          environment: 'Demo Lab A (390x844)',
          role: 'Demo buyer',
          data: '3-item seeded cart',
          equipment: 'iOS Safari viewport',
          steps: ['Load cart with 3 items', 'Compare 18px baseline vs 12px updated footer'],
        },
        proof_required: 'Visual comparison clip for owner taste check',
        reviewer: 'Inspector',
        owner_reserved: 'Confirm visual balance of the tighter 12px bottom margin',
        release_checks: ['Visual spot check on prod'],
      },
    ],
    evidence: [
      {
        evidence_id: 'ev-demo-1-1',
        criterion_ids: ['AC-01'],
        source: { kind: 'visual-diff', id: 'diff-cart-footer', url: null },
        captured_at: '2026-12-22T12:08:00Z',
        environment: 'Demo Lab A',
        role: 'Inspector Runner',
        build_revision: 'v2.4.18',
        reported_by: 'Alex',
        access: 'available',
        media: [{ kind: 'video', url: './clips/snip-01.mp4', caption: 'Before/After footer wipe' }],
      },
    ],
    findings: [
      {
        criterion_id: 'AC-01',
        state: 'unknown',
        basis: 'independent',
        verifier: 'Inspector',
        checked_at: '2026-12-22T12:09:00Z',
        evidence_ids: ['ev-demo-1-1'],
        note: 'Automated overlap checks pass; subjective margin tightness reserved for owner.',
      },
    ],
    recommendation: {
      action: 'needs_owner',
      destination: 'Waiting for Prod Release',
      eligible: false,
      blockers: ['Owner visual judgment requested on footer margin'],
      remaining_question: 'Does the tighter 12px footer spacing feel balanced against the 18px baseline?',
      intent: 'Tighten the mobile cart sticky footer from 18px to 12px to show one extra cart row.',
      unmet_criterion_ids: ['AC-01'],
    },
    snip: {
      snip_id: 'snip-01',
      source_packet_version: 'pkt-demo-1-v2',
      media_url: './clips/snip-01.mp4',
      poster_url: './clips/snip-01-poster.png',
      duration_s: 8,
      captions: [
        { start_s: 0, end_s: 4, text: 'Baseline 18px footer margin vs updated 12px compact margin.' },
        { start_s: 4, end_s: 8, text: 'Checkout button stays 48px tall while freeing 12px vertical space.' },
      ],
      chapters: [
        {
          chapter_id: 'ch-01-1',
          card_key: 'DEMO-1',
          title: 'Footer visual diff',
          start_s: 0,
          end_s: 8,
          criterion_ids: ['AC-01'],
          open_question: 'Does the tighter 12px footer spacing feel balanced against the 18px baseline?',
        },
      ],
    },
  },
  {
    card_key: 'DEMO-4',
    card_title: 'Coupon error banner contrast on dark surface',
    owner_name: 'Jordan',
    group_id: 'grp-checkout',
    group_title: 'Checkout Flow Refresh',
    review_cycle_id: 'rc-demo-4-1',
    contract_version: 'c-v0-demo',
    build: { kind: 'mobile-web', revision: 'v2.4.18', url: null },
    packet_version: 'pkt-demo-4-v1',
    assembled_at: '2026-12-22T12:12:00Z',
    import_kind: 'live',
    related_cards: [{ key: 'DEMO-2', reason: 'Same Checkout Flow Refresh group' }],
    plan: [
      {
        criterion_id: 'AC-01',
        outcome: {
          given: 'Buyer enters an expired promo code on checkout',
          when: 'The inline amber error banner appears',
          expect: 'Error message meets 4.5:1 AA text contrast',
          fails_if: 'Contrast measures below 4.5:1 without owner waiver',
        },
        method: 'Automated contrast probe + screen recording',
        setup: {
          environment: 'Demo Lab A',
          role: 'Demo buyer',
          data: 'Expired promo code SAVE99',
          equipment: 'Phone viewport 390x844',
          steps: ['Enter SAVE99', 'Tap Apply', 'Measure banner text contrast'],
        },
        proof_required: 'Contrast measurement + capture',
        reviewer: 'Inspector',
        owner_reserved: null,
        release_checks: ['Re-check contrast if theme token changes'],
      },
    ],
    evidence: [
      {
        evidence_id: 'ev-demo-4-1',
        criterion_ids: ['AC-01'],
        source: { kind: 'a11y-probe', id: 'contrast-401', url: null },
        captured_at: '2026-12-22T12:10:00Z',
        environment: 'Demo Lab A',
        role: 'Inspector Runner',
        build_revision: 'v2.4.18',
        reported_by: 'Jordan',
        access: 'available',
        media: [{ kind: 'video', url: './clips/snip-02.mp4', caption: 'Expired code banner contrast 4.1:1' }],
      },
    ],
    findings: [
      {
        criterion_id: 'AC-01',
        state: 'fail',
        basis: 'independent',
        verifier: 'Inspector',
        checked_at: '2026-12-22T12:11:00Z',
        evidence_ids: ['ev-demo-4-1'],
        note: 'Measured 4.1:1 contrast on secondary amber subtitle (target 4.5:1).',
      },
    ],
    recommendation: {
      action: 'return',
      destination: 'Waiting for Prod Release',
      eligible: false,
      blockers: ['Subtitle contrast 4.1:1 below 4.5:1 AA threshold'],
      remaining_question: 'Is 4.1:1 acceptable for this release, or should Jordan brighten the amber text first?',
      intent: 'Show an inline amber warning when an expired promo code is submitted in checkout.',
      unmet_criterion_ids: ['AC-01'],
    },
    snip: {
      snip_id: 'snip-02',
      source_packet_version: 'pkt-demo-4-v1',
      media_url: './clips/snip-02.mp4',
      poster_url: './clips/snip-02-poster.png',
      duration_s: 7,
      captions: [
        { start_s: 0, end_s: 2.5, text: 'Entering expired code SAVE99 in the Checkout Flow group.' },
        { start_s: 2.5, end_s: 7, text: 'Error banner subtitle measures 4.1:1 contrast against target 4.5:1.' },
      ],
      chapters: [
        {
          chapter_id: 'ch-02-1',
          card_key: 'DEMO-4',
          title: 'Banner contrast check',
          start_s: 0,
          end_s: 7,
          criterion_ids: ['AC-01'],
          open_question: 'Is 4.1:1 acceptable for this release, or should Jordan brighten the amber text first?',
        },
      ],
    },
  },
  {
    card_key: 'DEMO-7',
    card_title: 'Offline banner reconnect toast timing',
    owner_name: 'Sam',
    group_id: null,
    group_title: null,
    review_cycle_id: 'rc-demo-7-1',
    contract_version: 'c-v0-demo',
    build: { kind: 'mobile-web', revision: 'v2.4.18', url: null },
    packet_version: 'pkt-demo-7-v1',
    assembled_at: '2026-12-22T12:14:00Z',
    import_kind: 'live',
    related_cards: [{ key: 'DEMO-8', reason: 'Shares two-chapter reconnect recording' }],
    plan: makePlan(
      'DEMO-7',
      'Device switches from Airplane mode back to LTE',
      'Network listener fires online event',
      'Show confirmation toast long enough to confirm sync',
      'Toast vanishes too fast to read',
    ),
    evidence: [
      {
        evidence_id: 'ev-demo-7-1',
        criterion_ids: ['AC-01'],
        source: { kind: 'lab-run', id: 'run-reconnect-03', url: null },
        captured_at: '2026-12-22T12:13:00Z',
        environment: 'Demo Lab A',
        role: 'Inspector Runner',
        build_revision: 'v2.4.18',
        reported_by: 'Sam',
        access: 'available',
        media: [{ kind: 'video', url: './clips/snip-03.mp4', caption: 'Chapter 1: reconnect toast timing' }],
      },
    ],
    findings: [
      {
        criterion_id: 'AC-01',
        state: 'unknown',
        basis: 'independent',
        verifier: 'Inspector',
        checked_at: '2026-12-22T12:14:00Z',
        evidence_ids: ['ev-demo-7-1'],
        note: 'Toast auto-dismisses at 2.8s instead of 4.0s spec; owner call whether timing is sufficient.',
      },
    ],
    recommendation: {
      action: 'needs_owner',
      destination: 'Done',
      eligible: false,
      blockers: ['Toast auto-dismisses at 2.8s instead of 4.0s'],
      remaining_question: 'Does the 2.8s reconnect toast stay visible long enough, or bump to 4s?',
      intent: 'Show a brief confirmation toast when queued offline actions sync back online.',
      unmet_criterion_ids: ['AC-01'],
    },
    snip: SHARED_TWO_CARD_SNIP,
  },
  {
    card_key: 'DEMO-8',
    card_title: 'Retry queue badge counter after reconnect',
    owner_name: 'Sam',
    group_id: null,
    group_title: null,
    review_cycle_id: 'rc-demo-8-1',
    contract_version: 'c-v0-demo',
    build: { kind: 'mobile-web', revision: 'v2.4.18', url: null },
    packet_version: 'pkt-demo-8-v1',
    assembled_at: '2026-12-22T12:15:00Z',
    import_kind: 'live',
    related_cards: [{ key: 'DEMO-7', reason: 'Shares two-chapter reconnect recording' }],
    plan: makePlan(
      'DEMO-8',
      '3 actions are queued offline',
      'App hydrates queue header on reconnect',
      'Queue badge displays accurate pending count',
      'Badge displays misleading count during sync',
    ),
    evidence: [
      {
        evidence_id: 'ev-demo-8-1',
        criterion_ids: ['AC-01'],
        source: { kind: 'lab-run', id: 'run-reconnect-03', url: null },
        captured_at: '2026-12-22T12:13:00Z',
        environment: 'Demo Lab A',
        role: 'Inspector Runner',
        build_revision: 'v2.4.18',
        reported_by: 'Sam',
        access: 'available',
        media: [{ kind: 'video', url: './clips/snip-03.mp4', caption: 'Chapter 2: queue badge 0->3 transition' }],
      },
    ],
    findings: [
      {
        criterion_id: 'AC-01',
        state: 'substitute',
        basis: 'independent',
        verifier: 'Inspector',
        checked_at: '2026-12-22T12:15:00Z',
        evidence_ids: ['ev-demo-8-1'],
        note: 'Badge flashes 0 for 0.8s before hydrating to 3; final count matches.',
      },
    ],
    recommendation: {
      action: 'needs_owner',
      destination: 'Done',
      eligible: false,
      blockers: ['0.8s transient 0 flash before showing 3 queued items'],
      remaining_question: 'Is the brief 0.8s zero flash on the queue badge acceptable before hydration?',
      intent: 'Display the count of queued offline uploads in the sync header badge.',
      unmet_criterion_ids: ['AC-01'],
    },
    snip: SHARED_TWO_CARD_SNIP,
  },
  {
    card_key: 'DEMO-11',
    card_title: 'Push notification deep-link cold start from lock screen',
    owner_name: 'Riley',
    group_id: null,
    group_title: null,
    review_cycle_id: 'rc-demo-11-1',
    contract_version: 'c-v0-demo',
    build: { kind: 'mobile-app', revision: 'v2.4.18', url: null },
    packet_version: 'pkt-demo-11-v1',
    assembled_at: '2026-12-22T12:16:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [
      ...makePlan(
        'DEMO-11',
        'App is terminated and device is on lock screen',
        'User taps push alert notification',
        'App cold-starts directly into the target station detail card',
        'App lands on home screen instead of deep link',
      ),
      {
        criterion_id: 'AC-03',
        outcome: {
          given: 'App process killed on iOS lock screen',
          when: 'User taps deep-link alert',
          expect: 'Recorded video proof shows direct route to station #4 within 2s',
          fails_if: 'No cold-start video proof is attached',
        },
        method: 'Physical device lock-screen capture',
        setup: {
          environment: 'Demo Lab Phone',
          role: 'Signed-in operator',
          data: 'Alert payload station-4',
          equipment: 'Locked test phone',
          steps: ['Force-quit app', 'Lock screen', 'Send push & record tap'],
        },
        proof_required: 'Video capture of lock-screen tap to detail view',
        reviewer: 'Inspector',
        owner_reserved: null,
        release_checks: ['Verify on prod push certificate'],
      },
    ],
    evidence: [
      {
        evidence_id: 'ev-demo-11-1',
        criterion_ids: ['AC-01'],
        source: { kind: 'lab-run', id: 'run-push-warm', url: null },
        captured_at: '2026-12-22T11:55:00Z',
        environment: 'Demo Lab A',
        role: 'Inspector Runner',
        build_revision: 'v2.4.18',
        reported_by: 'Riley',
        access: 'available',
        media: [{ kind: 'video', url: './clips/snip-04.mp4', caption: 'Missing AC-03 cold-start proof summary' }],
      },
    ],
    findings: [
      {
        criterion_id: 'AC-01',
        state: 'pass',
        basis: 'independent',
        verifier: 'Inspector',
        checked_at: '2026-12-22T12:15:00Z',
        evidence_ids: ['ev-demo-11-1'],
        note: 'Warm deep-link launch passed.',
      },
      {
        criterion_id: 'AC-03',
        state: 'missing',
        basis: 'independent',
        verifier: 'Inspector',
        checked_at: '2026-12-22T12:15:00Z',
        evidence_ids: [],
        note: 'No cold-start lock-screen video was attached to this review packet.',
      },
    ],
    recommendation: {
      action: 'needs_owner',
      destination: 'Waiting for Prod Release',
      eligible: false,
      blockers: ['Missing AC-03 lock-screen cold-start recording'],
      remaining_question: 'AC-03 cold-start proof is missing — ask Inspector for capture or return to Riley?',
      intent: 'Route lock-screen push notification taps straight to the target station card on cold start.',
      unmet_criterion_ids: ['AC-03'],
    },
    snip: {
      snip_id: 'snip-04',
      source_packet_version: 'pkt-demo-11-v1',
      media_url: './clips/snip-04.mp4',
      poster_url: './clips/snip-04-poster.png',
      duration_s: 6,
      captions: [
        { start_s: 0, end_s: 3, text: 'AC-01 and AC-02 warm-launch assertions passed.' },
        { start_s: 3, end_s: 6, text: 'AC-03 missing: lock-screen cold-start recording not attached.' },
      ],
      chapters: [
        {
          chapter_id: 'ch-04-1',
          card_key: 'DEMO-11',
          title: 'Missing AC-03 proof',
          start_s: 0,
          end_s: 6,
          criterion_ids: ['AC-03'],
          open_question: 'AC-03 cold-start proof is missing — ask Inspector for capture or return to Riley?',
        },
      ],
    },
    sample_resolved_snip: {
      snip_id: 'snip-04-resolved',
      source_packet_version: 'pkt-demo-11-v2',
      media_url: './clips/snip-04-resolved.mp4',
      poster_url: './clips/snip-04-resolved-poster.png',
      duration_s: 6,
      captions: [
        { start_s: 0, end_s: 2.2, text: 'Locked phone receives Station #4 push notification.' },
        { start_s: 2.2, end_s: 6, text: 'Cold launch opens Station #4 detail directly in 1.1s (AC-03 PASS).' },
      ],
      chapters: [
        {
          chapter_id: 'ch-04r-1',
          card_key: 'DEMO-11',
          title: 'New AC-03 cold-start proof',
          start_s: 0,
          end_s: 6,
          criterion_ids: ['AC-03'],
          open_question: null,
        },
      ],
    },
  },
  {
    card_key: 'DEMO-14',
    card_title: 'Session timeout warning modal countdown',
    owner_name: 'Jordan',
    group_id: null,
    group_title: null,
    review_cycle_id: 'rc-demo-14-1',
    contract_version: 'c-v0-demo',
    build: {
      kind: 'mobile-web',
      revision: 'v2.4.18',
      url: null,
      replaced_revision: 'v2.4.15',
    },
    packet_version: 'pkt-demo-14-v1',
    assembled_at: '2026-12-22T12:18:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: makePlan(
      'DEMO-14',
      'User idle for 14m15s on active form',
      '45-second warning modal appears',
      'Tapping Stay signed in refreshes session on current build v2.4.18',
      'Evidence only exists for replaced build v2.4.15',
    ),
    evidence: [
      {
        evidence_id: 'ev-demo-14-1',
        criterion_ids: ['AC-01'],
        source: { kind: 'lab-run', id: 'run-timeout-2415', url: null },
        captured_at: '2026-12-22T09:30:00Z',
        environment: 'Demo Lab A',
        role: 'Inspector Runner',
        build_revision: 'v2.4.15',
        reported_by: 'Jordan',
        access: 'available',
        media: [{ kind: 'video', url: './clips/snip-05.mp4', caption: 'Captured on superseded build v2.4.15' }],
      },
    ],
    findings: [
      {
        criterion_id: 'AC-01',
        state: 'stale',
        basis: 'independent',
        verifier: 'Inspector',
        checked_at: '2026-12-22T12:18:00Z',
        evidence_ids: ['ev-demo-14-1'],
        note: 'Build v2.4.18 replaced v2.4.15 after capture; evidence is stale against current build.',
      },
    ],
    recommendation: {
      action: 'needs_owner',
      destination: 'Waiting for Prod Release',
      eligible: false,
      blockers: ['Build replaced: clip captured on v2.4.15, current card build is v2.4.18'],
      remaining_question: 'Build v2.4.18 replaced v2.4.15 after capture — ship as-is or get re-verified proof?',
      intent: 'Show a 45-second countdown modal before expiring an idle mobile session.',
      unmet_criterion_ids: ['AC-01'],
    },
    snip: {
      snip_id: 'snip-05',
      source_packet_version: 'pkt-demo-14-v1',
      media_url: './clips/snip-05.mp4',
      poster_url: './clips/snip-05-poster.png',
      duration_s: 7,
      captions: [
        { start_s: 0, end_s: 3.5, text: 'Warning: clip recorded on v2.4.15 before build v2.4.18 landed.' },
        { start_s: 3.5, end_s: 7, text: 'Modal countdown and Stay signed in button verified on older build.' },
      ],
      chapters: [
        {
          chapter_id: 'ch-05-1',
          card_key: 'DEMO-14',
          title: 'Stale build warning',
          start_s: 0,
          end_s: 7,
          criterion_ids: ['AC-01'],
          open_question: 'Build v2.4.18 replaced v2.4.15 after capture — ship as-is or get re-verified proof?',
        },
      ],
    },
  },
]

interface GatheringSeed {
  key: string
  title: string
  owner: string
  intent: string
  progressNote: string
}

const GATHERING_SEEDS: GatheringSeed[] = [
  {
    key: 'DEMO-22',
    title: 'Background sync battery drain 2h soak check',
    owner: 'Sam',
    intent: 'Keep 2-hour background telemetry sync under 3% battery drain.',
    progressNote: 'Soak run at 72% (86 of 120 minutes elapsed in Demo Lab A).',
  },
  {
    key: 'DEMO-23',
    title: 'Slow 3G progressive image placeholder fallback',
    owner: 'Alex',
    intent: 'Show low-res blur placeholder before full asset finishes on throttled 3G.',
    progressNote: 'Throttled trace upload in progress.',
  },
  {
    key: 'DEMO-24',
    title: 'Multi-tab sign-out broadcast clears stale cache',
    owner: 'Riley',
    intent: 'Broadcast sign-out across open mobile web tabs within 500ms.',
    progressNote: 'Waiting for independent runner slot.',
  },
]

function makeGatheringPacket(seed: GatheringSeed): ReviewPacket {
  return {
    card_key: seed.key,
    card_title: seed.title,
    owner_name: seed.owner,
    group_id: null,
    group_title: null,
    review_cycle_id: `rc-${seed.key.toLowerCase()}-1`,
    contract_version: 'c-v0-demo',
    build: { kind: 'mobile-web', revision: 'v2.4.18', url: null },
    packet_version: `pkt-${seed.key.toLowerCase()}-v1`,
    assembled_at: '2026-12-22T12:20:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: makePlan(
      seed.key,
      'Inspector runner begins long-running check',
      'Check runs to completion',
      seed.intent,
      'Timeout or threshold regression',
    ),
    evidence: [],
    findings: [
      {
        criterion_id: 'AC-01',
        state: 'unknown',
        basis: 'independent',
        verifier: 'Inspector',
        checked_at: '2026-12-22T12:20:00Z',
        evidence_ids: [],
        note: seed.progressNote,
      },
    ],
    recommendation: {
      action: 'gathering',
      destination: 'Needs Review',
      eligible: false,
      blockers: [seed.progressNote],
      remaining_question: null,
      intent: seed.intent,
      unmet_criterion_ids: ['AC-01'],
    },
    snip: null,
  }
}

export const INITIAL_SAMPLE_PACKETS: ReviewPacket[] = [
  ...EXCEPTION_PACKETS,
  ...ELIGIBLE_SEEDS.map(makeEligiblePacket),
  ...GATHERING_SEEDS.map(makeGatheringPacket),
].sort((a, b) => {
  const numA = parseInt(a.card_key.replace(/\D+/g, ''), 10)
  const numB = parseInt(b.card_key.replace(/\D+/g, ''), 10)
  return numA - numB
})

export const SAMPLE_LATER_ARRIVAL_PACKET: ReviewPacket = makeEligiblePacket({
  key: 'DEMO-25',
  title: 'VoiceOver label announces filter chip count',
  owner: 'Riley',
  groupId: null,
  groupTitle: null,
  dest: 'Done',
  intent: 'Announce active filter count to mobile screen readers when toggling queue chips.',
  buildRev: 'v2.4.18',
})

export const INITIAL_QUEUE_REPORT: QueueReport = {
  snapshot_id: 'snap-demo-20261222-1',
  taken_at: '2026-12-22T12:20:00Z',
  coverage: {
    complete: true,
    expected: 24,
    read: 24,
    reason: null,
  },
  counts: {
    found: 24,
    inaccessible: 0,
    incomplete: 4,
    stale: 1,
  },
}
