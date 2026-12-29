import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import type { ReportIssue, ReportTask } from '../shared/executiveReport'
import { labels } from './Progress'

export function Panel({ title, context, close, children }: {
  title: string
  context: string
  close: () => void
  children: ReactNode
}) {
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const panel = dialog.current!
    panel.showModal()
    return () => panel.close()
  }, [])
  useLayoutEffect(() => { dialog.current!.scrollTop = 0 }, [context])
  return <dialog ref={dialog} className="ex-panel" aria-labelledby={id}
    onKeyDown={event => {
      if (event.key !== 'Escape') return
      // A focused search input would otherwise consume Escape before the dialog can close.
      event.preventDefault()
      event.stopPropagation()
      close()
    }}
    onCancel={event => { event.preventDefault(); close() }}
    onClick={event => {
      if (event.target !== event.currentTarget) return
      const rect = event.currentTarget.getBoundingClientRect()
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close()
    }}>
    <div className="ex-panel-top">{context}<button aria-label="Close" onClick={close}>×</button></div>
    <h2 id={id} aria-live="polite">{title}</h2>
    {children}
  </dialog>
}

export function issueMatches(issue: ReportIssue, query: string) {
  return [issue.id, issue.key, issue.title].some(value => value.toLowerCase().includes(query))
}

export function taskMatches(task: ReportTask, query: string) {
  return issueMatches(task, query) || [task.owner, task.status, labels[task.bucket]].some(value => value?.toLowerCase().includes(query))
}

export function Badge({ task }: { task: ReportTask }) {
  return <span className="ex-badge" data-bucket={task.bucket} title={task.status}>{labels[task.bucket]}</span>
}

export function IssueLink({ issue }: { issue: ReportIssue }) {
  return <a href={issue.url} target="_blank" rel="noreferrer">Open {issue.key} in Jira</a>
}
