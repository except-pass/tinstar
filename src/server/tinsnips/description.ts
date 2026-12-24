// Prefer the card's own wording. Never turn an attachment receipt, command,
// path, or fenced example into the owner's request.
function prose(line: string): string | null {
  const text = line.replace(/^\s*(?:[-*•>] |\d+[.)] )/, '').replace(/\*\*/g, '').trim()
  if (!text || /[{}\x60|]|<[^>]+>|https?:|[/\\]\S+|\b\w+_\w+\b|\b[a-f0-9]{12,}\b|\b[\w.-]+\.(?:tsx?|jsx?|md|json|ya?ml|png|jpe?g|mp4|log|txt|pdf|sh|py|csv|zip|webp|webm|html|css|sql|xml|wav|gif|mov)\b/i.test(text)) return null
  if (/^(?:\$|#|\||\[|not recorded$|attached\b|(?:files?|attachments?|command|build|commit|branch|status|source|path|revision|evidence|logs?|artifacts?)\s*:|(?:git|npm|npx|curl|sudo|node|python3?)\s|[\w.-]+=|[\w.-]+_\w+:)/i.test(text)) return null
  return /\p{L}{2,}\s+\p{L}/u.test(text) ? text : null
}

function summary(line: string, named: boolean) {
  const text = prose(line)
  if (!text) return null
  if (named && text.length <= 280) return text
  const first = text.match(/^.+?[.!?](?=\s|$)/u)?.[0]
  return first && first.length <= 280 ? first : null
}

export function descriptionSummary(description?: string | null, intent?: string | null, issue?: string | null) {
  let request = summary(intent ?? '', true)
  let problem = summary(issue ?? '', true)
  const sentences: string[] = []
  let pending: 'request' | 'problem' | undefined
  let fenced = false
  for (const raw of (description ?? '').split(/\r?\n/)) {
    if (/^\s*(?:\x60{3}|~~~)/.test(raw)) { fenced = !fenced; continue }
    if (fenced || !raw.trim()) continue
    const line = raw.trim().replace(/^[#>*•\s-]+/, '').replace(/\*\*/g, '')
    // Skip the whole log entry, including any later sentences on the same line.
    if (/^(?:D\s*[-#]?\d+\b|\[?(?:answer(?:ed)?|resolved)\b|[✓✔✅]|(?:status\s*[:–—-]?\s*)?\d{4}-\d{2}-\d{2}\b|status\s+\d{1,2}\s+[a-z]{3,}\b)/i.test(line)) continue
    const heading = /^(what we asked for|what|goal|the problem|problem|why|needed|done when|request|objective|purpose)\s*(?:[:：–—.!?]|\s-\s|$)\s*(.*)$/i.exec(line)
    if (heading) {
      pending = /^(the problem|problem|why)$/i.test(heading[1]!) ? 'problem' : 'request'
      if (!heading[2]) continue
    }
    const body = heading?.[2] ?? line
    if (pending) {
      const value = summary(body, true)
      if (pending === 'problem') problem ??= value
      else request ??= value
      pending = undefined
    } else {
      for (const sentence of body.split(/(?<=[.!?])\s+/)) {
        const value = summary(sentence, false)
        if (value) sentences.push(value)
      }
    }
  }
  if (!request && !problem && sentences.length) {
    return { request, problem, fromCard: sentences.slice(0, 2).join(' ') }
  }
  return { request, problem }
}
