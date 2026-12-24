import { useCallback, useEffect, useMemo, useRef } from 'react'
import type React from 'react'

// What a context-menu opener needs from its triggering event. A real
// React.MouseEvent satisfies it, and so does the synthetic point a touch
// long-press produces, so menus can be opened either way.
export interface MenuPoint {
  clientX: number
  clientY: number
  preventDefault(): void
  stopPropagation(): void
}

const LONG_PRESS_MS = 500
const MOVE_SLOP_PX = 10

/**
 * Touch/pen press handling for an item that also supports mouse:
 * - `isTouch()` says whether the press that produced the current click came
 *   from a finger or pen, so callers can open on a single tap there while
 *   keeping click-to-select / double-click-to-open for the mouse.
 * - Holding a finger still for LONG_PRESS_MS calls `onLongPress` (normally the
 *   same handler as right-click). The tap events that follow it are swallowed, and
 *   Chromium's own long-press `contextmenu` is merged into it so the menu opens
 *   once whichever arrives first. Mouse right-click passes through untouched.
 *
 * Spread `handlers` onto the element.
 */
export function usePress(onLongPress?: (p: MenuPoint) => void) {
  const cb = useRef(onLongPress)
  cb.current = onLongPress
  const st = useRef({ type: 'mouse', timer: 0, x: 0, y: 0, fired: false })

  const clear = () => {
    if (st.current.timer) { window.clearTimeout(st.current.timer); st.current.timer = 0 }
  }
  const fire = (x: number, y: number) => {
    clear()
    st.current.fired = true
    // Lifting the finger may still produce the mouse events and click of a
    // tap. By then the menu's backdrop is under the finger and would close
    // the menu at once, so drop them for this touch.
    swallowTapAftermath()
    cb.current?.({ clientX: x, clientY: y, preventDefault() {}, stopPropagation() {} })
  }

  useEffect(() => clear, [])

  const handlers = useMemo(() => ({
    onPointerDown(e: React.PointerEvent) {
      const s = st.current
      clear()
      s.type = e.pointerType
      s.fired = false
      s.x = e.clientX
      s.y = e.clientY
      if (e.pointerType !== 'mouse' && cb.current) {
        s.timer = window.setTimeout(() => fire(s.x, s.y), LONG_PRESS_MS)
      }
    },
    onPointerMove(e: React.PointerEvent) {
      const s = st.current
      if (s.timer && Math.hypot(e.clientX - s.x, e.clientY - s.y) > MOVE_SLOP_PX) clear()
    },
    // pointercancel also covers the browser taking over the touch to scroll
    onPointerUp: clear,
    onPointerCancel: clear,
    onContextMenuCapture(e: React.MouseEvent) {
      if (st.current.type === 'mouse') return
      e.preventDefault()
      e.stopPropagation()
      if (!st.current.fired && cb.current) fire(e.clientX, e.clientY)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [])

  const isTouch = useCallback(() => st.current.type !== 'mouse', [])
  return { handlers, isTouch }
}

const AFTERMATH_EVENTS = ['mousedown', 'mouseup', 'click', 'dblclick'] as const

// Window-level capture runs before React's root listener, so stopping the
// events here keeps them from any component. Lifted on the next press, or
// shortly after this finger comes up (the compat events follow at once).
export function swallowTapAftermath() {
  const block = (e: Event) => { e.preventDefault(); e.stopPropagation() }
  let liftTimer = 0
  const done = () => {
    window.clearTimeout(liftTimer)
    for (const t of AFTERMATH_EVENTS) window.removeEventListener(t, block, true)
    window.removeEventListener('pointerdown', done, true)
    window.removeEventListener('pointerup', onLift, true)
    window.removeEventListener('pointercancel', onLift, true)
  }
  const onLift = () => { liftTimer = window.setTimeout(done, 400) }
  for (const t of AFTERMATH_EVENTS) window.addEventListener(t, block, true)
  window.addEventListener('pointerdown', done, true)
  window.addEventListener('pointerup', onLift, true)
  window.addEventListener('pointercancel', onLift, true)
}

/** Hover that only a real mouse triggers: a finger tap would otherwise leave it stuck on. */
export function mouseHover(onEnter: () => void, onLeave: () => void) {
  return {
    onPointerEnter: (e: React.PointerEvent) => { if (e.pointerType === 'mouse') onEnter() },
    onPointerLeave: (e: React.PointerEvent) => { if (e.pointerType === 'mouse') onLeave() },
  }
}
