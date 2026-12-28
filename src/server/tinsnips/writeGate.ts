import { execFile } from 'node:child_process'
import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import { promisify } from 'node:util'
import { log } from '../logger'

export const DEVICE_UNKNOWN_MESSAGE = 'The page could not check which device this is, so nothing was changed. Try again.'
export const deviceRefusedMessage = (name: string) =>
  `You can look on this device, but not decide. This device is ${name}. Decide on one of the owner's devices.`

/** Answers `tailscale whois --json <address>`, or throws when the address is not known. */
export type Whois = (address: string) => Promise<unknown>

const run = promisify(execFile)
export const tailscaleWhois: Whois = async address =>
  JSON.parse((await run('tailscale', ['whois', '--json', address], { timeout: 2_000, killSignal: 'SIGKILL' })).stdout)

const KEEP_MS = 60_000

/**
 * Other computers can use the owner's network account, so the login alone does not prove the owner.
 * Only the network assigns unique names. A device can choose its own ComputedName and Hostinfo.Hostname.
 */
export class WriteGate {
  private readonly known = new Map<string, { name: string; until: number }>()
  private warned = false

  constructor(private readonly whois: Whois = tailscaleWhois, private readonly now: () => number = Date.now) {}

  /** The sentence for the person at the page, or null when this device may decide. */
  async refusal(req: IncomingMessage, ownerDevices: string[]): Promise<string | null> {
    const allowed = ownerDevices.map(name => name.trim().toLowerCase()).filter(Boolean)
    if (!allowed.length) {
      if (!this.warned) log.warn('tinsnips', 'No device is named for decisions yet. Set tinsnips.owner_devices.')
      this.warned = true
      return 'No device is named for decisions yet.'
    }
    // Tailscale Serve overwrites this header. Several addresses mean that something else wrote it.
    const header = req.headers['x-forwarded-for']
    const address = typeof header === 'string' ? header.trim() : ''
    if (!isIP(address)) return DEVICE_UNKNOWN_MESSAGE
    try {
      const name = await this.networkName(address)
      return allowed.includes(name.toLowerCase()) ? null : deviceRefusedMessage(name)
    } catch {
      return DEVICE_UNKNOWN_MESSAGE
    }
  }

  private async networkName(address: string) {
    const kept = this.known.get(address)
    if (kept && kept.until > this.now()) return kept.name
    const value = (await this.whois(address) as { Node?: { Name?: unknown } } | null)?.Node?.Name
    const name = typeof value === 'string' && value.split('.')[0]?.trim()
    if (!name) throw new Error('The device has no network name')
    this.known.set(address, { name, until: this.now() + KEEP_MS })
    return name
  }
}
