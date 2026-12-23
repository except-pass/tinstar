import type { IncomingMessage } from 'node:http'
import { currentOriginAllowlist } from '../api/originAllowlist'
import { resolveCorsHeaders } from '../api/cors'
import { loadTinsnipsConfig } from './config'

export function tinsnipsHeaders(req: IncomingMessage): Record<string, string> {
  const origin = req.headers.origin
  const allowlist = currentOriginAllowlist()
  return {
    ...resolveCorsHeaders({ origin, allowlist }),
    'Cache-Control': 'no-store',
    Connection: 'close',
    Vary: 'Tailscale-User-Login, Origin',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Tinstar-UI, Range',
  }
}

export function originAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (!origin) return true
  return currentOriginAllowlist().includes(origin)
}

export function isLoopbackPeer(req: IncomingMessage): boolean {
  const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
  return peer === '::1' || peer.startsWith('127.')
}

export async function authorizeTinsnipsOwner(
  req: IncomingMessage,
  root?: string,
): Promise<{ login: string } | null> {
  if (!isLoopbackPeer(req)) return null
  const login = req.headers['tailscale-user-login']
  if (typeof login !== 'string' || !login) return null
  const config = await loadTinsnipsConfig(root)
  if (!config.ownerLogins.includes(login)) return null
  return { login }
}

export function hasUiHandshake(req: IncomingMessage): boolean {
  return req.headers['x-tinstar-ui'] === '1'
}
