// Accuracy: do the library's queries return exactly the right entries?
//
// Seeds a deterministic corpus (types, tags, nested groups with their own tags,
// journal bodies, DST / midnight / year-boundary timestamps), then checks the
// Files-view queries, search, and the timeline histogram against ground truth
// computed independently here. Mismatches are collected with expect.soft so one
// run reports every inaccuracy, and the overall accuracy rate is recorded.
import { test, expect } from '@playwright/test'
import {
  launchApp, prng, seed, recordMetric, recordFinding, ENTRY_TYPES,
  type AppHandle, type Seeded, type SeedEntry, type SeedGroup, type EntryType,
} from './suite-helpers'

// Mountain Time: has DST, and is the developer's own zone
const TZ = 'America/Denver'
const N = 3000
const WORDS = ['harbor', 'lantern', 'meadow', 'granite', 'orchid', 'falcon', 'ember', 'willow', 'canyon', 'summit', 'brook', 'cedar']
const TAGS = ['family', 'travel', 'work', 'pets', 'beach', 'birthday', 'school', 'hiking']

let h: AppHandle
let S: Seeded
let localParts: Map<number, { y: number; m: number; d: number }>  // entry id → local calendar date

const tally = { checks: 0, failures: 0 }
function softEq(actual: unknown, expected: unknown, label: string) {
  tally.checks++
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) tally.failures++
  expect.soft(actual, label).toEqual(expected)
  return ok
}

function buildCorpus(): { groups: SeedGroup[]; entries: SeedEntry[] } {
  const r = prng(20261223)
  const groups: SeedGroup[] = [
    { key: 'trips', name: 'Trips', tags: ['travel'] },
    { key: 'trips-jp', name: 'Japan 2023', parentKey: 'trips' },
    { key: 'trips-it', name: 'Italy', parentKey: 'trips', tags: ['beach'] },
    { key: 'home', name: 'Home life' },
    { key: 'home-garden', name: 'Garden', parentKey: 'home', tags: ['hiking'] },
    { key: 'work', name: 'Office' },
  ]
  const gkeys = groups.map(g => g.key)
  const lo = new Date(2019, 0, 1).getTime(), hi = new Date(2025, 11, 31).getTime()
  const entries: SeedEntry[] = []
  for (let i = 0; i < N; i++) {
    const type = r.pick(ENTRY_TYPES)
    const w1 = r.pick(WORDS), w2 = r.pick(WORDS)
    entries.push({
      type,
      timestamp: lo + Math.floor(r.next() * (hi - lo)),
      title: `${w1} ${i} ${r.chance(0.3) ? w2.toUpperCase() : w2}`,
      body: type === 'journal' && r.chance(0.7) ? `wrote about the ${r.pick(WORDS)} today` : undefined,
      tags: TAGS.filter(() => r.chance(0.12)),
      groupKey: r.chance(0.35) ? r.pick(gkeys) : undefined,
    })
  }
  // Calendar edge cases, in the app's local zone (process TZ is set to TZ below)
  const edge = (title: string, d: Date): SeedEntry => ({ type: 'photo', timestamp: d.getTime(), title })
  entries.push(
    edge('edge new-year-eve', new Date(2023, 11, 31, 23, 59, 59, 999)),
    edge('edge new-year', new Date(2024, 0, 1, 0, 0, 0, 0)),
    edge('edge leap-day', new Date(2024, 1, 29, 12)),
    edge('edge dst-spring-before', new Date(2024, 2, 10, 1, 59)),   // 02:00 → 03:00 on Mar 10
    edge('edge dst-spring-after', new Date(2024, 2, 10, 3, 1)),
    edge('edge dst-fall-ambiguous', new Date(2024, 10, 3, 1, 30)),  // 01:00–02:00 happens twice
    edge('edge dst-fall-late', new Date(2024, 10, 3, 23, 59)),
    edge('edge month-end', new Date(2024, 3, 30, 23, 59, 59)),
    edge('edge month-start', new Date(2024, 4, 1, 0, 0, 0)),
  )
  return { groups, entries }
}

// Default mode: a failing check doesn't skip the rest (the worker restarts and re-seeds)
test.describe.configure({ mode: 'default' })

