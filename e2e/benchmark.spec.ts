// Benchmarks: how the app performs with a lifelong-archive-sized library.
//
// Every number is written to test-results/metrics/benchmark.json with its
// budget. Overruns are gathered and asserted together by the last test.
import { test, expect } from '@playwright/test'
import {
  launchApp, prng, seed, sampleApi, timedApi, stats, recordMetric, recordFinding,
  Touch, centerOf, timelineLevel, gotoTab, filesCount, runSearch, ENTRY_TYPES,
  type AppHandle, type SeedEntry,
} from './suite-helpers'

const N = 50_000
const F = 'benchmark'

let h: AppHandle
let tagIds: number[] = []

test.describe.configure({ mode: 'serial' })
test.setTimeout(600_000)

// Overruns are collected rather than failing on the spot: the specs are serial
// (they share one big library), so a failure would skip every later measurement.
// The last test asserts the list is empty.
const overruns: string[] = []
function budget(name: string, value: number, limit: number, unit = 'ms') {
  recordMetric(F, { name, unit, value, budget: limit })
  if (!(value < limit)) overruns.push(`${name}: ${value.toFixed(1)}${unit} (budget ${limit}${unit})`)
}
function budgetStat(name: string, xs: number[], p95Limit: number) {
  const s = stats(xs)
  recordMetric(F, { name, unit: 'ms', stat: s, budget: p95Limit })
  if (!(s.p95 < p95Limit)) overruns.push(`${name}: p95 ${s.p95.toFixed(1)}ms, p50 ${s.p50.toFixed(1)}ms (budget p95 ${p95Limit}ms)`)
}

test('cold launch on an empty library', async () => {
  h = await launchApp()
  budget('cold launch → UI mounted (empty library)', h.launchMs, 8000)
})

test('insert throughput by entry type', async () => {
  const mk = (type: SeedEntry['type'], n: number): SeedEntry[] =>
    Array.from({ length: n }, (_, i) => ({ type, timestamp: Date.UTC(2010, 0, 1) + i * 3_600_000, title: `bench ${type} ${i}`, body: type === 'journal' ? 'bench body' : undefined }))
  const photos = await seed(h.win, [], mk('photo', 2000))
  const journals = await seed(h.win, [], mk('journal', 500))
  const photoRate = 2000 / (photos.ms / 1000), journalRate = 500 / (journals.ms / 1000)
  recordMetric(F, { name: 'insert rate: photo/video/audio/document', unit: 'entries/s', value: photoRate })
  recordMetric(F, { name: 'insert rate: journal (writes a file per entry)', unit: 'entries/s', value: journalRate })
  if (journalRate < photoRate / 5) recordFinding(F, {
    id: 'journal-insert-slow', severity: 'low', title: `Creating journal entries is ${Math.round(photoRate / journalRate)}× slower than other entries`,
    detail: `entries:create awaits syncJournalFile for each journal (≈${(1000 / journalRate).toFixed(1)}ms each vs ${(1000 / photoRate).toFixed(2)}ms). Fine interactively, but it is why e2e/timeline-perf.spec.ts's 8,000-journal seed overruns its 60s beforeAll timeout.`,
  })
  await timedApi(h.win, 'entries.delete', [...photos.entries, ...journals.entries].map(e => e.id))
})

