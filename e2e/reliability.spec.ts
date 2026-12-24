// Reliability: races, repeated actions, restarts, and data integrity.
//
// Each test launches its own app so a failure in one can't poison another.
// Console errors and uncaught exceptions are collected per test and must be empty.
import { test, expect } from '@playwright/test'
import fs from 'fs'
import path from 'path'
import {
  launchApp, seed, recordMetric, recordFinding, reload, gotoTab, filesCount, runSearch, APP_DIR,
  Touch, timelineLevel, type AppHandle, type SeedEntry,
} from './suite-helpers'

const F = 'reliability'
let h: AppHandle
let errors: string[] = []

test.beforeEach(async () => {
  h = await launchApp()
  errors = []
  h.win.on('pageerror', e => errors.push(`pageerror: ${e.message}`))
  h.win.on('console', m => { if (m.type() === 'error') errors.push(`console.error: ${m.text()}`) })
})
test.afterEach(async () => {
  // Benign noise from the environment rather than the app
  const real = errors.filter(e => !/Autofill|DevTools|net::ERR_INTERNET_DISCONNECTED|nominatim/i.test(e))
  if (real.length) recordFinding(F, { id: `console-${test.info().title}`, severity: 'low', title: `Console errors during "${test.info().title}"`, detail: real.slice(0, 5).join('\n') })
  expect.soft(real, 'no console errors / uncaught exceptions').toEqual([])
  await h?.close()
})

const api = <T>(method: string, ...args: unknown[]) => h.win.evaluate(async ({ method, args }) => {
  const [ns, fn] = method.split('.')
  return (window as any).api[ns][fn](...args)
}, { method, args }) as Promise<T>

const journals = (n: number, tag: string): SeedEntry[] =>
  Array.from({ length: n }, (_, i) => ({ type: 'journal', timestamp: Date.UTC(2023, 0, 1 + i), title: `${tag} ${i}`, body: `${tag} body ${i}` }))

async function allEntries() {
  return api<{ id: number; type: string; title: string | null; file_path: string | null }[]>('entries.listAll', { sortBy: 'date', sortDir: 'desc' })
}

// ── Data integrity ──────────────────────────────────────────────────────────

test('deleting journals soon after creating them leaves no ghost entries', async () => {
  test.setTimeout(180_000)
  // The watcher ingests a new file ~1–1.5s after it was written (awaitWriteFinish).
  // Deleting inside that window, with enough files that trashing them takes a
  // while, is what a real "import then undo" or bulk clean-up looks like.
  const left: { type: string; title: string | null }[] = []
  for (const [delay, n] of [[0, 40], [800, 300], [1500, 300]] as const) {
    const tag = `ghost-probe-${delay}`
    const s = await seed(h.win, [], journals(n, tag))
    await h.win.waitForTimeout(delay)
    await api('entries.delete', s.entries.map(e => e.id))
    await h.win.waitForTimeout(6000)
    const ghosts = (await allEntries()).filter(e => (e.title ?? '').startsWith(tag) || (e.file_path ?? '').includes(tag))
    recordMetric(F, { name: `ghost entries: ${n} journals deleted ${delay}ms after creation`, unit: 'entries', value: ghosts.length })
    left.push(...ghosts)
  }
  if (left.length) recordFinding(F, {
    id: 'ghost-journals', severity: 'high', title: `Deleted journal entries come back as .txt documents (${left.length} of 640 in the probe)`,
    detail: `entries:delete removes the DB rows first, then trashes each exported .txt one by one. The chokidar watcher on library/files fires ~1s after each export was written; its dedupe looks up content_hash, which no longer exists, so it re-imports the file as a new "document" entry (e.g. "${left[0].title}"). The same window exists for any copy-mode import deleted within ~1–2s. Fix: trash files before deleting rows, or have the watcher ignore library/files/Journal and paths the app itself just wrote/removed.`,
  })
  expect(left.map(e => `${e.type}: ${e.title}`), 'no deleted entry resurrected').toEqual([])
})

