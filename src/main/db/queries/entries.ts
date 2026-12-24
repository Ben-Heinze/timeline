import { getDb } from '../index'
import { getGroupSubtreeIds } from './groups'
import { bucketExprSql, localBucketRanges, rangeIndex } from './bucketing'
import { plainTextFromJson } from '../../richText'
import type { Entry, Bucket, SearchFilters, DuplicateGroup, PageParams, MonthBucket } from '../../../shared/types'

// Selecting a group includes its whole subtree. Ids come from our own table,
// so inlining them keeps the queries on named parameters only.
function groupFilterSql(groupId: number): string {
  return `group_id IN (${getGroupSubtreeIds(groupId).join(', ')})`
}

export function getHistogram(from: number, to: number, zoomLevel: string, groupId?: number): Bucket[] {
  const ranges = localBucketRanges(zoomLevel, from, to)
  if (ranges) {
    // Bucket in JS: one indexed range scan, no per-row local-time conversion.
    const rows = getDb().prepare(`
      SELECT timestamp, group_id, type FROM entries
      WHERE timestamp >= :from AND timestamp < :to${groupId != null ? ` AND ${groupFilterSql(groupId)}` : ''}
      ORDER BY timestamp
    `).raw().all({ from, to }) as [number, number | null, string][]
    // Rows arrive in timestamp order (index scan), so the bucket only moves
    // forward: track it with a cursor instead of searching per row, and key the
    // per-bucket tallies by group and type.
    const out: Bucket[] = []
    let i = -1, end = -Infinity
    let tally = new Map<string, Bucket>()
    const flush = () => { for (const b of tally.values()) out.push(b); tally = new Map() }
    for (const [ts, gid, type] of rows) {
      if (ts >= end) {
        flush()
        i = rangeIndex(ranges, ts)
        if (i < 0) { end = -Infinity; continue }
        end = ranges[i][1]
      }
      const key = gid == null ? type : type + gid
      const b = tally.get(key)
      if (b) b.count++
      else tally.set(key, { bucket_start: ranges[i][0], group_id: gid, type: type as Bucket['type'], count: 1 })
    }
    flush()
    return out
  }
  const bucketExpr = bucketExprSql(zoomLevel)

  const sql = `
    SELECT
      ${bucketExpr} AS bucket_start,
      group_id,
      type,
      COUNT(*) AS count
    FROM entries
    WHERE timestamp >= :from AND timestamp < :to${groupId != null ? ` AND ${groupFilterSql(groupId)}` : ''}
    GROUP BY bucket_start, group_id, type
    ORDER BY bucket_start
  `
  return getDb().prepare(sql).all({ from, to }) as Bucket[]
}

export function getEntriesForDay(dateMs: number): Entry[] {
  const end = dateMs + 86_400_000
  return getDb().prepare(`
    SELECT * FROM entries
    WHERE timestamp >= ? AND timestamp < ?
    ORDER BY timestamp
  `).all(dateMs, end) as Entry[]
}

export function getEntriesForPeriod(from: number, to: number, groupId?: number): Entry[] {
  if (groupId != null) {
    return getDb().prepare(
      `SELECT * FROM entries WHERE timestamp >= ? AND timestamp < ? AND ${groupFilterSql(groupId)} ORDER BY timestamp`
    ).all(from, to) as Entry[]
  }
  return getDb().prepare(
    `SELECT * FROM entries WHERE timestamp >= ? AND timestamp < ? ORDER BY timestamp`
  ).all(from, to) as Entry[]
}

export function getDataExtent(): { min: number; max: number } | null {
  const row = getDb().prepare(`SELECT MIN(timestamp) AS min, MAX(timestamp) AS max FROM entries`).get() as { min: number | null; max: number | null }
  if (row.min == null) return null
  return { min: row.min, max: row.max! }
}

export function getEntry(id: number): Entry | null {
  return getDb().prepare('SELECT * FROM entries WHERE id = ?').get(id) as Entry | null
}