test(`seed a ${N.toLocaleString()}-entry library`, async () => {
  const r = prng(99)
  const TAGS = ['family', 'travel', 'work', 'pets', 'beach', 'birthday', 'school', 'hiking', 'music', 'food']
  const groups = Array.from({ length: 40 }, (_, i) => ({ key: `g${i}`, name: `Group ${i}`, parentKey: i >= 10 ? `g${i % 10}` : undefined, tags: i % 7 === 0 ? ['travel'] : [] }))
  const lo = Date.UTC(1995, 0, 1), hi = Date.UTC(2026, 11, 1)
  const entries: SeedEntry[] = Array.from({ length: N }, (_, i) => {
    const type = r.chance(0.02) ? 'journal' : r.pick(ENTRY_TYPES.filter(t => t !== 'journal'))
    return {
      type, timestamp: lo + Math.floor(r.next() ** 0.6 * (hi - lo)),   // denser in recent years, like real libraries
      title: `IMG_${String(i).padStart(6, '0')} ${r.pick(['beach', 'dinner', 'hike', 'party', 'trip', 'garden'])}`,
      body: type === 'journal' ? 'a day to remember' : undefined,
      tags: TAGS.filter(() => r.chance(0.08)),
      groupKey: r.chance(0.3) ? `g${r.int(0, 39)}` : undefined,
    }
  })
  const s = await seed(h.win, groups, entries)
  tagIds = [...s.tagIds.values()]
  recordMetric(F, { name: `seed ${N.toLocaleString()} entries + tags + 40 groups`, unit: 'ms', value: s.ms })
})

test('relaunch with the large library', async () => {
  const dataDir = h.dataDir
  await h.close({ keepData: true })
  h = await launchApp({ dataDir })
  budget(`warm launch → UI mounted (${N.toLocaleString()} entries)`, h.launchMs, 8000)
  const t0 = performance.now()
  await h.win.waitForFunction(() => { const c = document.querySelector('canvas'); return !!c && c.width > 0 })
  await h.win.waitForTimeout(50)
  budget('launch → timeline canvas drawn', h.launchMs + (performance.now() - t0), 9000)
})

test('query latency (IPC round trip, 20 samples each)', async () => {
  const w = h.win
  const now = Date.now()
  const textF = { text: 'beach' }
  const tagF = { tagIds: tagIds.slice(0, 2) }
  const comboF = { text: 'trip', types: ['photo', 'video'], from: Date.UTC(2015, 0, 1), to: Date.UTC(2024, 0, 1), tagIds: tagIds.slice(0, 3) }
  const page = (extra: object) => ({ sortBy: 'date', sortDir: 'desc', limit: 300, offset: 0, ...extra })
  const cases: [string, string, unknown[], number][] = [
    ['count (all)', 'entries.listAllCount', [{}], 60],
    ['month headers (all)', 'entries.monthBuckets', [{ sortDir: 'desc' }], 150],
    ['page 1, date sort', 'entries.listAll', [page({})], 60],
    ['page at offset 25k, date sort', 'entries.listAll', [page({ offset: 25_000 })], 100],
    ['last page, date sort', 'entries.listAll', [page({ offset: N - 300 })], 120],
    ['page 1, title sort', 'entries.listAll', [page({ sortBy: 'title' })], 150],
    ['last page, title sort', 'entries.listAll', [page({ sortBy: 'title', offset: N - 300 })], 120],
    ['last page, type sort, ascending', 'entries.listAll', [page({ sortBy: 'type', sortDir: 'asc', offset: N - 300 })], 120],
    ['all ids in scope (Select → All)', 'entries.listAllIds', [{}], 150],
    ['page 1, tag sort', 'entries.listAll', [page({ sortBy: 'tag' })], 400],
    ['count, text filter', 'entries.listAllCount', [{ filters: textF }], 200],
    ['page 1, text filter', 'entries.listAll', [page({ filters: textF })], 200],
    ['month headers, text filter', 'entries.monthBuckets', [{ filters: textF, sortDir: 'desc' }], 250],
    ['count, tag filter', 'entries.listAllCount', [{ filters: tagF }], 200],
    ['page 1, tag filter', 'entries.listAll', [page({ filters: tagF })], 250],
    ['month headers, combined filter', 'entries.monthBuckets', [{ filters: comboF, sortDir: 'desc' }], 250],
    ['search count (bottom strip)', 'entries.searchCount', [textF], 200],
    ['search page (bottom strip)', 'entries.search', [textF, { limit: 100, offset: 0 }], 200],
    ['histogram: year, full extent', 'entries.histogram', [Date.UTC(1994, 0, 1), now, 'year'], 150],
    ['histogram: month view', 'entries.histogram', [Date.UTC(2024, 0, 1), Date.UTC(2025, 0, 1), 'month'], 60],
    ['histogram: day view', 'entries.histogram', [Date.UTC(2024, 5, 1), Date.UTC(2024, 6, 1), 'day'], 60],
    ['data extent', 'entries.extent', [], 40],
    ['group stats for a year', 'groups.statsForPeriod', [Date.UTC(2024, 0, 1), Date.UTC(2025, 0, 1)], 150],
    ['recently added strip', 'entries.recentlyAdded', [{ limit: 60 }], 100],
    ['day entries', 'entries.forPeriod', [Date.UTC(2024, 5, 1), Date.UTC(2024, 5, 2)], 40],
  ]
  for (const [name, method, args, p95] of cases) budgetStat(`query: ${name}`, await sampleApi(w, 20, method, ...args), p95)

  // Offset pagination cost grows with depth; flag it if the last page is much slower than the first
  const first = stats(await sampleApi(w, 10, 'entries.listAll', page({}))).p50
  const last = stats(await sampleApi(w, 10, 'entries.listAll', page({ offset: N - 300 }))).p50
  recordMetric(F, { name: 'deep-page slowdown (last page p50 / first page p50)', unit: '×', value: last / first })
  if (last / first > 5) recordFinding(F, {
    id: 'offset-pagination', severity: 'low', title: `Files paging slows with depth (${(last / first).toFixed(1)}× at the end of ${N.toLocaleString()})`,
    detail: `listAll uses LIMIT/OFFSET, so SQLite walks every earlier row: first page p50 ${first.toFixed(1)}ms, last page ${last.toFixed(1)}ms. Keyset pagination (WHERE timestamp < ? ) would make every page cost the same.`,
  })
})