test('deleted entries stay deleted after a library Sync', async () => {
  test.setTimeout(90_000)
  const s = await seed(h.win, [], journals(10, 'sync-probe'))
  await h.win.waitForTimeout(2500)  // let the watcher see (and dedupe) the exports first
  await api('entries.delete', s.entries.map(e => e.id))
  await h.win.waitForTimeout(2500)
  await api('sync.run')
  await h.win.waitForFunction(async () => !(await (window as any).api.sync.isSyncing()), undefined, { timeout: 30_000, polling: 250 })
  await h.win.waitForTimeout(2500)
  const left = (await allEntries()).filter(e => (e.title ?? '').startsWith('sync-probe') || (e.file_path ?? '').includes('sync-probe'))
  // Files that couldn't be trashed stay in library/files and a Sync rescan re-imports them
  const remaining = fs.existsSync(path.join(h.dataDir, 'library', 'files')) ? walk(path.join(h.dataDir, 'library', 'files')).filter(p => p.includes('sync-probe')) : []
  recordMetric(F, { name: 'files left on disk after deleting 10 journals', unit: 'files', value: remaining.length })
  if (left.length) recordFinding(F, {
    id: 'sync-resurrects', severity: 'high', title: `Sync re-imports deleted entries (${left.length}/10)`,
    detail: `${remaining.length} exported files were still in library/files after delete (shell.trashItem failed or was skipped), and Sync's rescan imported them as new documents.`,
  })
  expect(left.map(e => e.title)).toEqual([])
})

test('SQLite integrity and foreign keys after heavy mutation', async () => {
  test.setTimeout(120_000)
  const groups = [{ key: 'a', name: 'A' }, { key: 'b', name: 'B', parentKey: 'a' }]
  const entries: SeedEntry[] = Array.from({ length: 2000 }, (_, i) => ({ type: 'photo', timestamp: Date.UTC(2020, 0, 1) + i * 3_600_000, title: `m ${i}`, tags: i % 3 ? ['x'] : ['y', 'z'], groupKey: i % 2 ? 'b' : 'a' }))
  const s = await seed(h.win, groups, entries)
  const ids = s.entries.map(e => e.id)
  // Mutate concurrently: tags, group moves, date changes, deletes, group delete
  await h.win.evaluate(async (ids) => {
    const api = (window as any).api
    await Promise.all([
      api.tags.addToEntries(ids.slice(0, 500), ['bulk']),
      api.groups.assignEntries(null, ids.slice(500, 800)),
      api.entries.delete(ids.slice(800, 1000)),
      ...ids.slice(1000, 1100).map((id: number) => api.entries.update(id, { title: `renamed ${id}` })),
      api.tags.addToEntries(ids.slice(0, 500), ['bulk']),   // duplicate on purpose
    ])
  }, ids)
  await api('groups.delete', s.groups.get('b')!.id)
  const dbPath = findFile(h.dataDir, 'timeline.db')
  expect(dbPath, 'library database exists').toBeTruthy()
  const res = await h.app.evaluate(({}, [dbPath, appDir]) => {
    // Resolve from the app dir: the main bundle externalizes better-sqlite3
    const req = (process as any).mainModule.require('module').createRequire(appDir + '/package.json')
    const Database = req('better-sqlite3')
    const db = new Database(dbPath, { readonly: true })
    const out = {
      integrity: db.pragma('integrity_check', { simple: true }),
      fk: db.pragma('foreign_key_check').length,
      fkOn: db.pragma('foreign_keys', { simple: true }),
      orphanEntryTags: db.prepare('SELECT COUNT(*) c FROM entry_tags WHERE entry_id NOT IN (SELECT id FROM entries)').get().c,
      orphanGroupRefs: db.prepare('SELECT COUNT(*) c FROM entries WHERE group_id IS NOT NULL AND group_id NOT IN (SELECT id FROM groups)').get().c,
      dupEntryTags: db.prepare('SELECT COUNT(*) c FROM (SELECT entry_id, tag_id FROM entry_tags GROUP BY 1,2 HAVING COUNT(*) > 1)').get().c,
      journalMode: db.pragma('journal_mode', { simple: true }),
    }
    db.close()
    return out
  }, [dbPath!, APP_DIR] as const)
  recordMetric(F, { name: 'SQLite journal mode', unit: res.journalMode, value: 0 })
  expect.soft(res.integrity, 'PRAGMA integrity_check').toBe('ok')
  expect.soft(res.fk, 'foreign_key_check violations').toBe(0)
  expect.soft(res.orphanEntryTags, 'entry_tags rows for deleted entries').toBe(0)
  expect.soft(res.orphanGroupRefs, 'entries pointing at a deleted group').toBe(0)
  expect.soft(res.dupEntryTags, 'duplicate entry/tag pairs').toBe(0)
  if (res.orphanGroupRefs || res.orphanEntryTags) recordFinding(F, { id: 'orphans', severity: 'medium', title: 'Orphaned rows after deletes', detail: JSON.stringify(res) })
  const bulk = await api<number>('entries.listAllCount', { filters: { tagIds: [(await api<{ id: number; name: string }[]>('tags.list')).find(t => t.name === 'bulk')!.id] } })
  expect.soft(bulk, 'tag added twice concurrently counted once per entry').toBe(500)
})

