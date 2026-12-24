import React from 'react'
import type { Entry, FileViewMode } from '../../shared/types'
import { VolumeBadgeDot } from './VolumeBadge'
import { usePress, type MenuPoint } from './usePress'
import { useStore } from '../store/useStore'

export const THUMB_SIZE: Record<Exclude<FileViewMode, 'list'>, number> = {
  small: 84, medium: 132, large: 200,
}

export const TYPE_COLORS: Record<string, string> = {
  photo: '#3b82f6', video: '#8b5cf6', audio: '#10b981', document: '#f59e0b', journal: '#ec4899',
}
export const TYPE_LABELS: Record<string, string> = {
  photo: 'PHO', video: 'VID', audio: 'AUD', document: 'DOC', journal: 'JNL',
}

export const Thumb = React.memo(function Thumb({ entry, size }: { entry: Entry; size: number }) {
  const src = entry.thumbnail_medium ?? entry.thumbnail_small ?? entry.thumbnail_large
  if (src) {
    return (
      <div style={{ position: 'relative', width: size, height: size, flexShrink: 0 }}>
        <img
          src={`timeline:///${src}`}
          style={{ width: size, height: size, objectFit: 'cover', display: 'block', borderRadius: 6, background: 'var(--bg-thumb)' }}
          draggable={false}
        />
        <VolumeBadgeDot volumeId={entry.volume_id} />
      </div>
    )
  }
  const badge = Math.round(size * 0.4)
  return (
    <div style={{
      position: 'relative', width: size, height: size, borderRadius: 6, background: 'var(--bg-thumb)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
    }}>
      <div style={{
        width: badge, height: badge, borderRadius: badge * 0.22,
        background: TYPE_COLORS[entry.type] ?? '#555',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontSize: Math.round(badge * 0.32), fontWeight: 700, color: '#fff', letterSpacing: 0.5,
      }}>
        {TYPE_LABELS[entry.type] ?? '?'}
      </div>
      <VolumeBadgeDot volumeId={entry.volume_id} />
    </div>
  )
})

// Handlers are entry-aware and stable across renders so the memoized items below
// only re-render when their own `selected` flag flips — not on every selection
// change in a large list. See FileBrowser/FilesView for the stable callbacks.
export interface RowCommonProps {
  entry: Entry
  selected: boolean
  onSelect: (e: React.MouseEvent, entry: Entry) => void
  onActivate: (entry: Entry) => void
  onContextMenu?: (e: MenuPoint, entry: Entry) => void
}

// Mouse: click selects, double-click opens, right-click menu.
// Touch/pen: tap opens, long-press menu.
// Select mode (either input): tap/click toggles the item in the selection and
// never opens it; the menu still opens, and acts on the whole selection.
function useItemPress({ entry, onSelect, onActivate, onContextMenu }: RowCommonProps) {
  const { handlers, isTouch } = usePress(onContextMenu ? p => onContextMenu(p, entry) : undefined)
  const selectMode = useStore(s => s.selectMode)
  const toggleSelected = useStore(s => s.toggleSelected)
  return {
    ...handlers,
    onClick: (e: React.MouseEvent) => {
      if (selectMode) { toggleSelected(entry.id); return }
      onSelect(e, entry)
      if (isTouch()) onActivate(entry)
    },
    onDoubleClick: () => { if (!selectMode && !isTouch()) onActivate(entry) },
    onContextMenu: onContextMenu ? (e: React.MouseEvent) => onContextMenu(e, entry) : undefined,
  }
}

/**
 * Toolbar toggle for select mode. Off: a "Select" button. On: how many are
 * selected, plus Select all (when the view can supply its ids), Clear and Done.
 */
export function SelectModeToggle({ allIds }: { allIds?: () => number[] | Promise<number[]> }) {
  const selectMode = useStore(s => s.selectMode)
  const setSelectMode = useStore(s => s.setSelectMode)
  const count = useStore(s => s.selectedIds.size)
  const setSelection = useStore(s => s.setSelection)
  if (!selectMode) {
    return (
      <button onClick={() => setSelectMode(true)} title="Select several items" style={selectBtn(false)}>
        ☑ Select
      </button>
    )
  }
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      <span style={{ fontSize: 12, color: 'var(--text-2)', minWidth: 70 }}>{count} selected</span>
      {allIds && (
        <button
          onClick={async () => { const ids = await allIds(); setSelection(new Set(ids), ids[ids.length - 1] ?? null) }}
          style={selectBtn(false)}
        >All</button>
      )}
      <button onClick={() => setSelection(new Set(), null)} disabled={count === 0} style={selectBtn(false)}>Clear</button>
      <button onClick={() => setSelectMode(false)} style={selectBtn(true)}>Done</button>
    </span>
  )
}