test('concurrent load: 100 mixed queries in flight at once', async () => {
  const res = await h.win.evaluate(async (N) => {
    const api = (window as any).api
    const t0 = performance.now()
    const calls = Array.from({ length: 100 }, (_, i) => i % 3 === 0
      ? api.entries.listAllCount({})
      : i % 3 === 1 ? api.entries.listAll({ sortBy: 'date', sortDir: 'desc', limit: 300, offset: (i * 397) % (N - 300) })
      : api.entries.histogram(Date.UTC(1994, 0, 1), Date.now(), 'year'))
    const out = await Promise.all(calls)
    return { ms: performance.now() - t0, counts: out.filter((_, i) => i % 3 === 0) }
  }, N)
  budget('100 concurrent queries → all resolved', res.ms, 4000)
  expect(new Set(res.counts).size, 'concurrent count queries agree').toBe(1)
})

test('Files tab: open, scroll, filter, sort with the large library', async () => {
  const w = h.win
  let t0 = performance.now()
  // Click directly: gotoTab adds a fixed 400ms settle wait that isn't the app's time.
  await w.getByRole('button', { name: 'Files', exact: true }).first().click()
  await w.waitForSelector('[data-entry-id]')
  budget('Files tab → first items rendered', performance.now() - t0, 1500)
  await w.waitForFunction(() => document.querySelectorAll('[data-entry-id] img, [data-entry-id] div').length > 0)

  const dom = await w.evaluate(() => ({ items: document.querySelectorAll('[data-entry-id]').length, nodes: document.querySelectorAll('*').length }))
  recordMetric(F, { name: 'Files DOM size (virtualized)', unit: 'nodes', value: dom.nodes, note: `${dom.items} item elements for ${N} entries` })
  if (dom.items >= 600) overruns.push(`Files list not virtualized: ${dom.items} item elements`)

  // Smooth scroll for ~3s: measure frame gaps
  const frames = await w.evaluate(async () => {
    const el = [...document.querySelectorAll('div')].find(d => d.scrollHeight > d.clientHeight * 5 && getComputedStyle(d).overflowY === 'auto')!
    const gaps: number[] = []
    let last = performance.now()
    const end = last + 3000
    await new Promise<void>(resolve => {
      const step = (t: number) => {
        gaps.push(t - last); last = t
        el.scrollTop += 400
        if (t < end) requestAnimationFrame(step); else resolve()
      }
      requestAnimationFrame(step)
    })
    return gaps.slice(1)
  })
  const fs = stats(frames)
  recordMetric(F, { name: 'Files scroll: frame time', unit: 'ms', stat: fs, budget: 50 })
  const long = frames.filter(g => g > 50).length
  recordMetric(F, { name: 'Files scroll: frames over 50ms', unit: '%', value: (long / frames.length) * 100, note: `${long}/${frames.length}` })
  if (fs.p95 >= 50) overruns.push(`Files scroll p95 frame ${fs.p95.toFixed(1)}ms (budget 50ms)`)

  // Jump to the very bottom: how long until real items (not skeletons) show
  t0 = performance.now()
  await w.evaluate(() => { const el = [...document.querySelectorAll('div')].find(d => d.scrollHeight > d.clientHeight * 5 && getComputedStyle(d).overflowY === 'auto')!; el.scrollTop = el.scrollHeight })
  await w.waitForFunction(() => {
    const el = [...document.querySelectorAll('div')].find(d => d.scrollHeight > d.clientHeight * 5 && getComputedStyle(d).overflowY === 'auto')!
    const r = el.getBoundingClientRect()
    return [...el.querySelectorAll('[data-entry-id]')].some(c => { const b = c.getBoundingClientRect(); return b.top >= r.top && b.bottom <= r.bottom })
  })
  budget('Files: jump to end → items rendered', performance.now() - t0, 1000)

  t0 = performance.now()
  await runSearch(w, 'beach')
  await w.waitForFunction(() => [...document.querySelectorAll('span')].some(s => /^\d+ match(es)?$/.test(s.textContent ?? '')))
  budget('Files: apply text filter → count shown', performance.now() - t0, 1500)
  recordMetric(F, { name: 'Files: filter "beach" result', unit: 'matches', value: Number((await filesCount(w))?.split(' ')[0]) })

  t0 = performance.now()
  await w.locator('select:has(option[value="tag"])').selectOption('title')
  await w.waitForSelector('[data-entry-id]')
  await w.waitForTimeout(16)
  budget('Files: change sort (filtered) → items rendered', performance.now() - t0, 1500)
  await w.locator('button[title="Clear search filters"]').click()
  await w.locator('select:has(option[value="tag"])').selectOption('date')

  // Select-all fetches every id in scope
  const total = await w.evaluate(() => (window as any).api.entries.listAllCount({}))
  await w.getByRole('button', { name: /Select$/ }).click()
  t0 = performance.now()
  await w.getByRole('button', { name: 'All', exact: true }).click()
  await w.waitForFunction((n) => [...document.querySelectorAll('span')].some(s => s.textContent === `${n} selected`), total, { timeout: 30_000 })
  const selAll = performance.now() - t0
  budget(`Select → All (${N.toLocaleString()} entries)`, selAll, 2000)
  if (selAll > 2000) recordFinding(F, {
    id: 'select-all-slow', severity: 'low', title: `"Select all" takes ${(selAll / 1000).toFixed(1)}s on ${N.toLocaleString()} entries`,
    detail: 'SelectModeToggle\'s All button fetches every full Entry row over IPC just to read ids. Add an ids-only query.',
  })
  t0 = performance.now()
  await w.getByRole('button', { name: 'Clear', exact: true }).click()
  await w.waitForFunction(() => [...document.querySelectorAll('span')].some(s => s.textContent === '0 selected'))
  budget('Select → Clear (from all selected)', performance.now() - t0, 1000)
  await w.getByRole('button', { name: 'Done', exact: true }).click()
})