test('data and settings survive a restart', async () => {
  const s = await seed(h.win, [{ key: 'g', name: 'Persisted group' }], [{ type: 'photo', timestamp: Date.UTC(2021, 4, 5), title: 'persisted entry', tags: ['keep'], groupKey: 'g' }])
  await api('settings.set', { histogramHeight: 333 })
  const dataDir = h.dataDir
  await h.close({ keepData: true })
  h = await launchApp({ dataDir })
  h.win.on('pageerror', e => errors.push(`pageerror: ${e.message}`))
  const got = await api<{ title: string; group_id: number }>('entries.get', s.entries[0].id)
  expect(got?.title).toBe('persisted entry')
  expect(got?.group_id).toBe(s.groups.get('g')!.id)
  expect((await api<{ name: string }[]>('tags.forEntry', s.entries[0].id)).map(t => t.name)).toEqual(['keep'])
  expect((await api<{ histogramHeight: number }>('settings.get')).histogramHeight).toBe(333)
})

test('the folder watcher imports files the user adds, and skips the app\'s own writes', async () => {
  await h.win.evaluate(() => {
    const w = window as any
    w.__watcherIngests = 0
    w.api.sync.onWatcherIngest(() => { w.__watcherIngests++ })
  })
  // The app's own writes: 30 journals, each exporting a .txt into files/.
  await seed(h.win, [], Array.from({ length: 30 }, (_, i) => ({ type: 'journal' as const, timestamp: Date.UTC(2022, 0, 1 + i), title: `own write ${i}`, body: `body ${i}` })))
  await h.win.waitForTimeout(3000)   // past awaitWriteFinish
  expect(await h.win.evaluate(() => (window as any).__watcherIngests), 'watcher runs for app-written files').toBe(0)
  // A file the user drops into the library by hand.
  const filesDir = path.join(path.dirname(findFile(h.dataDir, 'timeline.db')!), 'files')
  fs.mkdirSync(path.join(filesDir, 'dropped'), { recursive: true })
  fs.writeFileSync(path.join(filesDir, 'dropped', 'user-note.txt'), 'dropped by hand')
  await expect.poll(async () => (await api<{ title: string }[]>('entries.listAll', { filters: { text: 'user-note' }, sortBy: 'date', sortDir: 'desc' })).length, { timeout: 15_000 }).toBe(1)
  expect(await h.win.evaluate(() => (window as any).__watcherIngests)).toBe(1)
})

test('upgrading a library backfills searchable journal text', async () => {
  await seed(h.win, [], [
    { type: 'journal', timestamp: Date.UTC(2020, 1, 2), title: 'old diary', body: 'zephyrine morning' },
    { type: 'photo', timestamp: Date.UTC(2020, 1, 3), title: 'a photo' },
  ])
  // Make the library look like one from before the plain_text column existed.
  const dbPath = findFile(h.dataDir, 'timeline.db')!
  await h.app.evaluate(({}, [dbPath, appDir]) => {
    const req = (process as any).mainModule.require('module').createRequire(appDir + '/package.json')
    const db = new (req('better-sqlite3'))(dbPath)
    db.exec('ALTER TABLE entries DROP COLUMN plain_text')
    db.close()
  }, [dbPath, APP_DIR] as const)
  const dataDir = h.dataDir
  await h.close({ keepData: true })
  h = await launchApp({ dataDir })
  h.win.on('pageerror', e => errors.push(`pageerror: ${e.message}`))
  const count = (text: string) => api<number>('entries.listAllCount', { filters: { text } })
  expect(await count('zephyrine'), 'journal body found after upgrade').toBe(1)
  expect(await count('paragraph'), 'JSON structure not searchable').toBe(0)
  expect(await count('a photo')).toBe(1)
})