test.beforeAll(async () => {
  // Edge timestamps above are built with this process's zone; make it match the app's
  process.env.TZ = TZ
  test.setTimeout(240_000)
  h = await launchApp({ tz: TZ })
  const { groups, entries } = buildCorpus()
  S = await seed(h.win, groups, entries)
  recordMetric('accuracy', { name: `seed ${entries.length} entries (UI API path)`, unit: 'ms', value: S.ms })
  // Ground-truth local dates computed by the renderer's own Date (same zone as SQLite's 'localtime')
  const parts = await h.win.evaluate((rows: [number, number][]) =>
    rows.map(([id, ts]) => { const d = new Date(ts); return [id, d.getFullYear(), d.getMonth(), d.getDate()] }),
    S.entries.map(e => [e.id, e.timestamp] as [number, number]))
  localParts = new Map(parts.map(([id, y, m, d]) => [id, { y, m, d }]))
})

test.afterAll(async () => {
  // Raw counts: a worker restart after a failing test splits the tally, so the
  // report sums these records rather than trusting one rate
  recordMetric('accuracy', { name: 'exact-match checks', unit: 'checks', value: tally.checks, failures: tally.failures })
  await h?.close()
})

// ── Ground truth ────────────────────────────────────────────────────────────

interface Filters { text?: string; types?: EntryType[]; from?: number | null; to?: number | null; tagIds?: number[] }

function subtreeIds(groupId: number): Set<number> {
  const out = new Set([groupId])
  let grew = true
  while (grew) {
    grew = false
    for (const g of S.groups.values()) if (g.parentId != null && out.has(g.parentId) && !out.has(g.id)) { out.add(g.id); grew = true }
  }
  return out
}
const groupById = () => new Map([...S.groups.values()].map(g => [g.id, g]))

/** Tags on a group and on every group above it. */
function inheritedGroupTags(groupId: number | null | undefined, gById: Map<number, { parentId: number | null; tags: string[] }>): string[] {
  const out: string[] = []
  for (let g = groupId != null ? gById.get(groupId) : undefined; g; g = g.parentId != null ? gById.get(g.parentId) : undefined) out.push(...g.tags)
  return out
}

/** What a user would expect to match: visible text, the group's name, own tags or tags
 *  on its group or any group above it (like a group scope, a tag covers the subtree). */
function truth(f: Filters, groupScope?: number) {
  const gById = groupById()
  const scope = groupScope != null ? subtreeIds(groupScope) : null
  const tagNames = f.tagIds ? new Set([...S.tagIds].filter(([, id]) => f.tagIds!.includes(id)).map(([n]) => n)) : null
  const needle = f.text?.trim().toLowerCase()
  return S.entries.filter(e => {
    const g = e.groupId != null ? gById.get(e.groupId) : undefined
    if (scope && (e.groupId == null || !scope.has(e.groupId))) return false
    if (f.types?.length && !f.types.includes(e.type)) return false
    if (f.from != null && e.timestamp < f.from) return false
    if (f.to != null && e.timestamp > f.to) return false
    if (needle) {
      const hay = [e.title, e.body ?? '', g?.name ?? ''].map(s => s.toLowerCase())
      if (!hay.some(s => s.includes(needle))) return false
    }
    if (tagNames && tagNames.size) {
      const own = (e.tags ?? []).some(t => tagNames.has(t))
      const viaGroup = inheritedGroupTags(e.groupId, gById).some(t => tagNames.has(t))
      if (!own && !viaGroup) return false
    }
    return true
  })
}

function randomFilters(r: ReturnType<typeof prng>): { f: Filters; group?: number } {
  const f: Filters = {}
  if (r.chance(0.4)) f.text = r.chance(0.2) ? r.pick(WORDS).toUpperCase() : r.pick(WORDS)
  if (r.chance(0.4)) f.types = ENTRY_TYPES.filter(() => r.chance(0.5))
  if (r.chance(0.4)) {
    const a = new Date(r.int(2019, 2025), r.int(0, 11), r.int(1, 28)).getTime()
    const b = a + r.int(1, 900) * 86_400_000
    f.from = a; f.to = b
  }
  if (r.chance(0.35)) f.tagIds = [...S.tagIds.values()].filter(() => r.chance(0.25))
  const group = r.chance(0.25) ? r.pick([...S.groups.values()]).id : undefined
  return { f, group }
}