test('Timeline interactions with the large library', async () => {
  const w = h.win
  await gotoTab(w, 'Timeline')
  const settle = async () => w.evaluate(async () => {
    const c = document.querySelector('canvas') as HTMLCanvasElement
    let last = c.toDataURL(), quiet = performance.now()
    const t0 = performance.now()
    while (performance.now() - quiet < 150 && performance.now() - t0 < 8000) {
      await new Promise(r => setTimeout(r, 30))
      const now = c.toDataURL()
      if (now !== last) { last = now; quiet = performance.now() }
    }
  })
  let t0 = performance.now()
  await w.getByRole('button', { name: 'Year', exact: true }).click()
  await settle()
  budget('Timeline: Year view → canvas settled', performance.now() - t0 - 150, 1500)

  const t = await Touch.attach(w)
  const b = (await w.locator('canvas').first().boundingBox())!
  const x = b.x + 60 + (b.width - 60) * 0.85, y = b.y + b.height * 0.55
  t0 = performance.now()
  await t.tap(x, y)
  await settle()
  budget('Timeline: tap to drill into a year → settled', performance.now() - t0 - 450, 1500)
  if (await timelineLevel(w) !== 'month') overruns.push('Timeline tap did not drill into month view')

  const swipes: number[] = []
  for (let i = 0; i < 5; i++) {
    t0 = performance.now()
    await t.swipe(x, y, x - 300, y)
    await settle()
    swipes.push(performance.now() - t0 - 450)
  }
  budgetStat('Timeline: swipe to next year → settled', swipes, 1500)

  t0 = performance.now()
  await t.pinch(x - 200, y, 300, 80)
  await settle()
  budget('Timeline: pinch back to year view → settled', performance.now() - t0 - 550, 1500)

  // Year-view drag pan: frame times while dragging
  const fr = await w.evaluate(() => {
    const gaps: number[] = []
    let last = performance.now(), on = true
    const step = (t: number) => { gaps.push(t - last); last = t; if (on) requestAnimationFrame(step) }
    requestAnimationFrame(step)
    ;(window as any).__stopFrames = () => { on = false; return gaps.slice(1) }
  })
  void fr
  await w.mouse.move(x, y); await w.mouse.down()
  for (let i = 0; i < 40; i++) { await w.mouse.move(x - i * 10, y); await w.waitForTimeout(16) }
  await w.mouse.up()
  const gaps = await w.evaluate(() => (window as any).__stopFrames()) as number[]
  recordMetric(F, { name: 'Timeline drag-pan: frame time', unit: 'ms', stat: stats(gaps), budget: 50 })
  if (stats(gaps).p95 >= 50) overruns.push(`Timeline drag p95 frame ${stats(gaps).p95.toFixed(1)}ms (budget 50ms)`)
})

test('memory after exercising the large library', async () => {
  const renderer = await h.win.evaluate(() => (performance as any).memory?.usedJSHeapSize ?? 0)
  const main = await h.app.evaluate(() => process.memoryUsage())
  recordMetric(F, { name: 'renderer JS heap', unit: 'MB', value: renderer / 1e6, budget: 400 })
  recordMetric(F, { name: 'main process RSS', unit: 'MB', value: main.rss / 1e6, budget: 600 })
  recordMetric(F, { name: 'main process heap used', unit: 'MB', value: main.heapUsed / 1e6 })
  if (renderer / 1e6 >= 400) overruns.push(`renderer heap ${(renderer / 1e6).toFixed(0)}MB (budget 400MB)`)
  if (main.rss / 1e6 >= 600) overruns.push(`main RSS ${(main.rss / 1e6).toFixed(0)}MB (budget 600MB)`)
})

test('all performance budgets met', async () => {
  for (const o of overruns) console.log(`[over budget] ${o}`)
  expect(overruns, overruns.join('\n')).toEqual([])
})

test.afterAll(async () => { await h?.close() })
