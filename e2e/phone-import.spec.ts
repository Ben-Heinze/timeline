import { test, expect } from './fixture'

// window.api is untyped inside page.evaluate
type AnyApi = { api: Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>> }

interface PhoneStartResult { port: number; token: string; lanIps: string[] }
interface EntryRow { id: number; title: string | null }

// Minimal valid 1x1 PNG — exercises the real photo path (sharp thumbnails, exifr).
const PNG_1x1_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC'

async function entriesTitled(page: import('playwright-core').Page, title: string): Promise<EntryRow[]> {
  const all = await page.evaluate(() =>
    (window as unknown as AnyApi).api.entries.listAll({ sortBy: 'date', sortDir: 'desc' }),
  ) as EntryRow[]
  return all.filter(e => e.title === title)
}

test.describe('Import from phone', () => {
  const fileName = `phone-e2e-${Date.now()}.png`
  const batchPrefix = `phone-batch-${Date.now()}`
  let server: PhoneStartResult

  test.beforeAll(async ({ appPage: page }) => {
    server = await page.evaluate(() =>
      (window as unknown as AnyApi).api.phone.start(),
    ) as PhoneStartResult
  })

  test.afterAll(async ({ appPage: page }) => {
    // Stop the server and delete any entries this spec created so it doesn't
    // pollute later specs sharing this worker's app/library.
    const rows = [...await entriesTitled(page, fileName), ...(await page.evaluate(() =>
      (window as unknown as AnyApi).api.entries.listAll({ sortBy: 'date', sortDir: 'desc' }),
    ) as EntryRow[]).filter(e => e.title?.startsWith(batchPrefix))]
    if (rows.length) {
      await page.evaluate((ids) =>
        (window as unknown as AnyApi).api.entries.delete(ids), rows.map(r => r.id),
      )
    }
    await page.evaluate(() => (window as unknown as AnyApi).api.phone.stop())
  })

  test('start returns a port, token, and LAN address list', () => {
    expect(server.port).toBeGreaterThan(0)
    expect(server.token).toMatch(/^[0-9a-f]{32}$/)
    expect(Array.isArray(server.lanIps)).toBe(true)
  })

  test('the upload page requires the token', async () => {
    const denied = await fetch(`http://127.0.0.1:${server.port}/`)
    expect(denied.status).toBe(403)

    const ok = await fetch(`http://127.0.0.1:${server.port}/?token=${server.token}`)
    expect(ok.status).toBe(200)
    expect(await ok.text()).toContain('Send to Timeline')
  })

  test('a POST with a bad token is rejected', async () => {
    const fd = new FormData()
    fd.append('file', new Blob([Buffer.from(PNG_1x1_B64, 'base64')], { type: 'image/png' }), fileName)
    const res = await fetch(`http://127.0.0.1:${server.port}/upload?token=wrong`, { method: 'POST', body: fd })
    expect(res.status).toBe(403)
  })

  test('an uploaded photo is ingested into the library', async ({ appPage: page }) => {
    const fd = new FormData()
    fd.append('file', new Blob([Buffer.from(PNG_1x1_B64, 'base64')], { type: 'image/png' }), fileName)
    const res = await fetch(`http://127.0.0.1:${server.port}/upload?token=${server.token}`, { method: 'POST', body: fd })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, received: 1, duplicates: 0 })

    // Ingest runs asynchronously after the response, so poll for the entry.
    await expect.poll(async () => (await entriesTitled(page, fileName)).length, { timeout: 15_000 })
      .toBe(1)
  })

  test('re-uploading identical bytes does not create a duplicate', async ({ appPage: page }) => {
    const fd = new FormData()
    fd.append('file', new Blob([Buffer.from(PNG_1x1_B64, 'base64')], { type: 'image/png' }), fileName)
    const res = await fetch(`http://127.0.0.1:${server.port}/upload?token=${server.token}`, { method: 'POST', body: fd })
    expect(res.status).toBe(200)
    expect(await res.json(), 'the phone is told it is already in the library').toEqual({ ok: true, received: 1, duplicates: 1 })

    // Give the second ingest time to run, then confirm hash-dedup kept it at one row.
    await page.waitForTimeout(3000)
    expect((await entriesTitled(page, fileName)).length).toBe(1)
  })

  test('one-file-per-request uploads import as one batch with a duplicate count', async ({ appPage: page }) => {
    await page.evaluate(() => {
      const w = window as unknown as AnyApi & { __phoneDone: unknown[] }
      w.__phoneDone = []
      ;(w.api.ingest.onDone as unknown as (cb: (e: unknown) => void) => void)(e => w.__phoneDone.push(e))
    })
    // The upload page sends each file in its own request, two at a time.
    const bodies: [Blob, string][] = [
      ...[1, 2, 3, 4].map(i => [new Blob([`batch file ${i} ${batchPrefix}`], { type: 'text/plain' }), `${batchPrefix}-${i}.txt`] as [Blob, string]),
      [new Blob([Buffer.from(PNG_1x1_B64, 'base64')], { type: 'image/png' }), fileName],   // already imported
    ]
    const results: { duplicates: number }[] = []
    for (let i = 0; i < bodies.length; i += 2) {
      results.push(...await Promise.all(bodies.slice(i, i + 2).map(async ([blob, name]) => {
        const fd = new FormData()
        fd.append('file', blob, name)
        const res = await fetch(`http://127.0.0.1:${server.port}/upload?token=${server.token}`, { method: 'POST', body: fd })
        return res.json() as Promise<{ duplicates: number }>
      })))
    }
    expect(results.map(r => r.duplicates)).toEqual([0, 0, 0, 0, 1])
    await expect.poll(() => page.evaluate(() => (window as unknown as { __phoneDone: unknown[] }).__phoneDone.length), { timeout: 15_000 }).toBe(1)
    const done = await page.evaluate(() => (window as unknown as { __phoneDone: { total: number; imported: number; duplicates: number }[] }).__phoneDone[0])
    expect(done).toMatchObject({ total: 5, imported: 4, duplicates: 1 })
    await expect(page.getByText('✓ 4/5 files imported · 1 already in library')).toBeVisible()
    // No second, one-file import trails behind.
    await page.waitForTimeout(2500)
    expect(await page.evaluate(() => (window as unknown as { __phoneDone: unknown[] }).__phoneDone.length)).toBe(1)
  })

  test('the phone page marks files the library already has', async ({ electronApp }) => {
    const url = `http://127.0.0.1:${server.port}/?token=${server.token}`
    const [phone] = await Promise.all([
      electronApp.waitForEvent('window'),
      electronApp.evaluate(({ BrowserWindow }, url) => { new BrowserWindow({ show: false }).loadURL(url) }, url),
    ])
    const errors: string[] = []
    phone.on('pageerror', e => errors.push(e.message))
    await phone.waitForSelector('#picker', { state: 'attached' })
    await phone.setInputFiles('#picker', [
      { name: fileName, mimeType: 'image/png', buffer: Buffer.from(PNG_1x1_B64, 'base64') },
      { name: `${batchPrefix}-new.txt`, mimeType: 'text/plain', buffer: Buffer.from(`fresh ${batchPrefix}`) },
    ])
    await expect(phone.locator('.status', { hasText: 'Already in library' })).toHaveCount(1)
    await expect(phone.locator('.status', { hasText: 'Sent' })).toHaveCount(1)
    await expect(phone.locator('#doneMsg')).toHaveText('All uploaded: 1 new, 1 already in your library. Pick more or close this tab.')
    expect(errors).toEqual([])
    await phone.close()
  })
})
