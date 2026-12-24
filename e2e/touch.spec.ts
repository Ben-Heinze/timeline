// Touch & select-mode behaviour, driven with real touch events (CDP), so the
// app sees pointerType === 'touch' exactly as it would on a touchscreen.
import { test, expect } from '@playwright/test'
import {
  launchApp, seed, reload, Touch, centerOf, timelineLevel, periodLabel, gotoTab, filesCount, runSearch,
  type AppHandle,
} from './suite-helpers'

let h: AppHandle
let t: Touch

test.describe.configure({ mode: 'default' })

test.beforeAll(async () => {
  h = await launchApp()
  // One entry per month 2015–2024 ("Alpha" even months, "Beta" odd), plus a group
  await seed(h.win, [{ key: 'hol', name: 'Holidays' }], Array.from({ length: 120 }, (_, i) => ({
    type: 'journal', timestamp: new Date(2015 + Math.floor(i / 12), i % 12, 15, 12).getTime(),
    title: `${i % 2 === 0 ? 'Alpha' : 'Beta'} ${2015 + Math.floor(i / 12)}-${(i % 12) + 1}`,
  })))
  // TOUCH_MODE=1 runs every test with Settings → Touch mode on (125% interface):
  // gestures and menus must work the same at that zoom.
  if (process.env.TOUCH_MODE) await h.win.evaluate(() => (window as any).api.settings.set({ touchMode: true, uiScale: 1.25 }))
  await reload(h.win)
  t = await Touch.attach(h.win)
})
test.afterAll(async () => { await h?.close() })

const modalOpen = async () => (await h.win.locator('button[title="Change date"]').count()) > 0
const menuOpen = async () => (await h.win.locator('div', { hasText: /^Add tags…$/ }).count()) > 0
const menuHeader = () => h.win.evaluate(() => [...document.querySelectorAll('div')].map(d => d.textContent).find(t => /^\d+ items?$/.test(t ?? '')) ?? null)
const esc = async () => { await h.win.keyboard.press('Escape'); await h.win.waitForTimeout(250) }
// Main-list cell by title (the "Recently Added" strip renders the same entries first)
const cell = (title: string) => h.win.locator('[data-entry-id]', { hasText: new RegExp(`${title}(?!\\d)`) }).last()

async function canvasPoint(fx = 0.5, fy = 0.55): Promise<[number, number]> {
  const b = (await h.win.locator('canvas').first().boundingBox())!
  return [b.x + 60 + (b.width - 60) * fx, b.y + b.height * fy]
}
async function yearView() { await gotoTab(h.win, 'Timeline'); await h.win.getByRole('button', { name: 'Year', exact: true }).click(); await h.win.waitForTimeout(300) }

