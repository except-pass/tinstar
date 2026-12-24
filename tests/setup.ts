import '@testing-library/jest-dom/vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { afterEach } from 'vitest'

/**
 * No test may touch the developer's real `~/.config/tinstar`.
 *
 * This is not hygiene. A route test that drove `POST /api/reach {"enabled":false}`
 * reached the real coordinator through the real `getConfigRoot()`, rewrote the
 * operator's stored reach preference, and asked tailscale to take their live
 * tailnet mapping down — so running the unit suite silently turned off a feature
 * on the machine running it. The evidence was a `reach/preference.json` sitting in
 * a real config dir that no operator had asked for.
 *
 * Pinning it here rather than per-test is deliberate: the failure mode is a test
 * that FORGOT to isolate, so the default has to be safe. An explicit
 * TINSTAR_CONFIG_HOME still wins, which is what lets a test opt into a root it
 * controls and assert against it.
 */
if (!process.env.TINSTAR_CONFIG_HOME && !process.env.TINSTAR_DATA_DIR) {
  process.env.TINSTAR_CONFIG_HOME = mkdtempSync(`${tmpdir()}/tinstar-test-config-`)
}

/**
 * jsdom has no HTMLDialogElement.showModal / close. The TinSnips review
 * dialogs call those methods; without a stand-in the open attribute is never
 * set and dialog queries fail. Product code is left unchanged.
 */
if (typeof HTMLDialogElement !== 'undefined') {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close = function close() {
    this.removeAttribute('open')
    this.dispatchEvent(new Event('close'))
  }
}

afterEach(() => {
  try { globalThis.localStorage?.clear() } catch { /* node tests have no page store */ }
})