const api = <T>(method: string, ...args: unknown[]) => h.win.evaluate(async ({ method, args }) => {
  const [ns, fn] = method.split('.')
  return (window as any).api[ns][fn](...args)
}, { method, args }) as Promise<T>

// ── Files view (listAll / listAllCount / monthBuckets) ─────────────────────

test('Files listing matches ground truth across 150 random filter/scope combinations', async () => {
  test.setTimeout(300_000)
  const r = prng(7)
  let exact = 0
  const CASES = 150
  for (let i = 0; i < CASES; i++) {
    const { f, group } = randomFilters(r)
    const sortBy = r.pick(['date', 'title', 'type', 'tag'] as const)
    const sortDir = r.pick(['asc', 'desc'] as const)
    const expected = truth(f, group)
    const opts = { groupId: group, filters: Object.keys(f).length ? f : null }
    const [count, list] = await Promise.all([
      api<number>('entries.listAllCount', opts),
      api<{ id: number; timestamp: number }[]>('entries.listAll', { ...opts, sortBy, sortDir }),
    ])
    const label = `case ${i} ${JSON.stringify({ f, group, sortBy, sortDir })}`
    let ok = softEq(count, expected.length, `${label}: count`)
    ok = softEq([...list.map(e => e.id)].sort((a, b) => a - b), expected.map(e => e.id).sort((a, b) => a - b), `${label}: id set`) && ok
    ok = softEq(new Set(list.map(e => e.id)).size, list.length, `${label}: no duplicate rows`) && ok
    if (sortBy === 'date') {
      const want = [...expected].sort((a, b) => sortDir === 'desc' ? (b.timestamp - a.timestamp || b.id - a.id) : (a.timestamp - b.timestamp || a.id - b.id)).map(e => e.id)
      ok = softEq(list.map(e => e.id), want, `${label}: date order`) && ok
    }
    if (ok) exact++
  }
  recordMetric('accuracy', { name: 'Files listing: random cases fully exact', unit: '%', value: (exact / CASES) * 100, note: `${exact}/${CASES}` })
})

test('Files pagination: pages concatenate to the full ordered list (no gaps/dupes)', async () => {
  const r = prng(11)
  for (let i = 0; i < 25; i++) {
    const { f, group } = randomFilters(r)
    const sortBy = r.pick(['date', 'title', 'type', 'tag'] as const)
    const sortDir = r.pick(['asc', 'desc'] as const)
    const opts = { groupId: group, filters: Object.keys(f).length ? f : null, sortBy, sortDir }
    const full = (await api<{ id: number }[]>('entries.listAll', opts)).map(e => e.id)
    const PAGE = 97
    const paged: number[] = []
    for (let off = 0; off < full.length + PAGE; off += PAGE) {
      const page = await api<{ id: number }[]>('entries.listAll', { ...opts, limit: PAGE, offset: off })
      paged.push(...page.map(e => e.id))
      if (page.length < PAGE) break
    }
    softEq(paged, full, `pagination case ${i} ${JSON.stringify(opts)}`)
  }
})

test('Files month headers: per-month counts match local-calendar ground truth', async () => {
  const r = prng(13)
  for (let i = 0; i < 40; i++) {
    const { f, group } = randomFilters(r)
    const sortDir = r.pick(['asc', 'desc'] as const)
    const buckets = await api<{ bucketStart: number; count: number }[]>('entries.monthBuckets', { groupId: group, filters: Object.keys(f).length ? f : null, sortDir })
    const want = new Map<string, number>()
    for (const e of truth(f, group)) { const p = localParts.get(e.id)!; const k = `${p.y}-${p.m}`; want.set(k, (want.get(k) ?? 0) + 1) }
    const got = await h.win.evaluate(bs => bs.map(b => { const d = new Date(b.bucketStart); return [`${d.getFullYear()}-${d.getMonth()}`, b.count, d.getDate(), d.getHours()] }), buckets)
    const keys = [...want.keys()].sort((a, b) => { const [ya, ma] = a.split('-').map(Number); const [yb, mb] = b.split('-').map(Number); return sortDir === 'asc' ? ya - yb || ma - mb : yb - ya || mb - ma })
    softEq(got.map(g => [g[0], g[1]]), keys.map(k => [k, want.get(k)]), `month buckets case ${i}`)
    softEq(got.every(g => g[2] === 1 && g[3] === 0), true, `month buckets case ${i}: bucketStart is local midnight on the 1st`)
  }
})