test.describe('timeline gestures', () => {
  test('tap drills year → month → day', async () => {
    await yearView()
    const p = await canvasPoint()
    await t.tap(...p); expect(await timelineLevel(h.win)).toBe('month')
    await t.tap(...p); expect(await timelineLevel(h.win)).toBe('day')
  })

  test('drag pans at year level without drilling in', async () => {
    await yearView()
    const p = await canvasPoint()
    const before = await h.win.evaluate(() => document.querySelector('canvas')!.toDataURL())
    await t.swipe(p[0], p[1], p[0] - 250, p[1])
    expect(await timelineLevel(h.win)).toBe('year')
    expect(await h.win.evaluate(() => document.querySelector('canvas')!.toDataURL())).not.toBe(before)
  })

  test('swipe steps years at month level and months at day level', async () => {
    await yearView()
    const p = await canvasPoint()
    await t.tap(...p)
    const y0 = Number(await periodLabel(h.win))
    await t.swipe(p[0] + 150, p[1], p[0] - 150, p[1]); expect(Number(await periodLabel(h.win))).toBe(y0 + 1)
    await t.swipe(p[0] - 150, p[1], p[0] + 150, p[1]); expect(Number(await periodLabel(h.win))).toBe(y0)
    await t.tap(...p)
    const m0 = await periodLabel(h.win)
    await t.swipe(p[0] + 150, p[1], p[0] - 150, p[1])
    expect(await periodLabel(h.win)).not.toBe(m0)
  })

  test('a short swipe is ignored (not mistaken for a tap or a step)', async () => {
    await yearView()
    const p = await canvasPoint()
    await t.tap(...p)
    const y0 = await periodLabel(h.win)
    await t.swipe(p[0], p[1], p[0] - 30, p[1])   // > tap slop, < swipe threshold
    expect(await periodLabel(h.win)).toBe(y0)
    expect(await timelineLevel(h.win)).toBe('month')
  })

  test('pinch moves between zoom levels, one level per pinch', async () => {
    await yearView()
    const p = await canvasPoint()
    await t.pinch(p[0], p[1], 80, 320); expect(await timelineLevel(h.win)).toBe('month')
    await t.pinch(p[0], p[1], 80, 320); expect(await timelineLevel(h.win)).toBe('day')
    await t.pinch(p[0], p[1], 80, 320); expect(await timelineLevel(h.win)).toBe('day')  // no deeper level
    await t.pinch(p[0], p[1], 320, 80); expect(await timelineLevel(h.win)).toBe('month')
    await t.pinch(p[0], p[1], 320, 80); expect(await timelineLevel(h.win)).toBe('year')
  })

  test('range select works by finger and opens the date-range group dialog', async () => {
    await yearView()
    const p = await canvasPoint()
    await h.win.getByRole('button', { name: /Select Range/ }).click()
    await t.swipe(p[0] - 200, p[1], p[0] + 100, p[1])
    await expect(h.win.locator('h2', { hasText: 'New Date Range Group' })).toBeVisible()
    await esc()
    if (await h.win.getByRole('button', { name: /Cancel/ }).count()) await h.win.getByRole('button', { name: /Cancel/ }).first().click()
  })

  test('mouse still works: hover tooltip, click drill, wheel steps year', async () => {
    await yearView()
    const p = await canvasPoint(0.5, 0.75)
    const barX = await h.win.evaluate(() => {
      const c = document.querySelector('canvas')!, r = c.getBoundingClientRect(), ctx = c.getContext('2d')!
      const sy = Math.round((r.height - 120) * c.height / r.height)
      for (let px = Math.round(c.width * 0.45); px < c.width; px++) { const d = ctx.getImageData(px, sy, 1, 1).data; if (d[0] > 200 && d[1] > 120 && d[1] < 190 && d[2] < 60) return r.left + (px + 15) * r.width / c.width }
      return null
    })
    expect(barX, 'found a bar to hover').not.toBeNull()
    const b = (await h.win.locator('canvas').first().boundingBox())!
    await h.win.mouse.move(barX!, b.y + b.height - 120); await h.win.mouse.move(barX! + 2, b.y + b.height - 121)
    await expect.poll(() => h.win.evaluate(() => [...document.querySelectorAll('div')].some(d => d.style.pointerEvents === 'none' && d.style.zIndex === '10'))).toBe(true)
    await h.win.mouse.click(...p); expect(await timelineLevel(h.win)).toBe('month')
    const y0 = Number(await periodLabel(h.win))
    await h.win.mouse.wheel(0, 100); await h.win.waitForTimeout(300)
    expect(Number(await periodLabel(h.win))).toBe(y0 + 1)
  })
})

