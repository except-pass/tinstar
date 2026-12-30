// The pinned CLI can still check for updates even with notices disabled.
const original = globalThis.fetch
globalThis.fetch = async (input, options) => {
  const url = new URL(input.url ?? input)
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !['data:', 'blob:'].includes(url.protocol))
    throw new Error('External requests disabled during rendering')
  return original(input, options)
}