test('calendar edge cases land in the right local day/month', async () => {
  const edges = S.entries.filter(e => e.title.startsWith('edge '))
  const want: Record<string, [number, number, number]> = {
    'edge new-year-eve': [2023, 11, 31], 'edge new-year': [2024, 0, 1], 'edge leap-day': [2024, 1, 29],
    'edge dst-spring-before': [2024, 2, 10], 'edge dst-spring-after': [2024, 2, 10],
    'edge dst-fall-ambiguous': [2024, 10, 3], 'edge dst-fall-late': [2024, 10, 3],
    'edge month-end': [2024, 3, 30], 'edge month-start': [2024, 4, 1],
  }
  // The day histogram must put each edge entry in its local day bucket
  for (const e of edges) {
    const [y, m, d] = want[e.title]
    const dayStart = await h.win.evaluate(([y, m, d]) => new Date(y, m, d).getTime(), [y, m, d])
    const dayEnd = await h.win.evaluate(([y, m, d]) => new Date(y, m, d + 1).getTime(), [y, m, d])
    const buckets = await api<{ bucket_start: number; count: number }[]>('entries.histogram', dayStart, dayEnd, 'day')
    const expected = S.entries.filter(x => x.timestamp >= dayStart && x.timestamp < dayEnd).length
    softEq(buckets.reduce((s, b) => s + b.count, 0), expected, `${e.title}: day-bucket total`)
    softEq([...new Set(buckets.map(b => b.bucket_start))], expected ? [dayStart] : [], `${e.title}: single bucket at local midnight`)
  }
})

// ── Timeline histogram ──────────────────────────────────────────────────────

test('histogram year/month/day totals match ground truth', async () => {
  const r = prng(17)
  for (const zoom of ['year', 'month', 'day'] as const) {
    for (let i = 0; i < 8; i++) {
      const y = r.int(2019, 2025)
      const [from, to] = await h.win.evaluate(([zoom, y, m]) => zoom === 'year'
        ? [new Date(2019, 0, 1).getTime(), new Date(2026, 0, 1).getTime()]
        : zoom === 'month' ? [new Date(y, 0, 1).getTime(), new Date(y + 1, 0, 1).getTime()]
        : [new Date(y, m, 1).getTime(), new Date(y, m + 1, 1).getTime()], [zoom, y, r.int(0, 11)] as const)
      const rows = await api<{ bucket_start: number; count: number; type: string }[]>('entries.histogram', from, to, zoom)
      const got = new Map<number, number>()
      for (const b of rows) got.set(b.bucket_start, (got.get(b.bucket_start) ?? 0) + b.count)
      const keyOf = await h.win.evaluate(([zoom, items]) => items.map(([id, ts]) => {
        const d = new Date(ts)
        const k = zoom === 'year' ? new Date(d.getFullYear(), 0, 1) : zoom === 'month' ? new Date(d.getFullYear(), d.getMonth(), 1) : new Date(d.getFullYear(), d.getMonth(), d.getDate())
        return [id, k.getTime()]
      }), [zoom, S.entries.filter(e => e.timestamp >= from && e.timestamp < to).map(e => [e.id, e.timestamp])] as const)
      const want = new Map<number, number>()
      for (const [, k] of keyOf) want.set(k, (want.get(k) ?? 0) + 1)
      const sortMap = (m: Map<number, number>) => [...m].sort((a, b) => a[0] - b[0])
      softEq(sortMap(got), sortMap(want), `histogram ${zoom} [${new Date(from).toISOString()}, ${new Date(to).toISOString()})`)
    }
  }
})

