// Kiosk readiness audit: every tab, measured for touch use.
//
// Informational metrics (target sizes, tiny text, unlabeled controls) are
// recorded for the report; a tab that throws or logs errors fails the test.
// Every tab is audited twice: as shipped, and with Settings → Touch mode on.
// Sizes are in device pixels (CSS px × devicePixelRatio), which is what a
// finger meets: touch mode's interface zoom counts.
import { test, expect } from '@playwright/test'
import { launchApp, seed, reload, gotoTab, recordMetric, recordFinding, type AppHandle } from './suite-helpers'

const TABS = ['Timeline', 'Calendar', 'Map', 'Files', 'Books', 'Recipes', 'People', 'Spotify', 'Settings']
let h: AppHandle
const errors: string[] = []

test.beforeAll(async () => {
  h = await launchApp()
  h.win.on('pageerror', e => errors.push(e.message))
  h.win.on('console', m => { if (m.type() === 'error' && !/nominatim|tile|ERR_INTERNET|ERR_NAME/i.test(m.text())) errors.push(m.text()) })
  await seed(h.win, [{ key: 'g', name: 'Audit group' }], Array.from({ length: 300 }, (_, i) => ({
    type: (['photo', 'video', 'audio', 'document', 'journal'] as const)[i % 5],
    timestamp: Date.UTC(2018, 0, 1) + i * 5 * 86_400_000, title: `audit ${i}`, tags: i % 4 ? [] : ['audit'], groupKey: i % 3 ? undefined : 'g',
  })))
  await reload(h.win)
})
test.afterAll(async () => { await h?.close() })

interface Audit { total: number; ge44: number; ge24: number; under24: string[]; under44: string[]; tinyText: number; textNodes: number; unlabeled: string[] }

async function audit(): Promise<Audit> {
  return h.win.evaluate(() => {
    const vis = (el: Element) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth }
    const interactive = [...document.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [role="button"], [tabindex]:not([tabindex="-1"])')]
      .concat([...document.querySelectorAll<HTMLElement>('div, span, header, li')].filter(el => getComputedStyle(el).cursor === 'pointer' && !el.closest('button') && !el.parentElement?.closest('[style*="cursor: pointer"]')))
      .filter(vis)
    const uniq = [...new Set(interactive)]
    const dpr = window.devicePixelRatio || 1
    const label = (el: HTMLElement) => (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || (el as HTMLInputElement).placeholder || '').trim().replace(/\s+/g, ' ').slice(0, 30)
    let ge44 = 0, ge24 = 0
    const under24: string[] = []
    const under44: string[] = []
    for (const el of uniq) {
      const b = el.getBoundingClientRect()
      const r = { width: b.width * dpr, height: b.height * dpr }
      if (r.width >= 44 && r.height >= 44) ge44++
      if (r.width >= 24 && r.height >= 24) ge24++
      else under24.push(`${el.tagName.toLowerCase()} "${label(el)}" ${Math.round(r.width)}×${Math.round(r.height)}`)
      if (!(r.width >= 44 && r.height >= 44)) under44.push(`${el.tagName.toLowerCase()} "${label(el)}" ${Math.round(r.width)}×${Math.round(r.height)}`)
    }
    // Icon-only controls with no accessible name (single symbol text, no aria-label/title)
    const unlabeled = uniq.filter(el => el.tagName === 'BUTTON' && !el.getAttribute('aria-label') && !el.getAttribute('title') && (el.textContent ?? '').trim().length <= 2)
      .map(el => `"${(el.textContent ?? '').trim()}"`)
    const texts = [...document.querySelectorAll<HTMLElement>('body *')].filter(el => vis(el) && [...el.childNodes].some(n => n.nodeType === 3 && n.textContent!.trim()))
    const tinyText = texts.filter(el => parseFloat(getComputedStyle(el).fontSize) * dpr < 12).length
    return { total: uniq.length, ge44, ge24, under24, under44, tinyText, textNodes: texts.length, unlabeled }
  })
}

const all: Record<string, Record<string, Audit>> = { default: {}, touch: {} }

for (const mode of ['default', 'touch'] as const) {
const P = mode === 'touch' ? '[touch mode] ' : ''
test.describe(mode === 'touch' ? 'touch mode' : 'as shipped', () => {
if (mode === 'touch') test.beforeAll(async () => {
  await h.win.evaluate(() => (window as any).api.settings.set({ touchMode: true, uiScale: 1.25 }))
  await reload(h.win)
})
for (const tab of TABS) {
  test(`${tab} tab: renders cleanly and touch-target audit`, async () => {
    const before = errors.length
    await gotoTab(h.win, tab)
    await h.win.waitForTimeout(tab === 'Map' ? 1500 : 600)
    const a = await audit()
    all[mode][tab] = a
    recordMetric('kiosk', { name: `${P}${tab}: tap targets ≥44px (finger-friendly)`, unit: '%', value: (a.ge44 / Math.max(1, a.total)) * 100, note: `${a.ge44}/${a.total}` })
    recordMetric('kiosk', { name: `${P}${tab}: tap targets ≥24px (WCAG 2.5.8 minimum)`, unit: '%', value: (a.ge24 / Math.max(1, a.total)) * 100, note: `${a.ge24}/${a.total}; smallest: ${a.under24.slice(0, 4).join(', ')}` })
    recordMetric('kiosk', { name: `${P}${tab}: text under 12px`, unit: '%', value: (a.tinyText / Math.max(1, a.textNodes)) * 100, note: `${a.tinyText}/${a.textNodes} text elements` })
    if (a.unlabeled.length) recordMetric('kiosk', { name: `${P}${tab}: icon buttons without an accessible name`, unit: 'buttons', value: a.unlabeled.length, note: [...new Set(a.unlabeled)].join(' ') })
    await h.win.screenshot({ path: test.info().outputPath(`${mode}-${tab}.png`) })
    expect(errors.slice(before), `${tab} tab logged errors`).toEqual([])
  })
}

test('summary: overall touch readiness', async () => {
  const tabs = Object.values(all[mode])
  test.skip(!tabs.length, 'tab audits did not run')
  const total = tabs.reduce((s, a) => s + a.total, 0)
  const ge44 = tabs.reduce((s, a) => s + a.ge44, 0)
  const ge24 = tabs.reduce((s, a) => s + a.ge24, 0)
  recordMetric('kiosk', { name: `${P}ALL TABS: tap targets ≥44px`, unit: '%', value: (ge44 / total) * 100, note: `${ge44}/${total}` })
  recordMetric('kiosk', { name: `${P}ALL TABS: tap targets ≥24px`, unit: '%', value: (ge24 / total) * 100, note: `${ge24}/${total}` })
  if (mode === 'touch') {
    const small = tabs.flatMap(a => a.under44)
    console.log(`[touch mode] under 44px (${small.length}):`, [...new Set(small)].slice(0, 60).join(' | '))
  }
  if (mode === 'default' && ge44 / total < 0.5) recordFinding('kiosk', {
    id: 'small-targets', severity: 'medium', title: `Only ${Math.round((ge44 / total) * 100)}% of tap targets are finger-sized (≥44px)`,
    detail: `${total - ge24} of ${total} visible controls are under even the 24px WCAG minimum. Most toolbar buttons are ~24px tall with 11–13px text. A kiosk/touch mode that scales controls is the next step.`,
  })
})
})
}