// ── UI races ────────────────────────────────────────────────────────────────

test('rapidly changing the search filter on Files settles on the last query', async () => {
  const words = ['amber', 'basalt', 'cobalt', 'dune', 'ember']
  await seed(h.win, [], Array.from({ length: 1500 }, (_, i) => ({ type: 'photo', timestamp: Date.UTC(2015, 0, 1) + i * 86_400_000, title: `${words[i % 5]} ${i}` })))
  await reload(h.win)
  await gotoTab(h.win, 'Files')
  const s = h.win.locator('input[placeholder="Search…"]')
  // Fire queries without waiting for results: older responses must not win
  for (let round = 0; round < 3; round++) for (const w of [...words, 'basalt 1']) { await s.fill(w); await s.press('Enter') }
  await h.win.waitForTimeout(1500)
  const want = await api<number>('entries.listAllCount', { filters: { text: 'basalt 1' } })
  expect(await filesCount(h.win)).toBe(`${want} ${want === 1 ? 'match' : 'matches'}`)
  const titles = await h.win.locator('[data-entry-id]').allTextContents()
  expect(titles.length).toBeGreaterThan(0)
  expect(titles.every(t => t.includes('basalt 1')), 'every visible item matches the final filter').toBe(true)
})

test('rapid sort changes leave the list in the order the API returns', async () => {
  await seed(h.win, [], Array.from({ length: 800 }, (_, i) => ({ type: (['photo', 'video', 'audio'] as const)[i % 3], timestamp: Date.UTC(2018, 0, 1) + ((i * 7919) % 800) * 86_400_000, title: `t${(i * 31) % 800}` })))
  await reload(h.win)
  await gotoTab(h.win, 'Files')
  await h.win.getByRole('button', { name: '≡' }).click().catch(() => {})   // list view if available
  const sel = h.win.locator('select:has(option[value="tag"])')
  for (const v of ['title', 'type', 'date', 'tag', 'title', 'type', 'title']) await sel.selectOption(v)
  await h.win.waitForTimeout(1200)
  // Main list only (skip the "Recently Added" strip above it), in on-screen order
  const shown = await h.win.evaluate(() => {
    // the tallest scroller holding entries (the strip scrolls sideways and is short)
    const list = [...document.querySelectorAll('div')].filter(d => getComputedStyle(d).overflowY === 'auto' && d.querySelector('[data-entry-id]')).sort((a, b) => b.scrollHeight - a.scrollHeight)[0]
    return [...list.querySelectorAll<HTMLElement>('[data-entry-id]')]
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top || a.getBoundingClientRect().left - b.getBoundingClientRect().left)
      .slice(0, 40).map(e => Number(e.dataset.entryId))
  })
  const want = (await api<{ id: number }[]>('entries.listAll', { sortBy: 'title', sortDir: 'desc', limit: 40, offset: 0 })).map(e => e.id)
  expect(shown.length, 'enough items on screen to compare').toBeGreaterThan(10)
  expect(shown, 'on-screen order matches the API').toEqual(want.slice(0, shown.length))
})

