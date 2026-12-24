const INLINE_TYPES = /^(video\/|audio\/|image\/)/i

export function safeMediaFilename(filename: string): string {
  return filename.replace(/[^ -~]/g, '_').replace(/["\\\r\n]/g, '_').slice(0, 180) || 'download'
}

export function mediaResponseHeaders(mimeType: string | undefined, filename: string): Record<string, string> {
  const type = (mimeType ?? 'application/octet-stream').toLowerCase().split(';')[0]!.trim()
  const inline = INLINE_TYPES.test(type) && type !== 'image/svg+xml'
  return {
    'Content-Type': inline ? type : 'application/octet-stream',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${safeMediaFilename(filename)}"`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'no-store',
  }
}
