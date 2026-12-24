// Journal links: files inserted into the text as chips, and names from the
// People tab highlighted (both from TODO.org).
import { test, expect } from '@playwright/test'
import { launchApp, seed, reload, gotoTab, type AppHandle } from './suite-helpers'

let h: AppHandle
let photoId: number
let annaId: number

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  h = await launchApp()
  const s = await seed(h.win, [], [
    { type: 'photo', timestamp: Date.UTC(2024, 5, 1, 12), title: 'Beach sunset' },
    { type: 'photo', timestamp: Date.UTC(2024, 5, 2, 12), title: 'Harbour boats' },
  ])
  photoId = s.entries[0].id
  annaId = await h.win.evaluate(async () => (await (window as any).api.people.create({ kind: 'person', name: 'Anna Smith', color: '#e11d48' })).id)
  await h.win.evaluate(() => (window as any).api.people.create({ kind: 'person', name: 'Bob Jones', color: '#2563eb' }))
  await reload(h.win)
})
test.afterAll(async () => { await h?.close() })

const api = <T>(method: string, ...args: unknown[]) => h.win.evaluate(async ({ method, args }) => {
  const [ns, fn] = method.split('.')
  return (window as any).api[ns][fn](...args)
}, { method, args }) as Promise<T>

test('typing [[ inserts a file chip; saving references the file', async () => {
  await h.win.getByRole('button', { name: '+ Journal' }).click()
  await h.win.getByPlaceholder('Title (optional)').fill('Day at the coast')
  await h.win.locator('.ProseMirror').click()
  await h.win.keyboard.type('Went with Anna to see ')
  await h.win.keyboard.type('[[')
  const search = h.win.getByPlaceholder('Search library…')
  await expect(search).toBeVisible()
  await search.fill('Beach')
  await h.win.getByText('Beach sunset', { exact: false }).last().click()
  await h.win.getByRole('button', { name: /^Add/ }).click()
  const chip = h.win.locator('.ProseMirror .entry-ref')
  await expect(chip).toHaveCount(1)
  await expect(chip).toContainText('Beach sunset')
  await expect(h.win.locator('.ProseMirror')).not.toContainText('[[')
  // The name is highlighted while editing, too.
  await expect(h.win.locator('.ProseMirror .person-mention')).toHaveText('Anna')
  await h.win.keyboard.type('and Bob Jones.')
  await expect(h.win.locator('.ProseMirror .person-mention')).toHaveCount(2)
  await h.win.getByRole('button', { name: 'Create' }).click()
  await expect(h.win.getByPlaceholder('Title (optional)')).not.toBeVisible()

  const journal = (await api<{ id: number; title: string }[]>('entries.listAll', { filters: { text: 'Day at the coast' }, sortBy: 'date', sortDir: 'desc' }))[0]
  expect(journal).toBeTruthy()
  expect((await api<{ id: number }[]>('entries.references', journal.id)).map(e => e.id)).toEqual([photoId])
  expect((await api<{ id: number }[]>('entries.referencedBy', photoId)).map(e => e.id)).toEqual([journal.id])
  // The chip's title is part of the searchable text and the .txt mirror.
  expect(await api<number>('entries.listAllCount', { filters: { text: '[Beach sunset]' } })).toBe(1)
})

test('in the journal view, the chip opens the file and the name opens the person', async () => {
  await gotoTab(h.win, 'Files')
  await h.win.locator('[data-entry-id]', { hasText: 'Day at the coast' }).last().dblclick()
  const view = h.win.locator('.journal-view')
  await expect(view.locator('.entry-ref')).toContainText('Beach sunset')
  await expect(view.locator('.person-mention')).toHaveCount(2)

  await view.locator('.entry-ref').click()
  await expect(h.win.locator('button[title="Change date"]')).toBeVisible()   // the photo's modal
  await expect(h.win.getByText('Referenced In')).toBeVisible()
  await h.win.getByText('Day at the coast', { exact: true }).last().click()     // back to the journal
  await view.locator('.person-mention', { hasText: 'Anna' }).click()
  // People tab, with Anna's sheet open.
  await expect(h.win.getByRole('button', { name: 'People', exact: true })).toBeVisible()
  await expect(h.win.locator(`input[value="Anna Smith"]`).first()).toBeVisible()
  expect(annaId).toBeGreaterThan(0)
})

test('a deleted person stops being highlighted', async () => {
  await api('people.delete', annaId)
  await reload(h.win)
  await gotoTab(h.win, 'Files')
  await h.win.locator('[data-entry-id]', { hasText: 'Day at the coast' }).last().dblclick()
  await expect(h.win.locator('.journal-view .person-mention')).toHaveCount(1)   // only Bob Jones
})

test('a chip whose file was deleted is struck through, opens nothing, and the journal still saves', async () => {
  await api('entries.delete', [photoId])
  await reload(h.win)
  await gotoTab(h.win, 'Files')
  await h.win.locator('[data-entry-id]', { hasText: 'Day at the coast' }).last().dblclick()
  const chip = h.win.locator('.journal-view .entry-ref')
  await expect(chip).toHaveClass(/entry-ref-missing/)
  await chip.click()
  await expect(h.win.locator('.journal-view')).toBeVisible()          // still on the journal
  // Editing and saving used to fail: the chip's id went into entry_references,
  // and the foreign key rejected it.
  await h.win.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(h.win.locator('.ProseMirror .entry-ref.entry-ref-missing')).toHaveCount(1)
  await h.win.locator('.ProseMirror').click()
  await h.win.keyboard.press('End')
  await h.win.keyboard.type(' Edited later.')
  await h.win.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(h.win.getByPlaceholder('Title (optional)')).not.toBeVisible()
  const journal = (await api<{ id: number; plain_text: string }[]>('entries.listAll', { filters: { text: 'Edited later' }, sortBy: 'date', sortDir: 'desc' }))
  expect(journal).toHaveLength(1)
})
