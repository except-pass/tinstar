import { redactSourceText } from '../../shared/searchDocuments'
import { isDecisionRetraction } from '../../shared/workflowRequests'
import { workflowMarkers } from '../../shared/workflowMarkers'

function redactText(text: string, redact: (text: string) => string): string {
  if (!isDecisionRetraction(text)) return redact(text)
  const lines = text.trimEnd().split('\n')
  const index = lines.length - (lines.at(-1)?.startsWith(`${workflowMarkers.operation} `) ? 2 : 1)
  const prefix = `${workflowMarkers.withdrawal} `
  const footer = lines[index]
  if (!footer?.startsWith(prefix)) return redact(text)
  try {
    const safeFooter = prefix + JSON.stringify(JSON.parse(footer.slice(prefix.length)), (_key, value) =>
      typeof value === 'string' ? redact(value) : value)
    return [redact(lines.slice(0, index).join('\n')), safeFooter, ...lines.slice(index + 1).map(redact)].join('\n')
  } catch { return redact(text) }
}
function redactReadback<T>(value: T, redact: (text: string) => string, omitKey?: string): T {
  if (typeof value === 'string') return redactText(value, redact) as T
  if (Array.isArray(value)) return value.map(item => redactReadback(item, redact, omitKey)) as T
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => key !== omitKey).map(([key, item]) => [key, redactReadback(item, redact, omitKey)])) as T
  return value
}
/** Apply the existing prose redaction at the conversational readback boundary.
 * Source state used for validation/persistence stays exact and authoritative. */
export function workReadback<T>(value: T): T {
  return redactReadback(value, redactSourceText)
}
const credentialKey = String.raw`(?:[a-z][a-z0-9_-]{0,48}[_-])?(?:password|passwd|token|api[_ -]?key|secret|authorization)`
const nextCredential = (quote: string) => String.raw`(?:\{?${quote}${credentialKey}${quote}[ \t]*[:=]|\b["']?${credentialKey}["']?[ \t]*[:=][ \t]*${quote}(?![ \t]*(?:[\r\n]|$))(?:(?:\\[^\r\n]|[^${quote}\\\r\n])*${quote}|(?:\\[\s\S]|[^${quote}\\])*${quote}(?=[ \t]*(?:[\r\n,;})>\]]|$))))`
const quotedValue = (quote: string) => String.raw`${quote}(?:(?:\\[\s\S]|(?!${nextCredential(quote)})[^${quote}\\])*${quote}|(?:(?!${nextCredential(quote)})[^\r\n])*)`
const quotedCredential = String.raw`${quotedValue('"')}|${quotedValue("'")}`
const credentialAssignment = new RegExp(String.raw`((?:(["'])${credentialKey}\2|\b${credentialKey})\s*[:=]\s*)(?:${quotedCredential}|(?!\[credential omitted\])((?:(?![,;][ \t]*(?:[a-z_][\w-]*[ \t]*=|(?:"${credentialKey}"|'${credentialKey}'|${credentialKey})[ \t]*[:=]))[^\s"'])+))`, 'gi')

const signedUrlParameter = /^(?:x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential)|googleaccessid|awsaccesskeyid|signature|sig|key-pair-id)$/i
const urlCredentialParameter = new RegExp(`^(?:${credentialKey})$`, 'i')

function redactUrlParameters(component: string | undefined, separator: '?' | '#', depth: number): string {
  if (component === undefined) return ''
  const parameters = component.split('&').map(value => {
    const key = value.split('=', 1)[0]!
    try { return { value, key: decodeURIComponent(key.replace(/\+/g, ' ')) } }
    catch { return { value, key } }
  })
  const signed = parameters.some(({ key }) => signedUrlParameter.test(key))
  const safe = parameters.filter(({ key }) => !signedUrlParameter.test(key) && !urlCredentialParameter.test(key) &&
    !(signed && key.toLowerCase() === 'policy'))
  const values = safe.flatMap(({ value }) => {
    const assignment = value.indexOf('=')
    if (assignment === -1) return [value]
    let nested: string
    try { nested = decodeURIComponent(value.slice(assignment + 1).replace(/\+/g, ' ')) }
    catch { return [value] }
    const parsed = URL.parse(nested)
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return [value]
    if (depth >= 8) return []
    const redacted = redactUrl(parsed.href, depth + 1)
    return [redacted === parsed.href ? value : value.slice(0, assignment + 1) + encodeURIComponent(redacted)]
  })
  return values.length ? separator + values.join('&') : ''
}