test.describe('lists: tap, long-press, menus', () => {
  test.beforeEach(async () => { await gotoTab(h.win, 'Files'); if (await h.win.getByRole('button', { name: 'Done', exact: true }).count()) await h.win.getByRole('button', { name: 'Done', exact: true }).click() })

  test('tap opens the tapped entry; mouse click only selects', async () => {
    await t.tap(...await centerOf(cell('Alpha 2024-11')))
    await expect(h.win.locator('button[title="Change date"]')).toBeVisible()
    await expect(h.win.getByText('Alpha 2024-11', { exact: true }).last()).toBeVisible()
    await esc()
    await cell('Alpha 2024-9').click(); await h.win.waitForTimeout(250)
    expect(await modalOpen()).toBe(false)
    await cell('Alpha 2024-9').dblclick()
    await expect(h.win.locator('button[title="Change date"]')).toBeVisible()
    await esc()
  })

  test('long-press opens the menu for that entry only, without opening it', async () => {
    await t.longPress(...await centerOf(cell('Beta 2024-12')))
    expect(await menuOpen()).toBe(true)
    expect(await menuHeader()).toBe('1 item')
    expect(await modalOpen()).toBe(false)
    await esc()
  })

  test('submenus open on tap, and a group can be assigned by touch', async () => {
    await t.longPress(...await centerOf(cell('Beta 2024-10')))
    await t.tap(...await centerOf(h.win.locator('div', { hasText: /^Add to group›$/ }).first()))
    await expect(h.win.locator('input[placeholder="Search groups…"]')).toBeVisible()
    await t.tap(...await centerOf(h.win.getByText('Holidays', { exact: true }).last()))
    await expect.poll(async () => h.win.evaluate(async () => {
      const all = await (window as any).api.entries.listAll({ sortBy: 'date', sortDir: 'desc' })
      return all.find((e: any) => e.title === 'Beta 2024-10')?.group_id ?? null
    })).not.toBeNull()
    if (await menuOpen()) await esc()
  })

  test('scrolling a list with a finger never opens a menu or an entry', async () => {
    const [x, y] = await centerOf(cell('Alpha 2024-5'))
    await t.swipe(x, y, x, y - 200, 10)
    await h.win.waitForTimeout(600)
    expect(await menuOpen()).toBe(false)
    expect(await modalOpen()).toBe(false)
  })

  test('group sidebar long-press opens Rename / Edit / Delete', async () => {
    // The sidebar lists groups with entries in the timeline's current period: show everything
    await yearView()
    await t.longPress(...await centerOf(h.win.locator('aside').getByText('Holidays', { exact: true }).first()))
    await expect(h.win.locator('div', { hasText: /^Edit…$/ })).toBeVisible()
    await h.win.mouse.click(700, 300)
  })
})

test.describe('select mode', () => {
  const selectedLabel = () => h.win.evaluate(() => [...document.querySelectorAll('span')].map(s => s.textContent).find(t => /^\d+ selected$/.test(t ?? '')) ?? null)
  const clearSelection = async () => { const b = h.win.getByRole('button', { name: 'Clear', exact: true }); if (await b.isEnabled()) await b.click() }
  test.beforeEach(async () => {
    await gotoTab(h.win, 'Files')
    if (await h.win.getByRole('button', { name: 'Done', exact: true }).count()) await h.win.getByRole('button', { name: 'Done', exact: true }).click()
    await h.win.evaluate(() => (window as any).api && null)
  })

  test('toggle on/off; taps toggle membership and never open entries', async () => {
    await h.win.getByRole('button', { name: /Select$/ }).click()
    await clearSelection()
    expect(await selectedLabel()).toBe('0 selected')
    await expect(h.win.getByRole('button', { name: 'Clear', exact: true }), 'Clear is disabled with nothing selected').toBeDisabled()
    for (const n of ['Alpha 2024-11', 'Alpha 2024-9', 'Alpha 2024-7']) await t.tap(...await centerOf(cell(n)))
    expect(await selectedLabel()).toBe('3 selected')
    expect(await modalOpen()).toBe(false)
    await t.tap(...await centerOf(cell('Alpha 2024-9')))
    expect(await selectedLabel()).toBe('2 selected')
    // Mouse clicks also toggle in select mode, and double-click doesn't open
    await cell('Beta 2024-12').click()
    expect(await selectedLabel()).toBe('3 selected')
    await cell('Beta 2024-12').dblclick()
    expect(await modalOpen()).toBe(false)
    await h.win.getByRole('button', { name: 'Done', exact: true }).click()
    await expect(h.win.getByRole('button', { name: /Select$/ })).toBeVisible()
  })

  test('long-press in select mode acts on the whole selection (and adds the pressed item)', async () => {
    await h.win.getByRole('button', { name: /Select$/ }).click()
    await clearSelection()
    await t.tap(...await centerOf(cell('Alpha 2023-1')))
    await t.tap(...await centerOf(cell('Alpha 2023-3')))
    await t.longPress(...await centerOf(cell('Alpha 2023-5')))    // not yet selected
    expect(await menuHeader()).toBe('3 items')
    await t.tap(...await centerOf(h.win.locator('div', { hasText: /^Add tags…$/ }).first()))
    await h.win.waitForTimeout(300)
    await esc(); await esc()
    await h.win.getByRole('button', { name: 'Done', exact: true }).click()
  })

  test('All selects every entry in the filtered scope; Clear empties it', async () => {
    await runSearch(h.win, 'Alpha')
    await expect.poll(() => filesCount(h.win)).toBe('60 matches')
    await h.win.getByRole('button', { name: /Select$/ }).click()
    await h.win.getByRole('button', { name: 'All', exact: true }).click()
    await expect.poll(selectedLabel).toBe('60 selected')
    await h.win.getByRole('button', { name: 'Clear', exact: true }).click()
    await expect.poll(selectedLabel).toBe('0 selected')
    await h.win.getByRole('button', { name: 'Done', exact: true }).click()
    await h.win.locator('button[title="Clear search filters"]').click()
  })

  test('bulk-assign a multi-selection to a group from the toolbar', async () => {
    await h.win.getByRole('button', { name: /Select$/ }).click()
    await clearSelection()
    const titles = ['Beta 2020-2', 'Beta 2020-4', 'Beta 2020-6']
    for (const n of titles) await t.tap(...await centerOf(cell(n)))
    await h.win.getByRole('button', { name: /Assign \(3\)/ }).click()
    await h.win.getByText('Holidays', { exact: true }).last().click()
    await expect.poll(async () => h.win.evaluate(async (titles) => {
      const all = await (window as any).api.entries.listAll({ sortBy: 'date', sortDir: 'desc' })
      return all.filter((e: any) => titles.includes(e.title) && e.group_id != null).length
    }, titles)).toBe(3)
    if (await h.win.getByRole('button', { name: 'Done', exact: true }).count()) await h.win.getByRole('button', { name: 'Done', exact: true }).click()
  })
})

