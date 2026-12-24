import { useEffect } from 'react'
import type { Editor } from '@tiptap/react'
import { useStore } from '../store/useStore'
import { entryRefIds, refreshMissingRefs } from './journalExtensions'

// Fills missingRef (read by the MissingRefs extension) with the file-chip ids
// whose entries are gone. Rechecked when the chips change while editing, when
// other content is loaded (contentKey; setContent emits no update event), and
// after any library change (refreshKey, which deletes bump).
export function useMissingRefs(editor: Editor | null, missingRef: React.MutableRefObject<Set<number>>, contentKey: unknown): void {
  const refreshKey = useStore(s => s.refreshKey)
  useEffect(() => {
    if (!editor) return
    let lastKey: string | null = null
    let cancelled = false
    const check = () => {
      const ids = entryRefIds(editor.getJSON())
      const key = ids.join(',')
      if (key === lastKey) return
      lastKey = key
      if (ids.length === 0) {
        if (missingRef.current.size) { missingRef.current = new Set(); refreshMissingRefs(editor) }
        return
      }
      window.api.entries.existingIds(ids).then(found => {
        if (cancelled) return
        const have = new Set(found)
        missingRef.current = new Set(ids.filter(id => !have.has(id)))
        refreshMissingRefs(editor)
      }).catch(() => {})
    }
    // After this render's setContent has run (effects are ordered, but be safe).
    const t = setTimeout(check, 0)
    editor.on('update', check)
    return () => { cancelled = true; clearTimeout(t); editor.off('update', check) }
  }, [editor, refreshKey, contentKey, missingRef])
}