function redactUrlFragment(fragment: string | undefined, depth: number): string {
  if (fragment === undefined) return ''
  const assignment = fragment.indexOf('=')
  if (assignment === -1) return `#${fragment}`
  const delimiter = fragment.indexOf('?')
  if (delimiter === -1 || (delimiter > assignment && !fragment.startsWith('/'))) return redactUrlParameters(fragment, '#', depth)
  const route = fragment.slice(0, delimiter)
  const parameters = redactUrlParameters(fragment.slice(delimiter + 1), '?', depth)
  return route || parameters ? `#${route}${parameters}` : ''
}

export function redactJiraLink(url: string): string {
  return redactUrl(url, 0)
}

function redactUrl(url: string, depth: number): string {
  const match = /^(https?:\/\/[^?#]+)(?:\?([^#]*))?(?:#(.*))?$/i.exec(url)
  if (!match) return url
  const [, destination = '', query, fragment] = match
  const address = destination.replace(/^(https?:\/\/)[^/\\\s]*@/i, '$1')
  return address + redactUrlParameters(query, '?', depth) + redactUrlFragment(fragment, depth)
}

function redactSignedUrls(text: string): string {
  const urls = /https?:\/\/(?:(?!(?:[),;]+\(?|\()'?https?:\/\/)[^\s<>"])+/gi
  let output = '', previous = 0
  for (let match = urls.exec(text); match; match = urls.exec(text)) {
    const [candidate] = match, offset = match.index
    if (text.slice(offset - 2, offset) === '](') {
      let depth = 0
      let end = offset
      for (; end < text.length && !/[\s<>"]/.test(text[end]!); end++) {
        const character = text[end]
        if (character === ')' && depth === 0) break
        if (character === '(') depth++
        if (character === ')') depth--
      }
      if (text[end] === ')' && depth === 0) {
        output += text.slice(previous, offset) + redactJiraLink(text.slice(offset, end))
        previous = urls.lastIndex = end
        continue
      }
    }
    let quoted = /'\(*$/.test(text.slice(0, offset))
    let url = candidate.replace(/[.,;!]+$/, '')
    let excess = (url.match(/\)/g)?.length ?? 0) - (url.match(/\(/g)?.length ?? 0)
    while (url.length) {
      if (excess > 0 && url.endsWith(')')) excess--
      else if (quoted && url.endsWith("'")) quoted = false
      else break
      url = url.slice(0, -1)
    }
    output += text.slice(previous, offset) + redactJiraLink(url) + candidate.slice(url.length)
    previous = urls.lastIndex
  }
  return output + text.slice(previous)
}

export function redactJiraText(input: string): string {
  return redactSignedUrls(input)
    .replace(/\b(?:ATATT|ATCTT|secret_|ntn_|sk-|github_pat_|gh[pousr]_)[A-Za-z0-9_.~-]{16,}\b/g, '[credential omitted]')
    .replace(/((?:\bauthorization|"authorization"|'authorization')[ \t]*[:=][ \t]*(?:\r?\n[ \t]+)?)(?:basic|bearer)(?:[ \t]*\r?\n[ \t]+|[ \t]+)[a-z0-9._~+\/=-]+/gi, '$1[credential omitted]')
    .replace(/\bbearer\s+[A-Za-z0-9._~+\/=-]{12,}/gi, '[credential omitted]')
    .replace(/\bbasic\s+([a-z0-9+\/=]+)/gi, (match, token) => {
      try {
        const decoded = atob(token)
        const encoded = btoa(decoded)
        if ((token === encoded || token === encoded.replace(/=+$/, '')) &&
          decoded.includes(':') && !/[\x00-\x1f\x7f]/.test(decoded)) return '[credential omitted]'
      } catch {
        return match
      }
      return match
    })
    .replace(credentialAssignment, (_match, prefix, keyQuote, bareValue, offset, source) => {
      let suffix = ''
      if (bareValue) {
        const closer = { '(': ')', '[': ']', '{': '}', '<': '>' }[source[offset - 1] as '(' | '[' | '{' | '<']
        const jsonObject = keyQuote === '"' && source.lastIndexOf('{', offset - 1) >
          Math.max(source.lastIndexOf('}', offset - 1), source.lastIndexOf('\n', offset - 1))
        const delimiter = closer ?? (jsonObject ? '}' : '')
        if (delimiter && bareValue.endsWith(delimiter)) suffix = delimiter
        else if (jsonObject && bareValue.endsWith(',')) suffix = ','
      }
      return keyQuote ? `${prefix}"[credential omitted]"${suffix}` : `${prefix}[credential omitted]${suffix}`
    })

}

export function jiraWorkReadback<T>(value: T): T {
  return redactReadback(value, redactJiraText, 'assignee_id')
}
