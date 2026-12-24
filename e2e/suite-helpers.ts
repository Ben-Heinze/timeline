// Shared helpers for the system-assessment specs (accuracy, benchmark,
// reliability, touch). Unlike fixture.ts — one Electron app + library shared by
// every spec in the run — these specs need a library whose full contents they
// control, so each launches its own fresh app in a throwaway user-data dir.
import { _electron as electron } from 'playwright-core'
import type { ElectronApplication, Page, CDPSession } from 'playwright-core'
import path from 'path'
import fs from 'fs'
import os from 'os'

export const APP_DIR = path.resolve(__dirname, '..')
const ELECTRON_BIN = path.join(APP_DIR, 'node_modules/electron/dist/electron')
export const METRICS_DIR = path.join(APP_DIR, 'test-results', 'metrics')

export interface AppHandle {
  app: ElectronApplication
  win: Page
  dataDir: string
  launchMs: number
  close: (opts?: { keepData?: boolean }) => Promise<void>
}

/** Launch the built app on a fresh (or given) user-data dir and wait for React to mount. */
export async function launchApp(opts: { dataDir?: string; tz?: string } = {}): Promise<AppHandle> {
  const dataDir = opts.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-suite-'))
  const t0 = performance.now()
  const app = await electron.launch({
    executablePath: ELECTRON_BIN,
    args: ['--no-sandbox', `--user-data-dir=${dataDir}`, APP_DIR],
    env: { ...process.env, DISPLAY: process.env.DISPLAY || ':99', ...(opts.tz ? { TZ: opts.tz } : {}) },
    timeout: 30_000,
  })
  if (process.env.E2E_APP_LOG) {   // see fixture.ts
    app.process().stdout?.on('data', d => process.stdout.write(`[app] ${d}`))
    app.process().stderr?.on('data', d => process.stdout.write(`[app:err] ${d}`))
  }
  const win = app.windows().find(w => !w.url().startsWith('devtools://')) ?? await app.firstWindow()
  await win.waitForSelector('button:has-text("+ Journal")', { timeout: 30_000 })
  const launchMs = performance.now() - t0
  return {
    app, win, dataDir, launchMs,
    close: async ({ keepData = false } = {}) => {
      await app.close().catch(() => {})
      if (!keepData) fs.rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

export async function reload(win: Page): Promise<void> {
  await win.reload()
  await win.waitForSelector('button:has-text("+ Journal")', { timeout: 30_000 })
}

// ── Deterministic data ──────────────────────────────────────────────────────

/** mulberry32: small seeded PRNG so every run builds the same corpus. */
export function prng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)],
    chance: (p: number) => next() < p,
  }
}

export const ENTRY_TYPES = ['photo', 'video', 'audio', 'document', 'journal'] as const
export type EntryType = typeof ENTRY_TYPES[number]

export interface SeedEntry {
  type: EntryType
  timestamp: number
  title: string
  body?: string
  tags?: string[]
  groupKey?: string
}
export interface SeedGroup { key: string; name: string; parentKey?: string; tags?: string[] }

export interface SeededEntry extends SeedEntry { id: number; groupId: number | null }
export interface Seeded {
  entries: SeededEntry[]
  groups: Map<string, { id: number; name: string; parentId: number | null; tags: string[] }>
  tagIds: Map<string, number>
  ms: number
}

/**
 * Insert groups, entries and tags through the renderer API (the same path the
 * UI uses) in batches, and return ground truth to check query results against.
 */
