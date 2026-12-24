import { execFile } from 'node:child_process'
import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import { promisify } from 'node:util'
import { LIVE_ACTIONS_OFF_MESSAGE } from '../../shared/tinsnipsApi'
import { log } from '../logger'

export const DEVICE_UNKNOWN_MESSAGE = 'The page could not check which device this is, so nothing was changed. Try again.'
export const deviceRefusedMessage = (name: string) =>
  `Decisions are only possible from the owner's own phone or computer. This one is ${name}.`

/** Answers `tailscale whois --json <address>`, or throws when the address is not known. */
export type Whois = (address: string) => Promise<unknown>

const run = promisify(execFile)
export const tailscaleWhois: Whois = async address =>
  JSON.parse((await run('tailscale', ['whois', '--json', address], { timeout: 2_000, killSignal: 'SIGKILL' })).stdout)

const KEEP_MS = 60_000
/** Computer names are compared by their first label, without case. */
const plain = (name: string) => name.trim().toLowerCase().split('.')[0]!

/**
 * Other computers can use the owner's network account, so the login alone does not prove the owner.
 * Live changes are refused for every computer named in the configuration, and when the device is not known.
 */
export class WriteGate {
  private readonly known = new Map<string, { names: string[]; until: number }>()
  private warned = false

  constructor(private readonly whois: Whois = tailscaleWhois, private readonly now: () => number = Date.now) {}

  /** The sentence for the person at the page, or null when this device may decide. */
  async refusal(req: IncomingMessage, noWriteHosts: string[]): Promise<string | null> {
    const refused = new Set(noWriteHosts.map(plain).filter(Boolean))
    if (!refused.size) {
      if (!this.warned) log.warn('tinsnips', 'Live actions stay off: list the computers that may not decide in tinsnips.no_write_hosts.')
      this.warned = true
      return LIVE_ACTIONS_OFF_MESSAGE
    }
    // Tailscale Serve overwrites this header. Several addresses mean that something else wrote it.
    const header = req.headers['x-forwarded-for']
    const address = typeof header === 'string' ? header.trim() : ''
    if (!isIP(address)) return DEVICE_UNKNOWN_MESSAGE
    try {
      const names = await this.names(address)
      return names.some(name => refused.has(plain(name))) ? deviceRefusedMessage(names[0]!) : null
    } catch {
      return DEVICE_UNKNOWN_MESSAGE
    }
  }

  private async names(address: string) {
    const kept = this.known.get(address)
    if (kept && kept.until > this.now()) return kept.names
    const node = (await this.whois(address) as { Node?: { ComputedName?: unknown; Name?: unknown; Hostinfo?: { Hostname?: unknown } } } | null)?.Node
    if (typeof node?.ComputedName !== 'string' || typeof node.Name !== 'string' || !plain(node.ComputedName) || !plain(node.Name))
      throw new Error('The device has no name')
    // A computer that joins again gets a new network name. Its own name stays the same.
    const own = node.Hostinfo?.Hostname
    const names = [node.ComputedName, node.Name, ...(typeof own === 'string' ? [own] : [])]
    this.known.set(address, { names, until: this.now() + KEEP_MS })
    return names
  }
}
