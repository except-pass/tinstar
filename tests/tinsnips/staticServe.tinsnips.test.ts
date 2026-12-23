import { describe, expect, it } from 'vitest'
import { decideStaticServe } from '../../src/server/staticServe'

const CLIENT = '/client'
const existing = (paths: string[]) => (p: string) => paths.includes(p)

describe('TinSnips static page', () => {
  it('serves tinsnips.html for /tinsnips without falling back to the main app', () => {
    const d = decideStaticServe(
      '/tinsnips',
      CLIENT,
      existing(['/client/index.html', '/client/tinsnips.html']),
    )
    expect(d).toEqual({ kind: 'file', filePath: '/client/tinsnips.html', mime: 'text/html' })
  })

  it('still SPA-falls back other extension-less routes to index.html', () => {
    const d = decideStaticServe('/reviews', CLIENT, existing(['/client/index.html', '/client/tinsnips.html']))
    expect(d).toEqual({ kind: 'spa', indexPath: '/client/index.html' })
  })
})