export function updateEntry(id: number, patch: Partial<Omit<Entry, 'id'>>): void {
  // Keep the searchable plain_text in step with the journal body.
  const row: Record<string, unknown> = { ...patch }
  if (patch.rich_text_json !== undefined) row.plain_text = plainTextFromJson(patch.rich_text_json)
  const fields = Object.keys(row).map(k => `${k} = @${k}`).join(', ')
  getDb().prepare(`UPDATE entries SET ${fields} WHERE id = @id`).run({ ...row, id })
}

export function deleteEntries(ids: number[]): void {
  if (ids.length === 0) return
  const placeholders = ids.map(() => '?').join(', ')
  getDb().prepare(`DELETE FROM entries WHERE id IN (${placeholders})`).run(...ids)
}

// Shared FROM/WHERE for the Files view: optional group scope plus the same
// search filters the search bar produces, so the listing, its count and its
// month headers always agree on which entries are in view.
interface ListScope { groupId?: number; filters?: SearchFilters | null }

function buildListScopeSql(opts: ListScope): { fromSql: string; whereSql: string; params: Record<string, unknown>; groupSql: string } {
  const f = buildSearchFilterSql(opts.filters ?? {})
  const clauses: string[] = []
  if (f.whereSql) clauses.push(f.whereSql.replace(/^WHERE /, ''))
  if (opts.groupId != null) clauses.push(`e.${groupFilterSql(opts.groupId)}`)
  return {
    fromSql: `entries e LEFT JOIN groups g ON g.id = e.group_id ${f.tagJoin}`,
    whereSql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params: f.params,
    // The tag-filter join can yield one row per matching tag; collapse those.
    // Left off otherwise so the plain listing keeps using the timestamp index.
    groupSql: f.tagJoin ? 'GROUP BY e.id' : '',
  }
}

export function listAllEntries(opts: ListScope & {
  sortBy: 'date' | 'title' | 'type' | 'tag'
  sortDir: 'asc' | 'desc'
} & Partial<PageParams>): Entry[] {
  const dir = opts.sortDir === 'asc' ? 'ASC' : 'DESC'
  const { fromSql, whereSql, params, groupSql } = buildListScopeSql(opts)
  // Pagination is optional: callers that omit limit/offset (or pass a non-number)
  // get the full result set. Binding an undefined @limit would otherwise make
  // SQLite throw "datatype mismatch", so only add the clause when we have a real
  // page to request.
  const paginated = Number.isFinite(opts.limit as number) && Number.isFinite(opts.offset as number)
  const pageSql = paginated ? 'LIMIT @limit OFFSET @offset' : ''
  if (paginated) { params.limit = opts.limit; params.offset = opts.offset }
  // Pages also carry each entry's tag names, alphabetical, for the list view's
  // Tags column (one indexed lookup per row on the page; skipped for full fetches).
  const tagNamesSql = paginated
    ? `, (SELECT group_concat(name, ', ') FROM (SELECT t.name FROM entry_tags x JOIN tags t ON t.id = x.tag_id WHERE x.entry_id = e.id ORDER BY t.name)) AS tag_names`
    : ''

  if (opts.sortBy === 'tag') {
    // Sort by the alphabetically-first tag on each entry; entries with no tags always go last.
    // Aliases differ from the tag *filter* join (et/gt) so both can coexist.
    return getDb().prepare(`
      SELECT e.*${tagNamesSql}
      FROM ${fromSql}
      LEFT JOIN entry_tags sort_et ON sort_et.entry_id = e.id
      LEFT JOIN tags sort_t ON sort_t.id = sort_et.tag_id
      ${whereSql}
      GROUP BY e.id
      ORDER BY
        CASE WHEN MIN(sort_t.name) IS NULL THEN 1 ELSE 0 END ASC,
        MIN(sort_t.name) ${dir},
        e.timestamp DESC, e.id DESC
      ${pageSql}
    `).all(params) as Entry[]
  }

  const col = opts.sortBy === 'date' ? 'e.timestamp' : opts.sortBy === 'title' ? 'e.title' : 'e.type'
  // Ties: same title/type newest first; descending is exactly ascending reversed.
  // Each order matches an index (schema.ts), so deep pages cost what the first does.
  // The id tie-breaker keeps page boundaries stable between offset queries.
  const order = opts.sortBy === 'date'
    ? `e.timestamp ${dir}, e.id ${dir}`
    : dir === 'ASC' ? `${col} ASC, e.timestamp DESC, e.id ASC` : `${col} DESC, e.timestamp ASC, e.id DESC`
  return getDb().prepare(`
    SELECT e.*${tagNamesSql} FROM ${fromSql}
    ${whereSql}
    ${groupSql}
    ORDER BY ${order}
    ${pageSql}
  `).all(params) as Entry[]
}

