import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { MobileFilm } from '../../src/tinsnips/review/MobileFilm'

function setup() {
  const accept = vi.fn()
  const sendBack = vi.fn()
  const toggle = vi.fn()
  const { container } = render(
    <MobileFilm title="Recorded check" identity="Sample" outcome="Ready" time={0} duration={9}
      seek={vi.fn()} paused toggle={toggle} accept={accept} sendBack={sendBack}>
      <video />
    </MobileFilm>,
  )
  const film = container.querySelector<HTMLElement>('.mobile-film')!
  Object.defineProperties(film, { clientWidth: { value: 300 }, setPointerCapture: { value: vi.fn() } })
  function pointer(type: string, x: number, y = 100, target: Element = film) {
    const event = new MouseEvent('pointer' + type, { bubbles: true, clientX: x, clientY: y })
    Object.assign(event, { isPrimary: true, pointerId: 1 })
    fireEvent(target, event)
  }
  return { accept, sendBack, toggle, pointer }
}

it('previews before release, cancels on reversal and routes both deliberate swipes', () => {
  const { accept, sendBack, pointer } = setup()
  pointer('down', 60)
  pointer('move', 210)
  expect(screen.getByRole('status')).toHaveTextContent('Release to Accept')
  expect(accept).not.toHaveBeenCalled()
  pointer('move', 62)
  expect(screen.queryByRole('status')).toBeNull()
  pointer('up', 62)
  expect(accept).not.toHaveBeenCalled()
  pointer('down', 60)
  pointer('move', 210)
  pointer('up', 210)
  pointer('up', 210)
  expect(accept).toHaveBeenCalledOnce()
  pointer('down', 210)
  pointer('move', 60)
  expect(screen.getByRole('status')).toHaveTextContent('Release to Send Back')
  pointer('up', 60)
  expect(sendBack).toHaveBeenCalledOnce()
})

it('leaves reading, selection, seeking, short and cancelled gestures undecided', () => {
  const { accept, sendBack, toggle, pointer } = setup()
  for (const [x, y] of [[50, 210], [160, 180], [95, 103]] as const) {
    pointer('down', 50)
    pointer('move', x, y)
    pointer('up', x, y)
  }
  pointer('down', 250)
  pointer('move', 60)
  pointer('cancel', 60)
  pointer('up', 60)
  for (const element of [screen.getByRole('slider'), screen.getByRole('button', { name: /Play/ })]) {
    pointer('down', 50, 100, element)
    pointer('move', 250)
    pointer('up', 250)
  }
  const selection = window.getSelection()!
  selection.selectAllChildren(screen.getByText('Ready'))
  try {
    pointer('down', 50)
    pointer('move', 250)
    pointer('up', 250)
  } finally {
    selection.removeAllRanges()
  }
  expect(accept).not.toHaveBeenCalled()
  expect(sendBack).not.toHaveBeenCalled()
  expect(toggle).not.toHaveBeenCalled()
})
