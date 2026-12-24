// Plain-text rendering of a Tiptap/ProseMirror document. Shared by the
// journal .txt export (journalExport.ts) and the searchable plain_text column
// (db/queries/entries.ts) so both see the same words.

interface TiptapNode {
  type: string
  text?: string
  content?: TiptapNode[]
  attrs?: Record<string, unknown>
}

// Leaf block types that end a line. Wrapper/container types (doc, bulletList,
// orderedList, listItem) hold other blocks but aren't themselves lines, so
// they're walked without flushing — otherwise every list item would leave a
// spurious blank line behind from its container closing.
const LINE_BREAK_TYPES = new Set(['paragraph', 'heading', 'blockquote', 'codeBlock'])

// Marks (bold, italic, etc.) carry no meaning in flat text, so only text
// content and leaf block boundaries are kept, each becoming a line. Written
// without a Tiptap dependency since the main process only needs this one
// narrow conversion.
export function extractPlainText(doc: TiptapNode): string {
  const blocks: string[] = []
  let current = ''
  const walk = (node: TiptapNode) => {
    if (node.type === 'text') { current += node.text ?? ''; return }
    if (node.type === 'hardBreak') { current += '\n'; return }
    // A file chip (journalExtensions.ts EntryRef) reads as its title in brackets.
    if (node.type === 'entryRef') { current += `[${String(node.attrs?.title ?? '')}]`; return }
    for (const child of node.content ?? []) walk(child)
    if (LINE_BREAK_TYPES.has(node.type)) { blocks.push(current); current = '' }
  }
  walk(doc)
  if (current) blocks.push(current)
  return blocks.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

// Same, from the stored JSON string; null for no document or unparseable JSON.
export function plainTextFromJson(json: string | null | undefined): string | null {
  if (!json) return null
  try { return extractPlainText(JSON.parse(json)) } catch { return null }
}