// Every id in scope, for Select → All: ids only, in no particular order.
export function listAllEntryIds(opts: ListScope): number[] {
  const { fromSql, whereSql, params } = buildListScopeSql(opts)
  return getDb().prepare(`SELECT DISTINCT e.id FROM ${fromSql} ${whereSql}`).pluck().all(params) as number[]
}

export function countAllEntries(opts: ListScope): number {
  const { fromSql, whereSql, params } = buildListScopeSql(opts)
  const row = getDb().prepare(`SELECT COUNT(DISTINCT e.id) AS count FROM ${fromSql} ${whereSql}`).get(params) as { count: number }
  return row.count
}

// Header/row skeleton for the Files view's date sort: how many entries fall in each
// calendar month, without fetching the entries themselves. Same bucket convention as
// the timeline histogram, so "July 2026" here means the same span it means there.
export function getMonthBuckets(opts: ListScope & { sortDir: 'asc' | 'desc' }): MonthBucket[] {
  const dir = opts.sortDir === 'asc' ? 'ASC' : 'DESC'
  const { fromSql, whereSql, params } = buildListScopeSql(opts)
  const extent = getDataExtent()
  if (!extent) return []
  const ranges = localBucketRanges('month', extent.min, extent.max + 1)
  if (ranges) {
    // Bucket in JS (see getHistogram): the filters pick the rows, the ranges the months.
    const stamps = getDb().prepare(`
      SELECT DISTINCT e.id, e.timestamp FROM ${fromSql} ${whereSql}
    `).raw().all(params) as [number, number][]
    const counts = new Array<number>(ranges.length).fill(0)
    for (const [, ts] of stamps) {
      const i = rangeIndex(ranges, ts)
      if (i >= 0) counts[i]++
    }
    const out: MonthBucket[] = []
    counts.forEach((count, i) => { if (count > 0) out.push({ bucketStart: ranges[i][0], count }) })
    return opts.sortDir === 'asc' ? out : out.reverse()
  }
  const bucketExpr = bucketExprSql('month', 'e.timestamp')
  const rows = getDb().prepare(`
    SELECT ${bucketExpr} AS bucket_start, COUNT(DISTINCT e.id) AS count
    FROM ${fromSql}
    ${whereSql}
    GROUP BY bucket_start
    ORDER BY bucket_start ${dir}
  `).all(params) as { bucket_start: number; count: number }[]
  return rows.map(r => ({ bucketStart: r.bucket_start, count: r.count }))
}

// "Recently Added" cares about when a file entered the library (created_at),
// not the date on the file itself (timestamp) — a decades-old scanned photo
// imported today still belongs here.
const RECENTLY_ADDED_WINDOW_MS = 30 * 24 * 60 * 60 * 1000

export function getRecentlyAdded(opts: { groupId?: number; limit: number }): Entry[] {
  const since = Date.now() - RECENTLY_ADDED_WINDOW_MS
  const where = [`created_at >= @since`]
  if (opts.groupId != null) where.push(groupFilterSql(opts.groupId))
  return getDb().prepare(`
    SELECT * FROM entries
    WHERE ${where.join(' AND ')}
    ORDER BY created_at DESC
    LIMIT @limit
  `).all({ since, limit: opts.limit }) as Entry[]
}

export function countRecentlyAdded(opts: { groupId?: number }): number {
  const since = Date.now() - RECENTLY_ADDED_WINDOW_MS
  const where = [`created_at >= @since`]
  if (opts.groupId != null) where.push(groupFilterSql(opts.groupId))
  const row = getDb().prepare(`SELECT COUNT(*) AS count FROM entries WHERE ${where.join(' AND ')}`).get({ since }) as { count: number }
  return row.count
}

