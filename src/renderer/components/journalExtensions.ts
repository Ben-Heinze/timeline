// TipTap extensions for journal entries, shared by the editor (JournalModal)
// and the read-only view (EntryModal's RichTextView).
//
// - EntryRef: an inline chip pointing at another library entry (a photo, a
//   document…), stored in the journal's JSON. Inserted from the editor's
//   "Insert file" button or by typing "[[". In the read-only view a click
//   opens the entry.
// - PeopleHighlight: underlines names from the People tab wherever they appear
//   in the text. Decorations only, so nothing is written into the journal; in
//   the read-only view a click opens that person's profile.
import { Node, Extension, InputRule, mergeAttributes } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { Node as PMNode } from '@tiptap/pm/model'
import type { EntryType } from '../../shared/types'

const TYPE_ICON: Record<string, string> = {
  photo: '🖼', video: '🎞', audio: '🎵', document: '📄', journal: '📓',
}

export interface EntryRefAttrs { id: number; title: string; type: EntryType | string }

export const EntryRef = Node.create<{ onTrigger: (() => void) | null }>({
  name: 'entryRef',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addOptions() { return { onTrigger: null } },

  addAttributes() {
    return {
      id: { default: null, parseHTML: el => Number(el.getAttribute('data-entry-ref')) || null },
      title: { default: '', parseHTML: el => el.getAttribute('data-title') ?? '' },
      type: { default: 'document', parseHTML: el => el.getAttribute('data-type') ?? 'document' },
    }
  },

  parseHTML() { return [{ tag: 'span[data-entry-ref]' }] },

  renderHTML({ node, HTMLAttributes }) {
    const { id, title, type } = node.attrs as EntryRefAttrs
    return ['span', mergeAttributes(HTMLAttributes, {
      'data-entry-ref': String(id), 'data-title': title, 'data-type': type,
      class: 'entry-ref', title: `Open ${title}`,
    }), `${TYPE_ICON[type] ?? '📎'} ${title}`]
  },

  renderText({ node }) { return `[${(node.attrs as EntryRefAttrs).title}]` },

  // "[[" opens the file picker; the brackets are removed.
  addInputRules() {
    const onTrigger = this.options.onTrigger
    if (!onTrigger) return []
    return [new InputRule({
      find: /\[\[$/,
      handler: ({ range, chain }) => { chain().deleteRange(range).run(); setTimeout(onTrigger, 0) },
    })]
  },
})

/** Ids of every file chip in a journal document (TipTap JSON). */
export function entryRefIds(doc: unknown): number[] {
  const out = new Set<number>()
  const walk = (n: any) => {
    if (!n || typeof n !== 'object') return
    if (n.type === 'entryRef' && Number.isInteger(n.attrs?.id)) out.add(n.attrs.id)
    if (Array.isArray(n.content)) n.content.forEach(walk)
  }
  walk(doc)
  return [...out]
}

// ── People ──────────────────────────────────────────────────────────────────

export interface NamedPerson { id: number; name: string; color: string }

export const peopleHighlightKey = new PluginKey<DecorationSet>('peopleHighlight')

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Names to look for: each full name, plus a first name when no one else
 *  shares it (so "Anna" finds Anna Smith, unless there are two Annas). */
export function nameIndex(people: NamedPerson[]): Map<string, NamedPerson> {
  const map = new Map<string, NamedPerson>()
  const firstCount = new Map<string, number>()
  for (const p of people) {
    const first = p.name.trim().split(/\s+/)[0]?.toLowerCase()
    if (first) firstCount.set(first, (firstCount.get(first) ?? 0) + 1)
  }
  for (const p of people) {
    const full = p.name.trim().replace(/\s+/g, ' ')
    if (full.length >= 2) map.set(full.toLowerCase(), p)
  }
  for (const p of people) {
    const first = p.name.trim().split(/\s+/)[0]
    if (first && first.length >= 3 && firstCount.get(first.toLowerCase()) === 1 && !map.has(first.toLowerCase())) map.set(first.toLowerCase(), p)
  }
  return map
}

function buildDecorations(doc: PMNode, people: NamedPerson[]): DecorationSet {
  const index = nameIndex(people)
  if (index.size === 0) return DecorationSet.empty
  // Longest first so "Anna Smith" wins over "Anna"; whole words only.
  const names = [...index.keys()].sort((a, b) => b.length - a.length).map(n => escapeRe(n).replace(/ /g, '\\s+'))
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(${names.join('|')})(?![\\p{L}\\p{N}])`, 'giu')
  const decos: Decoration[] = []
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return
    for (const m of node.text.matchAll(re)) {
      const person = index.get(m[1].toLowerCase().replace(/\s+/g, ' '))
      if (!person || m.index == null) continue
      decos.push(Decoration.inline(pos + m.index, pos + m.index + m[0].length, {
        class: 'person-mention',
        'data-person-id': String(person.id),
        style: `--person-color: ${person.color}`,
        title: person.name,
      }))
    }
  })
  return DecorationSet.create(doc, decos)
}

export const PeopleHighlight = Extension.create<{ getPeople: () => NamedPerson[] }>({
  name: 'peopleHighlight',
  addOptions() { return { getPeople: () => [] } },
  addProseMirrorPlugins() {
    const getPeople = () => this.options.getPeople()
    return [new Plugin<DecorationSet>({
      key: peopleHighlightKey,
      state: {
        init: (_, { doc }) => buildDecorations(doc, getPeople()),
        apply: (tr, old) => (tr.docChanged || tr.getMeta(peopleHighlightKey))
          ? buildDecorations(tr.doc, getPeople())
          : old,
      },
      props: { decorations(state) { return peopleHighlightKey.getState(state) } },
    })]
  },
})

/** Re-run the highlighting after the People list changed. */
export function refreshPeopleHighlight(editor: { state: any; view: any } | null): void {
  if (!editor?.view) return
  editor.view.dispatch(editor.state.tr.setMeta(peopleHighlightKey, true))
}

// ── File chips whose entry was deleted ──────────────────────────────────────

export const missingRefsKey = new PluginKey<DecorationSet>('missingRefs')

function missingDecorations(doc: PMNode, missing: Set<number>): DecorationSet {
  if (missing.size === 0) return DecorationSet.empty
  const decos: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name === 'entryRef' && missing.has(node.attrs.id)) {
      decos.push(Decoration.node(pos, pos + node.nodeSize, {
        class: 'entry-ref-missing', title: 'This file is no longer in the library',
      }))
    }
  })
  return DecorationSet.create(doc, decos)
}

/** Strikes through file chips listed by getMissing(); refresh with refreshMissingRefs. */
export const MissingRefs = Extension.create<{ getMissing: () => Set<number> }>({
  name: 'missingRefs',
  addOptions() { return { getMissing: () => new Set<number>() } },
  addProseMirrorPlugins() {
    const getMissing = () => this.options.getMissing()
    return [new Plugin<DecorationSet>({
      key: missingRefsKey,
      state: {
        init: (_, { doc }) => missingDecorations(doc, getMissing()),
        apply: (tr, old) => (tr.docChanged || tr.getMeta(missingRefsKey))
          ? missingDecorations(tr.doc, getMissing())
          : old,
      },
      props: { decorations(state) { return missingRefsKey.getState(state) } },
    })]
  },
})

export function refreshMissingRefs(editor: { state: any; view: any } | null): void {
  if (!editor?.view) return
  editor.view.dispatch(editor.state.tr.setMeta(missingRefsKey, true))
}
