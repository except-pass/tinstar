type Lane = 'open' | 'queue' | 'other' | 'warm'
interface Waiting { key: string; lane: Lane; go: () => void }

const sources = new WeakMap<object, SourceReads>()

export function sourceReads(source: object) {
  let reads = sources.get(source)
  if (!reads) {
    reads = new SourceReads()
    sources.set(source, reads)
  }
  return reads
}

class SourceReads {
  private readonly active = new Map<string, { lane: Lane; opening: boolean }>()
  private readonly waiting: Waiting[] = []

  private dispatch() {
    for (const lane of ['open', 'queue', 'other', 'warm'] as const) {
      while (this.active.size < (lane === 'open' ? 4 : 2)) {
        if (lane === 'warm' && [...this.active.values()].some(read => read.lane === 'warm')) break
        const index = this.waiting.findIndex(job => job.lane === lane && !this.active.has(job.key))
        if (index === -1) break
        const job = this.waiting.splice(index, 1)[0]!
        this.active.set(job.key, { lane, opening: lane === 'open' })
        job.go()
      }
    }
  }

  async run<T>(key: string, read: () => Promise<T>, lane: Lane = 'other'): Promise<T> {
    await new Promise<void>(go => {
      this.waiting.push({ key, lane, go })
      this.dispatch()
    })
    try {
      return await read()
    } finally {
      this.active.delete(key)
      this.dispatch()
    }
  }

  isOpening(key: string) {
    return this.active.get(key)?.opening === true
  }

  openFirst(key: string) {
    const job = [...this.waiting].reverse().find(item => item.key === key && item.lane === 'warm')
    if (job) {
      job.lane = 'open'
      this.dispatch()
      return
    }
    const active = this.active.get(key)
    if (active?.lane === 'warm') active.opening = true
  }
}