// ─── Cross-entry references (e.g. files a journal entry calls out) ──────────
// A lightweight link, not an attachment: the referenced entry is untouched and
// owned by itself. Mirrors entry_people in shape.

export function getEntryReferences(entryId: number): Entry[] {
  return getDb().prepare(`
    SELECT e.* FROM entries e
    JOIN entry_references er ON er.ref_entry_id = e.id
    WHERE er.entry_id = ?
    ORDER BY e.timestamp DESC
  `).all(entryId) as Entry[]
}

/** The subset of ids that are still in the library. */
export function existingEntryIds(ids: number[]): number[] {
  const clean = [...new Set(ids)].filter(Number.isInteger)
  if (clean.length === 0) return []
  return getDb().prepare(`SELECT id FROM entries WHERE id IN (${clean.map(() => '?').join(', ')})`).pluck().all(...clean) as number[]
}

export function setEntryReferences(entryId: number, refEntryIds: number[]): Entry[] {
  const db = getDb()
  const ids = refEntryIds.filter(id => id !== entryId)
  db.transaction(() => {
    db.prepare('DELETE FROM entry_references WHERE entry_id = ?').run(entryId)
    // Only ids that still exist: a journal can hold a chip for a since-deleted
    // file, and a foreign-key failure (which OR IGNORE doesn't cover) would
    // otherwise abort the whole save.
    const ins = db.prepare('INSERT OR IGNORE INTO entry_references (entry_id, ref_entry_id) SELECT ?, id FROM entries WHERE id = ?')
    for (const id of ids) ins.run(entryId, id)
  })()
  return getEntryReferences(entryId)
}

// Back-links: entries that reference this one (e.g. "referenced in these journal entries").
export function getEntryReferencedBy(entryId: number): Entry[] {
  return getDb().prepare(`
    SELECT e.* FROM entries e
    JOIN entry_references er ON er.entry_id = e.id
    WHERE er.ref_entry_id = ?
    ORDER BY e.timestamp DESC
  `).all(entryId) as Entry[]
}

// A LIKE pattern matching `text` anywhere, with % and _ taken literally.
// Pair with ESCAPE '\'.
function likeContains(text: string): string {
  return `%${text.replace(/[\\%_]/g, '\\$&')}%`
}

// Copied files are stored as "files/<folders>/<name>"; search what the user
// imported, not the library's own top folder.
const SEARCHABLE_PATH_SQL = `(CASE WHEN e.file_path LIKE 'files/%' THEN substr(e.file_path, 7) ELSE e.file_path END)`

// Every group carrying one of these tags, plus all of their descendants.
function groupsTaggedWithin(tagIds: number[]): number[] {
  const ids = tagIds.map(Number).filter(Number.isInteger)
  if (!ids.length) return []
  const rows = getDb().prepare(`
    WITH RECURSIVE t(id) AS (
      SELECT group_id FROM group_tags WHERE tag_id IN (${ids.map(() => '?').join(', ')})
      UNION
      SELECT g.id FROM groups g JOIN t ON g.parent_id = t.id
    )
    SELECT id FROM t
  `).raw().all(...ids) as [number][]
  return rows.map(r => r[0])
}

