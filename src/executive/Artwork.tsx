const symbols: Record<string, string> = {
  sliders: 'M3 7h8m4 0h6M3 17h3m4 0h11M11 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0M6 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  present: 'M3 4h18v13H3zM8 21h8m-4 0v-4M10 8v5l4-2.5z',
  power: 'M14 2 4 14h7l-1 8 10-12h-7z',
  grid: 'M6 21 11 3h2l5 18M4 8h16M3 13h18M7 20l9-7M17 20l-9-7',
  close: 'M6 6l12 12M18 6L6 18',
  copy: 'M9 9h12v12H9z M5 15H3V3h12v2',
  delete: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  calendar: 'M4 5h16v16H4z M4 10h16 M8 3v4 M16 3v4',
  print: 'M6 8V3h12v5 M6 17H3V9h18v8h-3 M6 14h12v7H6z M17 11h1',
  right: 'M9 6l6 6-6 6',
  down: 'M6 9l6 6 6-6',
  box: 'M3 7l9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5 M12 12v10',
  ops: 'M3 4v16h18M8 16v-5m5 5V5m5 11V8',
  phone: 'M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2z M10 5h4M11 18h2',
  chat: 'M3 21V6q0-3 3-3h12q3 0 3 3v9q0 3-3 3H7z M8 8h8M8 13h5',
  database: 'M3 6a9 4 0 1 0 18 0a9 4 0 1 0-18 0 M3 6v12c0 5 18 5 18 0V6 M3 12c0 5 18 5 18 0',
  layers: 'M2 7l10-5 10 5-10 5z M2 12l10 5 10-5 M2 17l10 5 10-5',
  test: 'M3 5h18v12H3z M8 21h8 M12 17v4 M7 11h3l2-3 2 6 2-3h1',
  cert: 'M19 9a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M8 15v7l4-3 4 3v-7 M9 9l2 2 4-4',
  shield: 'M12 2l9 4v6c0 5-5 8-9 10-4-2-9-5-9-10V6z M8 12l3 3 5-6',
}

export function SymbolIcon({ icon, size = 21 }: { icon: string; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round" fill="none" aria-hidden="true"><path d={symbols[icon] ?? symbols.box} /></svg>
}

function Tower() {
  return <g>
    <path d="M-32 190L0 0 32 190M-30 180l54-30-44-25 36-20-28-25 20-25-12-25M30 180l-54-30 44-25-36-20 28-25-20-25 12-25"/>
    {[30, 58, 86].map((y, i) => <g key={y} transform={`translate(0 ${y}) scale(${1 + i / 5} 1)`}>
      <path d="M-38 0L0-16 38 0H-38v8m76-8v8"/>
    </g>)}
  </g>
}

export function Landscape() {
  return <svg className="ex-scene" viewBox="0 0 650 240" preserveAspectRatio="xMaxYMax meet" fill="none" stroke="#89e3dc" aria-hidden="true">
    <g transform="translate(425 18)"><Tower /></g>
    <g transform="translate(276 100) scale(.48)"><Tower /></g>
    {[0, 1, 2].map(i => <path key={i} transform={`translate(0 ${i * 27})`}
      d="M0 85Q140 204 294 118Q350 140 463 56Q540 160 670 50 M0 90Q130 204 258 118Q320 144 387 56Q540 185 670 50"/>)}
    {[0, 1].map(i => <g key={i} transform={`translate(${540 - i * 40} ${148 + i * 32}) skewX(-24)`}>
      <path d="M0 0h150v42H0z M0 14h150M0 28h150"/>
      {Array.from({ length: 9 }, (_, j) => <path key={j} d={`M${15 * (j + 1)} 0v42`}/>)}
    </g>)}
  </svg>
}
