// Files tab: list columns, sorting from the column titles, and the month
// header that stays pinned while its month scrolls past.
import { test, expect } from '@playwright/test'
import { launchApp, seed, reload, gotoTab, type AppHandle, type SeedEntry } from './suite-helpers'

let h: AppHandle
let audioId: number

test.describe.configure({ mode: 'serial' })

const DAY = 86_400_000
const body = () => h.win.locator('div[style*="scrollbar-gutter"]').last()
const firstTitles = (n: number) => h.win.locator('[data-entry-id] > div > span:first-child').evaluateAll(
  (els, n) => els.slice(0, n).map(e => e.textContent), n)

test.beforeAll(async () => {
  h = await launchApp()
  // 120 entries a day apart from 1 Mar 2024 back, so several months of headers.
  const entries: SeedEntry[] = Array.from({ length: 120 }, (_, i) => ({
    type: i === 0 ? 'audio' : 'photo',
    timestamp: Date.UTC(2024, 2, 1, 12) - i * DAY,
    title: `Item ${String(i).padStart(3, '0')}`,
    tags: i === 0 ? ['zebra', 'apple'] : [],
    groupKey: i === 0 ? 'g' : undefined,
  }))
  const s = await seed(h.win, [{ key: 'g', name: 'Concerts' }], entries)
  audioId = s.entries[0].id
  await h.win.evaluate((id) => (window as any).api.entries.update(id, { duration_seconds: 3725 }), audioId)
  await reload(h.win)
  await gotoTab(h.win, 'Files')
  await h.win.locator('button[title="list"]').click()
})
test.afterAll(async () => { await h?.close() })

test('list rows show group, tags (alphabetical) and length', async () => {
  const row = h.win.locator(`[data-entry-id="${audioId}"]`)
  await expect(row.locator('[data-col="group"]')).toHaveText('Concerts')
  await expect(row.locator('[data-col="tags"]')).toHaveText('apple, zebra')
  await expect(row.locator('[data-col="length"]')).toHaveText('1:02:05')
  // Icons in list rows are a readable size.
  const icon = await row.locator('> div').first().boundingBox()
  expect(icon!.height).toBeGreaterThanOrEqual(30)
})

test('clicking a column title sorts by it, again flips the direction', async () => {
  const cols = h.win.locator('[data-list-columns]')
  await cols.getByText('Title', { exact: true }).click()
  await expect.poll(() => firstTitles(2)).toEqual(['Item 000', 'Item 001'])
  await expect(cols).toContainText('Title ↑')
  await cols.getByText(/^Title/).click()
  await expect.poll(() => firstTitles(2)).toEqual(['Item 119', 'Item 118'])
  await cols.getByText(/^Date/).click()   // back to newest first
  await expect.poll(() => firstTitles(1)).toEqual(['Item 000'])
  await expect(cols).toContainText('Date ↓')
})

test('the month header stays pinned while scrolling through its month', async () => {
  const pinned = () => h.win.evaluate(() => {
    const anchor = [...document.querySelectorAll('div')].find(d => d.style.position === 'sticky')
    return anchor?.querySelector('header')?.textContent ?? null
  })
  expect(await pinned()).toBeNull()                       // at the top, the real header shows
  await body().evaluate(el => { el.scrollTop = 48 * 40 })  // ~40 rows down: into January 2024
  await expect.poll(pinned).toMatch(/^▾January 2024\d+$/)
  // Clicking the pinned header collapses that month and brings its header to the top.
  await h.win.locator('div[style*="sticky"] header').click()
  await expect.poll(() => body().evaluate(el => el.scrollTop)).toBeLessThan(48 * 40)
  const top = await h.win.evaluate(() => {
    const scroller = [...document.querySelectorAll('div')].filter(d => d.style.scrollbarGutter === 'stable').pop()!
    const st = scroller.scrollTop
    return [...scroller.querySelectorAll('header')].find(hd => Math.abs(parseFloat((hd as HTMLElement).style.top) - st) < 1)?.textContent
  })
  expect(top).toMatch(/^▾January 2024/)
  await h.win.locator('header', { hasText: 'January 2024' }).first().click()   // expand again
})

test('narrow windows drop the optional columns', async () => {
  const cols = h.win.locator('[data-list-columns]')
  await expect(cols).toContainText('Tags')
  await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 800))
  await expect(cols).not.toContainText('Tags')
  await expect(cols).not.toContainText('Group')
  await expect(h.win.locator('[data-col="tags"]')).toHaveCount(0)
  await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1600, 1000))
})