function buildSearchFilterSql(filters: SearchFilters): { whereSql: string; tagJoin: string; params: Record<string, unknown> } {
  const where: string[] = []
  const params: Record<string, unknown> = {}

  if (filters.text && filters.text.trim()) {
    // Journals are matched on their plain text, never their stored JSON or the
    // .txt mirror's path; other entries on their path minus the library's own
    // "files/" prefix, which every copied file shares.
    where.push(`(e.title LIKE @text ESCAPE '\\' OR e.plain_text LIKE @text ESCAPE '\\'
      OR (e.type != 'journal' AND ${SEARCHABLE_PATH_SQL} LIKE @text ESCAPE '\\')
      OR g.name LIKE @text ESCAPE '\\')`)
    params.text = likeContains(filters.text.trim())
  }
  if (filters.fileName && filters.fileName.trim()) {
    where.push(`${SEARCHABLE_PATH_SQL} LIKE @fileName ESCAPE '\\'`)
    params.fileName = likeContains(filters.fileName.trim())
  }
  if (filters.types && filters.types.length > 0) {
    const keys = filters.types.map((_, i) => `@type${i}`)
    where.push(`e.type IN (${keys.join(', ')})`)
    filters.types.forEach((t, i) => { params[`type${i}`] = t })
  }
  if (filters.from != null) {
    where.push('e.timestamp >= @from')
    params.from = filters.from
  }
  if (filters.to != null) {
    where.push('e.timestamp <= @to')
    params.to = filters.to
  }

  let tagJoin = ''
  if (filters.tagIds && filters.tagIds.length > 0) {
    const keys = filters.tagIds.map((_, i) => `@tag${i}`)
    filters.tagIds.forEach((id, i) => { params[`tag${i}`] = id })
    tagJoin = `
      LEFT JOIN entry_tags et ON et.entry_id = e.id AND et.tag_id IN (${keys.join(', ')})
    `
    // A tag on a group applies to everything under it, subgroups included —
    // the same way choosing a group shows its whole subtree.
    const groupIds = groupsTaggedWithin(filters.tagIds)
    where.push(groupIds.length
      ? `(et.tag_id IS NOT NULL OR e.group_id IN (${groupIds.join(', ')}))`
      : 'et.tag_id IS NOT NULL')
  }

  return { whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '', tagJoin, params }
}

export function searchEntries(filters: SearchFilters, page: PageParams): Entry[] {
  const { whereSql, tagJoin, params } = buildSearchFilterSql(filters)
  const sql = `
    SELECT DISTINCT e.* FROM entries e
    LEFT JOIN groups g ON g.id = e.group_id
    ${tagJoin}
    ${whereSql}
    ORDER BY e.timestamp DESC
    LIMIT @limit OFFSET @offset
  `
  return getDb().prepare(sql).all({ ...params, limit: page.limit, offset: page.offset }) as Entry[]
}

export function countSearchResults(filters: SearchFilters): number {
  const { whereSql, tagJoin, params } = buildSearchFilterSql(filters)
  // DISTINCT count needs a subquery since the tag join can multiply rows per entry
  const sql = `
    SELECT COUNT(*) AS count FROM (
      SELECT DISTINCT e.id FROM entries e
      LEFT JOIN groups g ON g.id = e.group_id
      ${tagJoin}
      ${whereSql}
    )
  `
  const row = getDb().prepare(sql).get(params) as { count: number }
  return row.count
}

export function insertEntry(entry: Omit<Entry, 'id'>): number {
  const result = getDb().prepare(`
    INSERT INTO entries
      (type, timestamp, title, file_path, thumbnail_small, thumbnail_medium,
       thumbnail_large, duration_seconds, rich_text_json, plain_text, group_id, needs_date_review,
       is_missing, content_hash, original_file_name, import_mode, volume_id, latitude, longitude, gps_scanned, created_at)
    VALUES
      (@type, @timestamp, @title, @file_path, @thumbnail_small, @thumbnail_medium,
       @thumbnail_large, @duration_seconds, @rich_text_json, @plain_text, @group_id, @needs_date_review,
       @is_missing, @content_hash, @original_file_name, @import_mode, @volume_id, @latitude, @longitude, @gps_scanned, @created_at)
  `).run({ ...entry, plain_text: plainTextFromJson(entry.rich_text_json) })
  return result.lastInsertRowid as number
}

export function getEntriesWithLocation(): Entry[] {
  return getDb().prepare(
    `SELECT * FROM entries WHERE latitude IS NOT NULL AND longitude IS NOT NULL ORDER BY timestamp`
  ).all() as Entry[]
}

export function getUnscannedGpsPhotos(): Entry[] {
  return getDb().prepare(
    `SELECT * FROM entries WHERE type = 'photo' AND gps_scanned = 0 AND file_path IS NOT NULL AND is_missing = 0`
  ).all() as Entry[]
}

