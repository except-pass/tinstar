const shapes = {
  sendBack: <path d="M10 5L3 12L10 19M3 12H15Q21 12 21 19" />,
  skip: <path d="M5 5L16 12L5 19Z M19 5V19" />,
  sound: <path d="M3 9H7L12 5V19L7 15H3Z M16 9Q19 12 16 15 M19 6Q25 12 19 18" />,
  muted: <path d="M3 9H7L12 5V19L7 15H3Z M16 9L22 15M22 9L16 15" />,
  microphone: <path d="M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 10v1a7 7 0 0 0 14 0v-1M12 18v4M9 22h6" />,
  thumb: <path d="M7 10v11H3V10h4l5-8c2 0 3 1.5 2.5 4L14 9h5a2 2 0 0 1 2 2.5l-1.7 7.7A2.4 2.4 0 0 1 17 21H7" />,
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="7.5" />
      <path d="m16 16 5 5" />
    </>
  ),
  play: <path d="M6 4v16l13-8z" fill="currentColor" stroke="none" />,
  yes: <path d="m4 12 5 5L20 6" />,
  close: <path d="M6 6l12 12M6 18 18 6" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  ask: (
    <>
      <path d="M20 11a8 8 0 0 1-8 8H8l-5 2 1-6a9 9 0 1 1 16-4Z" />
      <path d="M8 11h.1m4 0h.1m4 0h.1" />
    </>
  ),
}

export function Icon({ id, size = 19 }: { id: keyof typeof shapes; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {shapes[id]}
    </svg>
  )
}

const protoPaths = {
  sliders: 'M3 7h4m4 0h10M3 17h10m4 0h4M7 4h4v6H7zM13 14h4v6h-4z',
  logo: 'M2 5h13l-4 5H2z M2 14h8l-4 5H2z M14 12l8-6v12z',
  check: 'M5 12l5 5L20 7',
  down: 'M6 9l6 6 6-6',
  up: 'M6 15l6-6 6 6',
  film: 'M3 5h13v14H3z M16 10l6-4v12l-6-4',
  cloud: 'M7 18a5 5 0 1 1 .2-10A6 6 0 0 1 19 11a3.5 3.5 0 1 1 0 7z',
  bolt: 'M14 2L4 14h7l-1 8 10-12h-7z',
  phone: 'M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2 M11 19h2',
  play: 'M6 3l14 9-14 9z',
  shield: 'M12 2l9 4v6q-1 7-9 10-8-3-9-10V6z M8 12l3 3 5-6',
} as const

export type ProtoIconId = keyof typeof protoPaths

export function ProtoIcon({ id }: { id: ProtoIconId }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill={id === 'logo' || id === 'play' ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={protoPaths[id]} />
    </svg>
  )
}