test('opening and closing an entry 40 times does not leak DOM or heap', async () => {
  await seed(h.win, [], Array.from({ length: 50 }, (_, i) => ({ type: 'photo', timestamp: Date.UTC(2022, 0, 1 + i), title: `leak ${i}` })))
  await reload(h.win)
  await gotoTab(h.win, 'Files')
  const cell = h.win.locator('[data-entry-id]').last()
  const measure = () => h.win.evaluate(() => ({ nodes: document.querySelectorAll('*').length, heap: (performance as any).memory.usedJSHeapSize }))
  await cell.dblclick(); await h.win.keyboard.press('Escape')
  await h.win.waitForTimeout(300)
  const before = await measure()
  for (let i = 0; i < 40; i++) {
    await cell.dblclick()
    await h.win.waitForSelector('button[title="Change date"]')
    await h.win.keyboard.press('Escape')
    await h.win.waitForSelector('button[title="Change date"]', { state: 'detached' })
  }
  await h.win.evaluate(() => (window as any).gc?.())
  await h.win.waitForTimeout(500)
  const after = await measure()
  recordMetric(F, { name: 'DOM nodes after 40 open/close (delta)', unit: 'nodes', value: after.nodes - before.nodes })
  recordMetric(F, { name: 'JS heap after 40 open/close (delta)', unit: 'MB', value: (after.heap - before.heap) / 1e6 })
  expect.soft(after.nodes - before.nodes, 'DOM node growth').toBeLessThan(50)
  expect.soft((after.heap - before.heap) / 1e6, 'heap growth MB').toBeLessThan(20)
})

test('60 random timeline gestures never wedge the canvas', async () => {
  test.setTimeout(120_000)
  await seed(h.win, [], Array.from({ length: 3000 }, (_, i) => ({ type: 'photo', timestamp: Date.UTC(2005, 0, 1) + i * 2 * 86_400_000, title: `g${i}` })))
  await reload(h.win)
  const t = await Touch.attach(h.win)
  const b = (await h.win.locator('canvas').first().boundingBox())!
  const cx = b.x + 60 + (b.width - 60) / 2, cy = b.y + b.height * 0.55
  let seed32 = 42
  const rnd = () => { seed32 = (seed32 * 1664525 + 1013904223) >>> 0; return seed32 / 2 ** 32 }
  for (let i = 0; i < 60; i++) {
    const r = rnd()
    if (r < 0.25) await t.tap(cx + (rnd() - 0.5) * b.width * 0.8, cy)
    else if (r < 0.5) await t.swipe(cx, cy, cx + (rnd() - 0.5) * 600, cy)
    else if (r < 0.65) await t.pinch(cx, cy, 80, 320)
    else if (r < 0.8) await t.pinch(cx, cy, 320, 80)
    else if (r < 0.9) { await h.win.mouse.move(cx, cy); await h.win.mouse.wheel(0, rnd() > 0.5 ? 120 : -120); await h.win.waitForTimeout(100) }
    else { await h.win.mouse.move(cx, cy); await h.win.mouse.down(); await h.win.mouse.move(cx - 200, cy, { steps: 6 }); await h.win.mouse.up() }
  }
  // Still responsive and consistent: Year resets, a tap drills in
  await h.win.getByRole('button', { name: 'Year', exact: true }).click()
  await h.win.waitForTimeout(400)
  expect(await timelineLevel(h.win)).toBe('year')
  await t.tap(cx, cy)
  expect(await timelineLevel(h.win)).toBe('month')
  // No entry modal, menu or range selection left stuck open by a gesture
  expect(await h.win.locator('button[title="Change date"]').count()).toBe(0)
})

test('many concurrent reads during a bulk write stay consistent', async () => {
  test.setTimeout(90_000)
  const s = await seed(h.win, [], Array.from({ length: 3000 }, (_, i) => ({ type: 'photo', timestamp: Date.UTC(2019, 0, 1) + i * 3_600_000, title: `c${i}` })))
  const res = await h.win.evaluate(async (ids) => {
    const api = (window as any).api
    const write = api.tags.addToEntries(ids, ['concurrent'])
    const reads = Array.from({ length: 60 }, () => api.entries.listAllCount({}))
    const counts = await Promise.all(reads)
    await write
    return { counts: [...new Set(counts)], errors: 0 }
  }, s.entries.map(e => e.id))
  expect(res.counts, 'total count is stable while tags are being written').toEqual([3000])
})

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)])
}
function findFile(dir: string, name: string): string | null {
  for (const p of walk(dir)) if (path.basename(p) === name) return p
  return null
}