// Entries a library rescan might need to fix: photos still missing a thumbnail,
// date, or GPS scan, plus every document (whose extension the caller re-checks —
// RAW files imported before RAW support landed were stored as documents).
export function getEntriesNeedingBackfill(): Entry[] {
  return getDb().prepare(`
    SELECT * FROM entries
    WHERE file_path IS NOT NULL AND is_missing = 0
      AND (
        type = 'document'
        OR (type = 'photo' AND (thumbnail_small IS NULL OR needs_date_review = 1 OR gps_scanned = 0))
        OR (type = 'video' AND (thumbnail_small IS NULL OR needs_date_review = 1 OR latitude IS NULL))
      )
    ORDER BY id
  `).all() as Entry[]
}

// Journal entries that predate on-disk text export, or whose export was never
// written (e.g. an interrupted save) — for the rescan backfill pass.
export function getJournalsNeedingFile(): Entry[] {
  return getDb().prepare(`
    SELECT * FROM entries WHERE type = 'journal' AND file_path IS NULL
    ORDER BY id
  `).all() as Entry[]
}

export function getEntriesWithFilePathPrefix(prefix: string): Entry[] {
  return getDb().prepare(
    `SELECT * FROM entries WHERE file_path LIKE ? AND import_mode = 'reference'`
  ).all(`${prefix}%`) as Entry[]
}

export function findEntryByHash(hash: string): Entry | null {
  return getDb().prepare('SELECT * FROM entries WHERE content_hash = ? LIMIT 1').get(hash) as Entry | null
}

export function getAllEntriesWithFilePaths(): Entry[] {
  return getDb().prepare('SELECT * FROM entries WHERE file_path IS NOT NULL').all() as Entry[]
}

// Manually correcting the date is the user asserting it is right, so we also
// clear the needs_date_review flag. Both variants share the id-placeholder shape.
export function setEntriesTimestamp(ids: number[], timestamp: number): void {
  if (ids.length === 0) return
  const placeholders = ids.map(() => '?').join(', ')
  getDb().prepare(
    `UPDATE entries SET timestamp = ?, needs_date_review = 0 WHERE id IN (${placeholders})`
  ).run(timestamp, ...ids)
}

export function shiftEntriesTimestamp(ids: number[], deltaMs: number): void {
  if (ids.length === 0) return
  const placeholders = ids.map(() => '?').join(', ')
  getDb().prepare(
    `UPDATE entries SET timestamp = timestamp + ?, needs_date_review = 0 WHERE id IN (${placeholders})`
  ).run(deltaMs, ...ids)
}

export function markEntriesMissing(ids: number[]): void {
  if (ids.length === 0) return
  const placeholders = ids.map(() => '?').join(', ')
  getDb().prepare(`UPDATE entries SET is_missing = 1 WHERE id IN (${placeholders})`).run(...ids)
}

export function markEntriesFound(ids: number[]): void {
  if (ids.length === 0) return
  const placeholders = ids.map(() => '?').join(', ')
  getDb().prepare(`UPDATE entries SET is_missing = 0 WHERE id IN (${placeholders})`).run(...ids)
}

export function findDuplicatesByHash(): DuplicateGroup[] {
  const rows = getDb().prepare(`
    SELECT content_hash AS key, COUNT(*) AS count, GROUP_CONCAT(id) AS ids
    FROM entries
    WHERE content_hash IS NOT NULL
    GROUP BY content_hash
    HAVING COUNT(*) > 1
  `).all() as { key: string; count: number; ids: string }[]
  return rows.map(r => ({ key: r.key, count: r.count, entryIds: r.ids.split(',').map(Number) }))
}

export function findDuplicatesByNameSize(): DuplicateGroup[] {
  const rows = getDb().prepare(`
    SELECT title AS key, COUNT(*) AS count, GROUP_CONCAT(id) AS ids
    FROM entries
    WHERE title IS NOT NULL
    GROUP BY title
    HAVING COUNT(*) > 1
  `).all() as { key: string; count: number; ids: string }[]
  return rows.map(r => ({ key: r.key, count: r.count, entryIds: r.ids.split(',').map(Number) }))
}