// ── Search (bottom strip / search API) ──────────────────────────────────────

test('search results and counts agree with each other and with ground truth', async () => {
  const r = prng(19)
  for (let i = 0; i < 60; i++) {
    const { f } = randomFilters(r)
    if (!Object.keys(f).length) continue
    const count = await api<number>('entries.searchCount', f)
    const rows = await api<{ id: number }[]>('entries.search', f, { limit: 100000, offset: 0 })
    const want = truth(f).map(e => e.id).sort((a, b) => a - b)
    softEq(count, rows.length, `search case ${i}: count == rows`)
    softEq(rows.map(x => x.id).sort((a, b) => a - b), want, `search case ${i} ${JSON.stringify(f)}: id set`)
  }
})

// ── Targeted probes for suspected text-matching defects ────────────────────

test('text search treats % and _ literally', async () => {
  const made = await seed(h.win, [], [
    { type: 'document', timestamp: new Date(2022, 5, 1).getTime(), title: 'probe file_1 report' },
    { type: 'document', timestamp: new Date(2022, 5, 2).getTime(), title: 'probe fileX1 report' },
    { type: 'document', timestamp: new Date(2022, 5, 3).getTime(), title: 'probe 100% done' },
    { type: 'document', timestamp: new Date(2022, 5, 4).getTime(), title: 'probe 1000 done' },
  ])
  const ids = made.entries.map(e => e.id)
  const hit = async (text: string) => (await api<{ id: number }[]>('entries.listAll', { filters: { text }, sortBy: 'date', sortDir: 'desc' })).map(e => e.id).filter(id => ids.includes(id)).sort()
  const underscoreOk = softEq(await hit('file_1'), [ids[0]], 'search "file_1" should match only the literal underscore title')
  const percentOk = softEq(await hit('100%'), [ids[2]], 'search "100%" should match only the literal percent title')
  if (!underscoreOk || !percentOk) recordFinding('accuracy', {
    id: 'like-wildcards', severity: 'low', title: 'Search treats % and _ as wildcards',
    detail: 'buildSearchFilterSql wraps user text in LIKE without escaping, so "file_1" also matches "fileX1" and "100%" matches "1000". Escape with ESCAPE \'\\\\\'.',
  })
  await api('entries.delete', ids)
})

test('text search does not match journal JSON structure', async () => {
  const made = await seed(h.win, [], [{ type: 'journal', timestamp: new Date(2022, 6, 1).getTime(), title: 'probe journal', body: 'nothing relevant' }])
  const id = made.entries[0].id
  const leaks: string[] = []
  for (const word of ['paragraph', 'content', 'doc', 'type']) {
    const rows = await api<{ id: number }[]>('entries.listAll', { filters: { text: word }, sortBy: 'date', sortDir: 'desc' })
    if (rows.some(r => r.id === id)) leaks.push(word)
  }
  if (leaks.length) recordFinding('accuracy', {
    id: 'json-search', severity: 'medium', title: 'Search matches TipTap JSON keys in journal entries',
    detail: `Searching ${leaks.map(w => `"${w}"`).join(', ')} returns every journal entry with content, because the query runs LIKE over the raw rich_text_json. Search a plain-text column extracted at save time instead.`,
  })
  softEq(leaks, [], 'words that only appear as JSON keys should not match')
  await api('entries.delete', [id])
})

test('tag filter: a parent group\'s tag reaches entries in its subgroups', async () => {
  // "Trips" is tagged travel; "Japan 2023" is its child with no tags of its own.
  const travel = S.tagIds.get('travel')!
  const jp = S.groups.get('trips-jp')!.id
  const inJp = S.entries.filter(e => e.groupId === jp && !(e.tags ?? []).includes('travel'))
  expect(inJp.length, 'corpus has untagged Japan entries').toBeGreaterThan(0)
  const rows = await api<{ id: number }[]>('entries.listAll', { filters: { tagIds: [travel] }, sortBy: 'date', sortDir: 'desc' })
  const reached = inJp.filter(e => rows.some(r => r.id === e.id)).length
  expect(reached, 'subgroup entries included by the parent group\'s tag').toBe(inJp.length)
})
