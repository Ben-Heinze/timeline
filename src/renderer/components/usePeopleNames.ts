import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store/useStore'
import type { NamedPerson } from './journalExtensions'

// The People list for name highlighting in journals. Returns a ref (read by
// the TipTap plugin at decoration time) and a version that changes whenever
// the list is reloaded, so editors know to re-highlight.
export function usePeopleNames(): { peopleRef: React.MutableRefObject<NamedPerson[]>; version: number } {
  const refreshKey = useStore(s => s.refreshKey)
  const peopleRef = useRef<NamedPerson[]>([])
  const [version, setVersion] = useState(0)
  useEffect(() => {
    let cancelled = false
    window.api.people.list().then(list => {
      if (cancelled) return
      peopleRef.current = list.map(p => ({ id: p.id, name: p.name, color: p.color }))
      setVersion(v => v + 1)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [refreshKey])
  return { peopleRef, version }
}