test.describe('Files tab search filter', () => {
  test('filter scopes the main listing, chip clears it, other tabs keep the strip', async () => {
    await gotoTab(h.win, 'Files')
    expect(await filesCount(h.win)).toBe('120 items')
    await runSearch(h.win, 'Alpha')
    await expect.poll(() => filesCount(h.win)).toBe('60 matches')
    await expect(h.win.locator('span', { hasText: /^Filtered/ })).toBeVisible()
    expect(await h.win.locator('text=Search results').count()).toBe(0)
    const heads = await h.win.evaluate(() => [...document.querySelectorAll('header')].map(x => x.textContent ?? '').filter(x => x.startsWith('▾')))
    expect(heads.every(x => /(January|March|May|July|September|November) \d{4}1$/.test(x)), heads.slice(0, 3).join(' | ')).toBe(true)
    await gotoTab(h.win, 'Timeline')
    await expect(h.win.locator('text=Search results')).toBeVisible()
    await gotoTab(h.win, 'Files')
    await h.win.locator('button[title="Clear search filters"]').click()
    await expect.poll(() => filesCount(h.win)).toBe('120 items')
    expect(await h.win.locator('input[placeholder="Search…"]').inputValue()).toBe('')
  })
})

test.describe('calendar by touch', () => {
  // Day cells carry data-day-ts (local midnight); pick two days in the same row.
  async function dayCenter(y: number, m: number, d: number): Promise<[number, number]> {
    const ts = new Date(y, m, d).getTime()
    const loc = h.win.locator(`[data-day-ts="${ts}"]`).first()
    return centerOf(loc)
  }
  const eventDialogOpen = () => h.win.getByPlaceholder(/Title \(required\)/).isVisible()

  test('hold a day, then drag across days, opens the event dialog for that range', async () => {
    await gotoTab(h.win, 'Calendar')
    const year = new Date().getFullYear()
    const a = await dayCenter(year, 2, 9), b = await dayCenter(year, 2, 12)   // same week row in March
    await t.holdDrag(a[0], a[1], b[0], b[1])
    expect(await eventDialogOpen()).toBe(true)
    const dates = await h.win.locator('input[type="date"]').evaluateAll(els => els.map(e => (e as HTMLInputElement).value))
    expect(dates.slice(0, 2)).toEqual([`${year}-03-09`, `${year}-03-12`])
    await esc()
    if (await eventDialogOpen()) await h.win.getByRole('button', { name: 'Cancel' }).click()
  })

  test('a quick swipe over days scrolls instead of selecting', async () => {
    await gotoTab(h.win, 'Calendar')
    const year = new Date().getFullYear()
    const a = await dayCenter(year, 2, 9)
    await t.swipe(a[0], a[1], a[0], a[1] - 200)
    expect(await eventDialogOpen()).toBe(false)
  })
})
