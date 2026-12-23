import type { ReactNode } from 'react'

const shapes: Record<string, ReactNode> = {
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
  pause: <path d="M8 5v14M16 5v14" strokeWidth="4" />,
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

export function BrandMark() {
  return (
    <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
      <path d="M5 6 20 2q4-1 5 3L6 10q-4 1-4 5V9q0-2 3-3Z" fill="#75e3bf" opacity=".55" />
      <rect x="3" y="9" width="27" height="21" rx="6" fill="#75e3bf" />
      <path d="M14 14l9 5.5-9 5.5z" fill="#101216" />
    </svg>
  )
}
