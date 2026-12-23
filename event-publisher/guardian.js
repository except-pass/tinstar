import { retryJournalBusy } from './journal.js'
import { recordStatePoll } from './state.js'

export const guardianInterval = 600
const freshnessMs = 12 * 60_000
const points = [{ model: -1, point: 'is_online' }, { model: 41104, point: 'wanWiFi' }]

export const guardianSource = ({ serial }) => ({
  source_id: `guardian:lab:${serial}`, provider: 'guardian', type: 'guardian', mode: 'live', home_path: null,
  coverage: 'one configured lab Guardian, exact timestamped connectivity and telemetry', command: 'historical-data site timeseries',
})

export function guardianConfig(raw) {
  if (raw === undefined) return null
  const { siteId, serial, apiBase, environment } = raw ?? {}
  const url = typeof apiBase === 'string' && URL.parse(apiBase)
  const loopback = url && url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (!url || url.protocol !== 'https:' && !loopback || url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      environment !== 'lab' || typeof siteId !== 'string' || !/^[1-9]\d*$/.test(siteId) ||
      typeof serial !== 'string' || !/^[A-Za-z0-9_-]+$/.test(serial)) {
    throw new Error('guardian needs a credential-free HTTPS apiBase, lab environment, exact site ID and canonical serial')
  }
  return { apiBase: url.origin, siteId, serial }
}

function latestReading(body, serial, observedAt) {
  const series = body?.data?.series
  if (body?.success !== true || !Array.isArray(series) || series.length !== points.length) return null
  const candidates = []
  for (const { model, point } of points) {
    const matches = series.filter(row => row.seriesId?.pointId?.model === model && row.seriesId.pointId.point === point &&
      row.seriesId.pointId.blockString === 'fixed' && row.seriesId.equipment?.gsn === serial &&
      (row.seriesId.equipment.psn == null || row.seriesId.equipment.psn === '' || row.seriesId.equipment.psn === serial))
    if (matches.length !== 1 || !Array.isArray(matches[0].records)) return null
    for (const record of matches[0].records) {
      if (typeof record.ts !== 'string') continue
      const instant = Date.parse(record.ts)
      if (!Number.isFinite(instant) || instant > observedAt || !Number.isFinite(record.valueDouble)) continue
      if (model === -1 && ![0, 1].includes(record.valueDouble)) continue
      // A recent point from this Guardian proves it reported then. Its Wi-Fi
      // value describes the interface, so zero alone is not an offline result.
      candidates.push({ instant, model, point, online: model !== -1 || record.valueDouble === 1 })
    }
  }
  const newest = candidates.toSorted((a, b) => b.instant - a.instant)[0]
  return newest && !candidates.some(item => item.instant === newest.instant && item.online !== newest.online) ? newest : null
}

export function guardianObserver(config, token, { fetchEndpoint = fetch, now = () => new Date() } = {}) {
  const source = guardianSource(config)
  const { siteId, serial } = config
  const endpoint = new URL(`/api/v1.0/historical-data/sites/${siteId}/timeseries`, config.apiBase)
  return async (journal, signal) => {
    const started = now()
    let latest, reason = token ? null : 'Guardian read token is not configured'
    if (token) {
      try {
        const timeout = AbortSignal.timeout(8000)
        const response = await fetchEndpoint(endpoint, {
          method: 'POST', redirect: 'error', cache: 'no-store',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          body: JSON.stringify({ series: points.map(point => ({ pointId: { ...point, blockString: 'fixed' },
            // Gateway-level points belong to the gateway itself; omitting psn avoids non-gateway ownership rejections.
            equipment: { gsn: serial } })), requestRawData: true, maxPointsPerSeries: 300,
          timeRange: { start: new Date(started.getTime() - freshnessMs).toISOString(), end: started.toISOString() } }),
        })
        if (response.ok) latest = latestReading(await response.json(), serial, started.getTime())
        else {
          await response.body?.cancel()
          reason = `Guardian read returned HTTP ${response.status}`
        }
      } catch { reason = 'Guardian telemetry could not be read' }
    }
    if (signal?.aborted) return
    const measuredAt = latest ? new Date(latest.instant).toISOString() : undefined
    const id = `guardian:lab:${serial}`
    return retryJournalBusy(() => recordStatePoll(journal, source, { startedAt: started.toISOString(), observedAt: now().toISOString(), maxAgeMs: freshnessMs,
      reason: reason ?? (latest ? null : 'no unambiguous recent reading for the exact Guardian'),
      samples: [{ id, topic: `tinstar.state.guardian.${serial}`, state: latest ? { online: latest.online } : null,
        revision: latest?.instant, measuredAt,
        evidence: { source_reference: { site_id: siteId, serial, measured_at: measuredAt, model: latest?.model, point: latest?.point },
          confidence_basis: latest?.model === -1 ? 'gateway lifecycle connectivity event' : latest ? 'recent exact gateway telemetry' : 'unknown' } }],
    }), { signal, tracker: journal?.busyTracker })
  }
}