// Bigger than toolBtn: this toggle exists for fingers
const selectBtn = (active: boolean): React.CSSProperties => ({
  ...toolBtn(active),
  height: 30, padding: '0 12px', fontSize: 13,
  background: active ? 'var(--accent)' : 'none',
  color: active ? 'var(--accent-fg)' : 'var(--text-2)',
})

export const GridCell = React.memo(function GridCell({ size, ...props }: RowCommonProps & { size: number }) {
  const { entry, selected } = props
  const press = useItemPress(props)
  return (
    <div
      data-entry-id={entry.id}
      data-selected={selected ? '1' : '0'}
      {...press}
      style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6,
        width: size + 20, padding: 8, borderRadius: 8,
        background: selected ? 'var(--bg-entry-sel)' : 'transparent',
        outline: selected ? '2px solid var(--accent)' : '2px solid transparent',
        cursor: 'pointer', userSelect: 'none',
      }}
    >
      <Thumb entry={entry} size={size} />
      <div style={{
        fontSize: 12, color: 'var(--text)', maxWidth: size + 12,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'center',
      }}>
        {entry.title ?? entry.type}
      </div>
      <div style={{ fontSize: 10, color: 'var(--text-3)' }}>
        {new Date(entry.timestamp).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
      </div>
    </div>
  )
})

export const ListRow = React.memo(function ListRow(props: RowCommonProps) {
  const { entry, selected } = props
  const press = useItemPress(props)
  return (
    <div
      data-entry-id={entry.id}
      data-selected={selected ? '1' : '0'}
      {...press}
      style={{
        display: 'grid',
        gridTemplateColumns: '32px 1fr 90px 180px',
        alignItems: 'center', gap: 12,
        padding: '5px 14px',
        background: selected ? 'var(--bg-entry-sel)' : 'transparent',
        borderLeft: selected ? '3px solid var(--accent)' : '3px solid transparent',
        cursor: 'pointer', userSelect: 'none',
        fontSize: 13,
      }}
    >
      <Thumb entry={entry} size={26} />
      <span style={{
        color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>
        {entry.title ?? entry.file_path ?? entry.type}
      </span>
      <span style={{
        fontSize: 10, fontWeight: 700, letterSpacing: 0.6, textTransform: 'uppercase',
        color: '#fff', background: TYPE_COLORS[entry.type] ?? '#555',
        borderRadius: 3, padding: '2px 6px', justifySelf: 'start',
      }}>
        {entry.type}
      </span>
      <span style={{ color: 'var(--text-3)', fontSize: 12 }}>
        {new Date(entry.timestamp).toLocaleString('en-US', {
          month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit',
        })}
      </span>
    </div>
  )
})

export function iconFor(m: FileViewMode): React.ReactNode {
  if (m === 'list') return <span style={{ letterSpacing: 1 }}>≡</span>
  if (m === 'small') return <IconGrid n={3} />
  if (m === 'medium') return <IconGrid n={2} />
  return <IconGrid n={1} />
}

export function IconGrid({ n }: { n: 1 | 2 | 3 }) {
  const cells = n * n
  return (
    <span style={{
      display: 'inline-grid', gridTemplateColumns: `repeat(${n}, 1fr)`, gap: 1.5,
      width: 12, height: 12, verticalAlign: 'middle',
    }}>
      {Array.from({ length: cells }).map((_, i) => (
        <span key={i} style={{ background: 'currentColor', borderRadius: 1 }} />
      ))}
    </span>
  )
}

export const toolBtn = (active: boolean): React.CSSProperties => ({
  background: active ? 'var(--text)' : 'none',
  color: active ? 'var(--bg-app)' : 'var(--text-2)',
  border: active ? 'none' : '1px solid var(--border)',
  borderRadius: 5, padding: '3px 8px',
  fontSize: 12, cursor: 'pointer', lineHeight: 1,
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  height: 24, minWidth: 26,
})
