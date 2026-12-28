import { useEffect, useState } from 'react'

export const waitingStep = 'Waiting to start'

export function SnipTime({ readyAt, step }: {
  readyAt?: string; step?: string
}) {
  const deadline = readyAt ? Date.parse(readyAt) : 0
  const [, refresh] = useState(0)
  useEffect(() => {
    if (!deadline || deadline <= Date.now()) return
    const timer = window.setTimeout(() => refresh(n => n + 1), deadline - Date.now())
    return () => window.clearTimeout(timer)
  }, [deadline])
  const status = step ? step + (/[.!?]$/.test(step) ? '' : '.') : ''
  if (!deadline) return <>{status}</>
  if (Date.now() >= deadline) return <>{status && status + ' '}Taking longer than usual.</>
  const time = new Date(deadline).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  return <>{status && status + ' '}Ready about {time}.</>
}
