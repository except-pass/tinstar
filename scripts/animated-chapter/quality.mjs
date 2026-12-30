// Check every frame at the actual output resolution. This function runs in the scene's browser.
export function inspectFrames({ frames, fps }) {
  const tl = window.__timelines?.main
  if (!tl || !tl.getChildren().some(tween => tween.targets?.().some(node => node instanceof SVGElement)))
    throw Error('Quality: missing animation')
  if (tl.duration() > frames / fps + .001) throw Error('Quality: cut animation')
  const labels = [...document.querySelectorAll('#scene text')]
  const unseen = new Set(labels)
  const claims = new Set()
  for (let frame = 0; frame < frames; frame++) {
    tl.seek(frame / fps, false)
    const visible = []
    let illustration = false
    for (const node of labels) {
      let opacity = 1
      for (let el = node; el; el = el.parentElement) opacity *= Number(getComputedStyle(el).opacity)
      const style = getComputedStyle(node)
      if (opacity < .1 || style.visibility !== 'visible' || !node.getClientRects().length ||
          style.fill === 'none' || Number(style.fillOpacity) === 0) continue
      const box = node.getBoundingClientRect()
      const text = node.textContent.trim()
      if (!text || !box.width || !box.height || box.left < 0 || box.top < 0 || box.right > 720 || box.bottom > 768)
        throw Error('Quality: missing or clipped text')
      if (visible.some(b => box.left < b.right && box.right > b.left && box.top < b.bottom && box.bottom > b.top))
        throw Error('Quality: overlapping text')
      visible.push(box)
      if (opacity >= .9) {
        unseen.delete(node)
        if (/\billustration\b/i.test(text)) illustration = true
      }
      if (!node.closest('[data-axis]')) claims.add(text)
    }
    if (!illustration) throw Error('Quality: missing illustration label')
    if (visible.length < 2) throw Error('Quality: missing scene text')
  }
  if (unseen.size) throw Error('Quality: hidden text')
  // Axis tick labels describe a scale, not observations. Only exempt evenly spaced scales from zero.
  for (const axis of document.querySelectorAll('[data-axis]')) {
    const ticks = [...axis.querySelectorAll('text')].map(n => Number(n.textContent))
    if (ticks.length < 3 || ticks[0] !== 0 || !(ticks[1] > 0) || ticks.some((n, i) => n !== i * ticks[1]))
      throw Error('Quality: invalid axis scale')
  }
  return [...claims]
}

const small = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ')
const tens = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ')

// Narration spells out measurements. Treat “twenty four” and “24” as the same value.
export function numbers(text) {
  const words = text.toLowerCase().replace(/(?<=\d),(?=\d{3}\b)/g, '').match(/[-+]?\d+(?:\.\d+)?|[a-z]+|[.,;:]/g) ?? []
  const values = []
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    if (Number.isFinite(Number(word))) { values.push(Number(word)); continue }
    if (!small.includes(word) && !tens.includes(word)) continue
    let n = 0
    if (small.includes(word) && words[i + 1] === 'hundred') {
      n = small.indexOf(word) * 100
      i += 2
      if (words[i] === 'and') i++
    }
    if (tens.includes(words[i])) {
      n += (tens.indexOf(words[i]) + 2) * 10
      i++
    }
    if (small.includes(words[i])) n += small.indexOf(words[i])
    else i--
    if (words[i + 1] === 'thousand') { n *= 1000; i++ }
    if (words[i + 1] === 'point' && small.includes(words[i + 2])) {
      let digits = ''
      i++
      while (small.includes(words[i + 1])) digits += small.indexOf(words[++i])
      n += Number('0.' + digits)
    }
    values.push(n)
  }
  return values
}

export function checkClaims(lines, evidence) {
  const known = new Set(numbers(evidence.replace(/https?:\/\/[^\s)]+/g, '')))
  for (const line of lines) {
    // A time is one observation. Its hour, minute and second cannot come from separate rows.
    for (const [time] of line.matchAll(/\b\d{1,2}:\d{2}:\d{2}\b/g))
      if (!evidence.includes(time)) throw Error('Quality: time missing from evidence')
    if (numbers(line).some(n => !known.has(n))) throw Error('Quality: number missing from evidence')
  }
}

// Compare 20 ms speech envelopes per cue. AAC priming can shift the sound by
// a frame and stereo mixing changes its gain. Permit 60 ms, not a different beat.
function envelope(samples, start, end) {
  const levels = []
  for (let i = start; i < end; i += 960) {
    let sum = 0
    for (let j = i; j < i + 960; j++) sum += (samples[j] ?? 0) ** 2
    levels.push(Math.sqrt(sum / 960))
  }
  return levels
}

export function checkSound(cues, original, encoded) {
  for (const cue of cues) {
    const start = Math.round(cue.start * 48000)
    const end = Math.round(cue.end * 48000)
    const voice = envelope(original, start, end)
    if (Math.max(...voice) < 100) throw Error('Quality: silent narration')
    const matched = [-3, -2, -1, 0, 1, 2, 3].some(offset => {
      const audio = envelope(encoded, start + offset * 960, end + offset * 960)
      const dot = voice.reduce((sum, level, i) => sum + level * audio[i], 0)
      return Math.max(...audio) >= 100 && dot >= .96 * Math.hypot(...voice) * Math.hypot(...audio)
    })
    if (!matched) throw Error('Quality: missing or mistimed speech')
  }
}

// This is the track decoded from the MP4, including muxer rounding, not the input VTT.
export function checkCaptions(cues, vtt) {
  const entries = vtt.trim().split(/\r?\n\r?\n/).slice(1)
  const seconds = stamp => stamp.split(':').reduce((n, part) => n * 60 + Number(part), 0)
  if (entries.length !== cues.length) throw Error('Quality: missing captions')
  for (const [i, cue] of cues.entries()) {
    const [range, ...lines] = entries[i].split(/\r?\n/)
    const [start, end] = range.split(' --> ').map(seconds)
    if (lines.join(' ') !== cue.text || !(Math.abs(start - cue.start) < .01 && Math.abs(end - cue.end) < .01))
      throw Error('Quality: cut or mistimed caption')
  }
}
