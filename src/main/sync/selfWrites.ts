import path from 'path'

// Files the app itself just put in the library. The folder watcher exists to
// notice files the *user* drops into files/; for the app's own writes (import
// copies, journal .txt mirrors, renames, restores) it would only re-read and
// re-hash each file after awaitWriteFinish settles, then discard it as a
// duplicate — or, if the entry was removed in between, resurrect it as a new
// "document". Writers note the path just before writing; the watcher ignores
// any noted path, so chokidar never even polls it.
//
// Entries expire: long enough to cover awaitWriteFinish (1s stability, 0.5s
// polling) plus a slow copy, short enough that a user later dropping a
// different file at the same path is still seen.
const TTL_MS = 60_000
const recent = new Map<string, number>()
let lastPrune = 0

const key = (p: string) => path.resolve(p)

export function noteSelfWrite(absPath: string): void {
  const now = Date.now()
  recent.set(key(absPath), now + TTL_MS)
  if (now - lastPrune > TTL_MS) {
    lastPrune = now
    for (const [k, until] of recent) if (until < now) recent.delete(k)
  }
}

export function isSelfWrite(absPath: string): boolean {
  const k = key(absPath)
  const until = recent.get(k)
  if (until == null) return false
  if (until < Date.now()) { recent.delete(k); return false }
  return true
}