export async function seed(win: Page, groups: SeedGroup[], entries: SeedEntry[]): Promise<Seeded> {
  const t0 = performance.now()
  const res = await win.evaluate(async ({ groups, entries }) => {
    const api = (window as any).api
    const gmap: Record<string, { id: number; name: string; parentId: number | null; tags: string[] }> = {}
    for (const g of groups) {
      const parentId = g.parentKey ? gmap[g.parentKey].id : null
      const created = await api.groups.create({ name: g.name, parent_id: parentId, color: '#3b82f6' })
      const id = typeof created === 'number' ? created : created.id
      gmap[g.key] = { id, name: g.name, parentId, tags: g.tags ?? [] }
      if (g.tags?.length) await api.tags.setForGroup(id, g.tags)
    }
    const ids: number[] = []
    const BATCH = 200
    for (let i = 0; i < entries.length; i += BATCH) {
      const chunk = entries.slice(i, i + BATCH)
      const got = await Promise.all(chunk.map((e: any) => api.entries.create({
        type: e.type, timestamp: e.timestamp, title: e.title,
        rich_text_json: e.body != null
          ? JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: e.body }] }] })
          : null,
        group_id: e.groupKey ? gmap[e.groupKey].id : null,
      })))
      ids.push(...got)
    }
    // Tag entries grouped by tag name so it's one IPC call per tag
    const byTag: Record<string, number[]> = {}
    entries.forEach((e: any, i: number) => { for (const t of e.tags ?? []) (byTag[t] ??= []).push(ids[i]) })
    for (const [name, eids] of Object.entries(byTag)) {
      for (let i = 0; i < eids.length; i += 2000) await api.tags.addToEntries(eids.slice(i, i + 2000), [name])
    }
    const tags = await api.tags.list()
    return { ids, gmap, tags: tags.map((t: any) => [t.name, t.id]) }
  }, { groups, entries })
  const gm = new Map(Object.entries(res.gmap))
  return {
    entries: entries.map((e, i) => ({ ...e, id: res.ids[i], groupId: e.groupKey ? gm.get(e.groupKey)!.id : null })),
    groups: gm,
    tagIds: new Map(res.tags as [string, number][]),
    ms: performance.now() - t0,
  }
}

/** Call a window.api method from the test side and time it (round trip incl. IPC). */
export async function timedApi<T>(win: Page, method: string, ...args: unknown[]): Promise<{ value: T; ms: number }> {
  return win.evaluate(async ({ method, args }) => {
    const [ns, fn] = method.split('.')
    const t0 = performance.now()
    const value = await (window as any).api[ns][fn](...args)
    return { value, ms: performance.now() - t0 }
  }, { method, args })
}

/** Run an api call `n` times (after one warm-up) and return per-call latencies. */
export async function sampleApi(win: Page, n: number, method: string, ...args: unknown[]): Promise<number[]> {
  return win.evaluate(async ({ n, method, args }) => {
    const [ns, fn] = method.split('.')
    const f = (window as any).api[ns][fn]
    await f(...args)
    const out: number[] = []
    for (let i = 0; i < n; i++) {
      const t0 = performance.now()
      await f(...args)
      out.push(performance.now() - t0)
    }
    return out
  }, { n, method, args })
}

// ── Metrics ─────────────────────────────────────────────────────────────────

export interface Stat { n: number; min: number; p50: number; p95: number; max: number; mean: number }
export function stats(xs: number[]): Stat {
  const s = [...xs].sort((a, b) => a - b)
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]
  return {
    n: s.length, min: s[0], p50: q(0.5), p95: q(0.95), max: s[s.length - 1],
    mean: s.reduce((a, b) => a + b, 0) / s.length,
  }
}

/**
 * Append a metric to test-results/metrics/<file>.json. Each record carries its
 * budget so the report can show headroom, not just pass/fail.
 */
export function recordMetric(file: string, rec: { name: string; unit: string; value?: number; stat?: Stat; budget?: number; note?: string; failures?: number }) {
  fs.mkdirSync(METRICS_DIR, { recursive: true })
  const p = path.join(METRICS_DIR, `${file}.json`)
  const all = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : []
  all.push({ ...rec, at: new Date().toISOString() })
  fs.writeFileSync(p, JSON.stringify(all, null, 2))
  const v = rec.stat ? `p50 ${rec.stat.p50.toFixed(1)} / p95 ${rec.stat.p95.toFixed(1)} / max ${rec.stat.max.toFixed(1)}` : rec.value?.toFixed(1)
  console.log(`[metric] ${rec.name}: ${v} ${rec.unit}${rec.budget != null ? ` (budget ${rec.budget})` : ''}`)
}

