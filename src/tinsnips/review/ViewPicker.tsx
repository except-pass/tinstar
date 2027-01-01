import { useRef, useState } from 'react'
import { ProtoIcon } from './icons'
import { grouping, sorting, type View } from './queueViewModel'

const names = { topics: 'Topics', nested: 'Init. → Epic', initiative: 'Initiative', epic: 'Epic', none: 'Ungrouped' }
const summary = {
  touched: ['Oldest touch', 'Last touched'], created: ['Oldest created', 'Newly created'],
  ready: ['Longest wait', 'Shortest wait'], priority: ['High priority', 'Low priority'],
}
const orders = { touched: ['Oldest', 'Newest'], created: ['Oldest', 'Newest'], ready: ['Longest', 'Shortest'], priority: ['Highest', 'Lowest'] }

export function ViewPicker({ view, apply }: { view: View; apply: (value: View) => void }) {
  const [draft, setDraft] = useState(view)
  const sheet = useRef<HTMLDialogElement>(null)
  const opener = useRef<HTMLButtonElement>(null)
  const index = Number(view.reverse)
  const close = () => {
    sheet.current?.close()
    opener.current?.focus({ preventScroll: true })
  }
  return <>
    <button type="button" className="view-summary" ref={opener} aria-haspopup="dialog"
      aria-label={['Queue view', grouping[view.group], sorting[view.sort], orders[view.sort][index] + ' first'].join(', ')}
      onClick={() => { setDraft(view); sheet.current?.showModal() }}>
      <ProtoIcon id="sliders" />{names[view.group]}<i>·</i>{summary[view.sort][index]}
    </button>
    <dialog ref={sheet} aria-label="Queue view" className="view-picker" onCancel={close}
      onClick={e => {
        const rect = e.currentTarget.getBoundingClientRect()
        if (e.target === e.currentTarget && (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom)) close()
      }}>
      <div className="flex"><h2 className="grow">Queue view</h2><button type="button" onClick={close}>Cancel</button></div>
      <h3>Group by</h3>
      <div className="opts">{(Object.keys(grouping) as View['group'][]).map(group =>
        <button key={group} type="button" aria-pressed={draft.group === group}
          onClick={() => setDraft({ ...draft, group })}>{grouping[group]}</button>)}</div>
      <h3>Sort by</h3>
      <div className="opts">{(Object.keys(sorting) as View['sort'][]).map(sort =>
        <button key={sort} type="button" aria-pressed={draft.sort === sort}
          onClick={() => setDraft({ ...draft, sort, reverse: false })}>{sorting[sort]}</button>)}</div>
      <h3>Order</h3>
      <div className="opts order">{orders[draft.sort].map((name, i) =>
        <button key={i} type="button" aria-pressed={draft.reverse === Boolean(i)}
          onClick={() => setDraft({ ...draft, reverse: Boolean(i) })}>{name} first</button>)}</div>
      <button type="button" className="primary" onClick={() => { apply(draft); close() }}>Apply view</button>
    </dialog>
  </>
}
