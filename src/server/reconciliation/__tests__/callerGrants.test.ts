import { afterEach, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveEventerCaller } from '../callerGrants'
import { installToken } from '../mcp'
import { authorizePrReadGrant } from '../prReadGrant'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function mockReq(headers: Record<string, string | undefined>): IncomingMessage {
  return { headers } as unknown as IncomingMessage
}

describe('Shared Option A caller grants (prReadGrant + Eventer caller identity)', () => {
  it('verifies per-caller key files, picks up key replacement without restart, and fails closed without leaking secrets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tinstar-caller-grants-'))
    dirs.push(root)
    const mcpToken = installToken(root)
    const mateSecret1 = randomBytes(32).toString('hex')
    const mateSecret2 = randomBytes(32).toString('hex')
    const ownerSecret = randomBytes(32).toString('hex')
    const mateFile = join(root, 'mate-alpha.key')
    const ownerFile = join(root, 'owner.key')
    await writeFile(mateFile, `Bearer ${mateSecret1}\n`, { mode: 0o600 })
    await writeFile(ownerFile, `Bearer ${ownerSecret}\n`, { mode: 0o600 })

    await writeFile(join(root, 'config.json'), JSON.stringify({
      ask: { ownerLogins: ['owner@example.test'], bridgeToken: randomBytes(32).toString('hex') },
      mcp: {
        mateLabels: ['mate-alpha'],
        prReadGrants: [{ callerId: 'owner-chatgpt', callerTokenFile: ownerFile, ownerLogin: 'owner@example.test' }],
        callerGrants: [{ callerId: 'mate-alpha', callerTokenFile: mateFile, kind: 'mate', mate: 'alpha', home: '/tmp/alpha' }],
      },
    }))

    // Proven mate caller
    const proven = await resolveEventerCaller(mockReq({
      authorization: `Bearer ${mcpToken}`,
      'x-tinstar-caller': 'mate-alpha',
      'x-tinstar-caller-authorization': `Bearer ${mateSecret1}`,
    }), 'mate-alpha', { root, mateLabels: ['mate-alpha'] })
    expect(proven).toMatchObject({
      id: 'mate-alpha',
      kind: 'mate',
      verification: 'proven',
      mate: 'alpha',
      home: '/tmp/alpha',
    })

    // PR read grant still works through shared helper
    expect(await authorizePrReadGrant(mockReq({
      authorization: `Bearer ${mcpToken}`,
      'x-tinstar-caller': 'owner-chatgpt',
      'x-tinstar-caller-authorization': `Bearer ${ownerSecret}`,
    }), root)).toBe(true)

    // Key rotation in file is picked up immediately without restart
    await writeFile(mateFile, `Bearer ${mateSecret2}\n`, { mode: 0o600 })
    const oldDenied = await resolveEventerCaller(mockReq({
      authorization: `Bearer ${mcpToken}`,
      'x-tinstar-caller': 'mate-alpha',
      'x-tinstar-caller-authorization': `Bearer ${mateSecret1}`,
    }), 'mate-alpha', { root, mateLabels: ['mate-alpha'] })
    expect(oldDenied.verification).toBe('declared')
    expect(oldDenied.failureReason).not.toContain(mateSecret1)
    expect(oldDenied.failureReason).not.toContain(mateSecret2)

    const rotatedOk = await resolveEventerCaller(mockReq({
      authorization: `Bearer ${mcpToken}`,
      'x-tinstar-caller': 'mate-alpha',
      'x-tinstar-caller-authorization': `Bearer ${mateSecret2}`,
    }), 'mate-alpha', { root, mateLabels: ['mate-alpha'] })
    expect(rotatedOk.verification).toBe('proven')

    // World-readable key file is refused
    await chmod(mateFile, 0o644)
    const insecure = await resolveEventerCaller(mockReq({
      authorization: `Bearer ${mcpToken}`,
      'x-tinstar-caller': 'mate-alpha',
      'x-tinstar-caller-authorization': `Bearer ${mateSecret2}`,
    }), 'mate-alpha', { root, mateLabels: ['mate-alpha'] })
    expect(insecure.verification).toBe('declared')
    expect(insecure.failureReason).toContain('0600')
    expect(insecure.failureReason).not.toContain(mateSecret2)

    for (const ask of [undefined, { ownerLogins: 'owner@example.test' }]) {
      await writeFile(join(root, 'config.json'), JSON.stringify({
        ask,
        mcp: { prReadGrants: [{ callerId: 'owner-chatgpt', callerTokenFile: ownerFile, ownerLogin: 'owner@example.test' }] },
      }))
      await expect(authorizePrReadGrant(mockReq({
        authorization: `Bearer ${mcpToken}`,
        'x-tinstar-caller': 'owner-chatgpt',
        'x-tinstar-caller-authorization': `Bearer ${ownerSecret}`,
      }), root)).resolves.toBe(false)
    }
  })
})