/** Record a finding (a bug or a risk) the suite observed, for the report. */
export function recordFinding(file: string, f: { id: string; severity: 'high' | 'medium' | 'low' | 'info'; title: string; detail: string }) {
  fs.mkdirSync(METRICS_DIR, { recursive: true })
  const p = path.join(METRICS_DIR, `findings-${file}.json`)
  const all = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : []
  if (!all.some((x: { id: string }) => x.id === f.id)) all.push(f)
  fs.writeFileSync(p, JSON.stringify(all, null, 2))
}

// ── Touch input (real touch events via CDP, so pointerType === 'touch') ────

export class Touch {
  private constructor(private cdp: CDPSession, private win: Page) {}
  static async attach(win: Page) { return new Touch(await win.context().newCDPSession(win), win) }
  private send(type: string, pts: [number, number][]) {
    return this.cdp.send('Input.dispatchTouchEvent', { type: type as any, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) })
  }
  async tap(x: number, y: number) { await this.send('touchStart', [[x, y]]); await this.send('touchEnd', []); await this.win.waitForTimeout(300) }
  async longPress(x: number, y: number, ms = 750) { await this.send('touchStart', [[x, y]]); await this.win.waitForTimeout(ms); await this.send('touchEnd', []); await this.win.waitForTimeout(300) }
  async swipe(x0: number, y0: number, x1: number, y1: number, steps = 8) {
    await this.send('touchStart', [[x0, y0]])
    for (let i = 1; i <= steps; i++) await this.send('touchMove', [[x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps]])
    await this.send('touchEnd', []); await this.win.waitForTimeout(300)
  }
  /** Press and hold, then drag (for hold-to-start gestures). */
  async holdDrag(x0: number, y0: number, x1: number, y1: number, holdMs = 650, steps = 8) {
    await this.send('touchStart', [[x0, y0]])
    await this.win.waitForTimeout(holdMs)
    for (let i = 1; i <= steps; i++) await this.send('touchMove', [[x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps]])
    await this.send('touchEnd', []); await this.win.waitForTimeout(300)
  }
  async pinch(cx: number, cy: number, d0: number, d1: number, steps = 8) {
    await this.send('touchStart', [[cx - d0 / 2, cy], [cx + d0 / 2, cy]])
    for (let i = 1; i <= steps; i++) { const d = d0 + (d1 - d0) * i / steps; await this.send('touchMove', [[cx - d / 2, cy], [cx + d / 2, cy]]) }
    await this.send('touchEnd', []); await this.win.waitForTimeout(400)
  }
}

export async function centerOf(loc: import('playwright-core').Locator): Promise<[number, number]> {
  // Touch lands wherever the point is, so the element must actually be on screen
  await loc.scrollIntoViewIfNeeded()
  const b = await loc.boundingBox()
  if (!b) throw new Error('element has no bounding box (not visible?)')
  return [b.x + b.width / 2, b.y + b.height / 2]
}

/** Which timeline zoom level is showing, read from the period navigator. */
export async function timelineLevel(win: Page): Promise<'year' | 'month' | 'day'> {
  if (await win.locator('button[aria-label="Next month"]').count()) return 'day'
  if (await win.locator('button[aria-label="Next year"]').count()) return 'month'
  return 'year'
}
export async function periodLabel(win: Page): Promise<string | null> {
  return win.evaluate(() => {
    const b = document.querySelector('button[aria-label="Next year"], button[aria-label="Next month"]')
    return b?.previousElementSibling?.textContent?.trim() ?? null
  })
}

export async function gotoTab(win: Page, name: string) {
  await win.getByRole('button', { name, exact: true }).first().click()
  await win.waitForTimeout(400)
}

/** "120 items" / "60 matches" count shown in the Files toolbar. */
export async function filesCount(win: Page): Promise<string | null> {
  return win.evaluate(() => [...document.querySelectorAll('span')].map(s => s.textContent ?? '').find(t => /^\d+ (items?|match(es)?)$/.test(t)) ?? null)
}

export async function runSearch(win: Page, text: string) {
  const s = win.locator('input[placeholder="Search…"]')
  await s.fill(text)
  await s.press('Enter')
}
