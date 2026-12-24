"use strict";
const electron = require("electron");
const path = require("path");
const url = require("url");
const fs = require("fs");
const crypto = require("crypto");
const Database = require("better-sqlite3");
const fs$1 = require("fs/promises");
const archiver = require("archiver");
const extractZip = require("extract-zip");
const chokidar = require("chokidar");
const child_process = require("child_process");
const ffmpegStatic = require("ffmpeg-static");
const Module = require("module");
const exifr = require("exifr");
const exiftoolVendored = require("exiftool-vendored");
const http = require("http");
const os = require("os");
const busboy = require("busboy");
const profilesFile = () => path.join(electron.app.getPath("userData"), "profiles.json");
const legacySettingsFile = () => path.join(electron.app.getPath("userData"), "settings.json");
const defaultLibraryDir = () => path.join(electron.app.getPath("userData"), "library");
const librariesRoot = () => path.join(electron.app.getPath("userData"), "libraries");
let cached$1 = null;
function persist(store) {
  fs.writeFileSync(profilesFile(), JSON.stringify(store, null, 2), "utf-8");
}
function migrateFromLegacy() {
  let libPath = defaultLibraryDir();
  try {
    const legacy = JSON.parse(fs.readFileSync(legacySettingsFile(), "utf-8"));
    if (typeof legacy.libraryPath === "string" && legacy.libraryPath) libPath = legacy.libraryPath;
  } catch {
  }
  const store = {
    profiles: [{ id: crypto.randomUUID(), name: "My Timeline", path: libPath }],
    activeId: ""
  };
  store.activeId = store.profiles[0].id;
  return store;
}
function load() {
  if (cached$1) return cached$1;
  try {
    const raw = JSON.parse(fs.readFileSync(profilesFile(), "utf-8"));
    if (Array.isArray(raw.profiles) && raw.profiles.length > 0) {
      if (!raw.profiles.some((p) => p.id === raw.activeId)) raw.activeId = raw.profiles[0].id;
      cached$1 = raw;
      return cached$1;
    }
  } catch {
  }
  cached$1 = migrateFromLegacy();
  persist(cached$1);
  return cached$1;
}
function listProfiles() {
  const s = load();
  return { profiles: s.profiles.map((p) => ({ ...p })), activeId: s.activeId };
}
function getActiveProfile() {
  const s = load();
  return s.profiles.find((p) => p.id === s.activeId) ?? s.profiles[0];
}
function getActiveLibraryPath() {
  return getActiveProfile().path;
}
function createProfileNew(name) {
  const s = load();
  const id = crypto.randomUUID();
  const dir = path.join(librariesRoot(), id);
  fs.mkdirSync(dir, { recursive: true });
  const profile = { id, name: name.trim() || "New Timeline", path: dir };
  s.profiles.push(profile);
  persist(s);
  return { ...profile };
}
function addExistingProfile(name, dir) {
  const s = load();
  const existing = s.profiles.find((p) => path.resolve(p.path) === path.resolve(dir));
  if (existing) return { ...existing };
  const profile = {
    id: crypto.randomUUID(),
    name: name.trim() || path.basename(dir) || "Timeline",
    path: dir
  };
  s.profiles.push(profile);
  persist(s);
  return { ...profile };
}
function switchProfile(id) {
  const s = load();
  const target = s.profiles.find((p) => p.id === id);
  if (!target) throw new Error("Profile not found.");
  s.activeId = id;
  persist(s);
  return { ...target };
}
function renameProfile(id, name) {
  const s = load();
  const p = s.profiles.find((p2) => p2.id === id);
  if (!p) throw new Error("Profile not found.");
  p.name = name.trim() || p.name;
  persist(s);
}
function removeProfile(id) {
  const s = load();
  if (id === s.activeId) throw new Error("Cannot remove the active Timeline. Switch to another first.");
  if (s.profiles.length <= 1) throw new Error("Cannot remove the only Timeline.");
  s.profiles = s.profiles.filter((p) => p.id !== id);
  persist(s);
}
function setActiveProfilePath(newPath) {
  const s = load();
  const p = s.profiles.find((p2) => p2.id === s.activeId);
  if (p) {
    p.path = newPath;
    persist(s);
  }
}
function getLibraryPath() {
  return getActiveLibraryPath();
}
function getFilesPath() {
  return path.join(getLibraryPath(), "files");
}
function getThumbnailPath(size) {
  return path.join(getLibraryPath(), "thumbnails", size);
}
function getSpotifyPath() {
  return path.join(getLibraryPath(), "spotify");
}
function isPathUnder(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || !rel.startsWith("..") && !path.isAbsolute(rel);
}
function ensureLibraryDirs() {
  const dirs = [
    getLibraryPath(),
    getFilesPath(),
    getThumbnailPath("small"),
    getThumbnailPath("medium"),
    getThumbnailPath("large"),
    getSpotifyPath()
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
const LINE_BREAK_TYPES = /* @__PURE__ */ new Set(["paragraph", "heading", "blockquote", "codeBlock"]);
function extractPlainText(doc) {
  const blocks = [];
  let current = "";
  const walk = (node) => {
    if (node.type === "text") {
      current += node.text ?? "";
      return;
    }
    if (node.type === "hardBreak") {
      current += "\n";
      return;
    }
    if (node.type === "entryRef") {
      current += `[${String(node.attrs?.title ?? "")}]`;
      return;
    }
    for (const child of node.content ?? []) walk(child);
    if (LINE_BREAK_TYPES.has(node.type)) {
      blocks.push(current);
      current = "";
    }
  };
  walk(doc);
  if (current) blocks.push(current);
  return blocks.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
function plainTextFromJson(json) {
  if (!json) return null;
  try {
    return extractPlainText(JSON.parse(json));
  } catch {
    return null;
  }
}
function initSchema(db2) {
  db2.exec(`
    CREATE TABLE IF NOT EXISTS groups (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT    NOT NULL,
      parent_id  INTEGER REFERENCES groups(id) ON DELETE SET NULL,
      color      TEXT    NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS entries (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      type              TEXT    NOT NULL CHECK(type IN ('photo','video','audio','document','journal')),
      timestamp         INTEGER NOT NULL,
      title             TEXT,
      file_path         TEXT,
      thumbnail_small   TEXT,
      thumbnail_medium  TEXT,
      thumbnail_large   TEXT,
      duration_seconds  INTEGER,
      rich_text_json    TEXT,
      group_id          INTEGER REFERENCES groups(id) ON DELETE SET NULL,
      needs_date_review INTEGER NOT NULL DEFAULT 0,
      is_missing        INTEGER NOT NULL DEFAULT 0,
      content_hash      TEXT,
      original_file_name TEXT,
      import_mode       TEXT    NOT NULL DEFAULT 'copy',
      latitude          REAL,
      longitude         REAL,
      gps_scanned       INTEGER NOT NULL DEFAULT 0,
      created_at        INTEGER NOT NULL
    );

    -- timestamp first for range scans; group_id and type make it covering for the
    -- timeline histogram (getHistogram), which reads only those three columns.
    CREATE INDEX IF NOT EXISTS idx_entries_ts_group_type ON entries(timestamp, group_id, type);
    CREATE INDEX IF NOT EXISTS idx_entries_group_id  ON entries(group_id);
    CREATE INDEX IF NOT EXISTS idx_entries_group_timestamp ON entries(group_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_entries_created_at ON entries(created_at);

    -- People (and animals) you can tag in photos/videos, each with an info sheet.
    CREATE TABLE IF NOT EXISTS people (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      kind            TEXT    NOT NULL DEFAULT 'person' CHECK(kind IN ('person','animal')),
      name            TEXT    NOT NULL,
      color           TEXT    NOT NULL,
      relationship    TEXT,
      birthday        TEXT,             -- ISO 'YYYY-MM-DD' (a calendar date, not an instant)
      notes           TEXT,
      email           TEXT,
      phone           TEXT,
      address         TEXT,
      species         TEXT,             -- animals only
      breed           TEXT,             -- animals only
      avatar_entry_id INTEGER REFERENCES entries(id) ON DELETE SET NULL,
      created_at      INTEGER NOT NULL
    );

    -- Which people appear in which entries (mirrors entry_tags).
    CREATE TABLE IF NOT EXISTS entry_people (
      entry_id  INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      person_id INTEGER NOT NULL REFERENCES people(id)  ON DELETE CASCADE,
      PRIMARY KEY (entry_id, person_id)
    );

    CREATE INDEX IF NOT EXISTS idx_entry_people_person ON entry_people(person_id);

    -- Lightweight links from one entry (typically a journal) to other entries it
    -- calls out — e.g. photos from the same day — without attaching or copying
    -- the referenced file. Mirrors entry_people.
    CREATE TABLE IF NOT EXISTS entry_references (
      entry_id     INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      ref_entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      PRIMARY KEY (entry_id, ref_entry_id)
    );

    CREATE INDEX IF NOT EXISTS idx_entry_references_ref ON entry_references(ref_entry_id);

    CREATE TABLE IF NOT EXISTS volumes (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      label           TEXT    NOT NULL,
      volume_serial   TEXT    NOT NULL UNIQUE,
      last_mount_path TEXT,
      last_seen_at    INTEGER,
      created_at      INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tags (
      id   INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT    NOT NULL COLLATE NOCASE UNIQUE
    );

    CREATE TABLE IF NOT EXISTS entry_tags (
      entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      tag_id   INTEGER NOT NULL REFERENCES tags(id)    ON DELETE CASCADE,
      PRIMARY KEY (entry_id, tag_id)
    );

    CREATE TABLE IF NOT EXISTS group_tags (
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      tag_id   INTEGER NOT NULL REFERENCES tags(id)   ON DELETE CASCADE,
      PRIMARY KEY (group_id, tag_id)
    );

    CREATE INDEX IF NOT EXISTS idx_entry_tags_tag ON entry_tags(tag_id);
    CREATE INDEX IF NOT EXISTS idx_group_tags_tag ON group_tags(tag_id);

    CREATE TABLE IF NOT EXISTS events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      title       TEXT    NOT NULL,
      description TEXT,
      color       TEXT    NOT NULL,
      date_from   INTEGER NOT NULL,
      date_to     INTEGER,
      created_at  INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_events_date_from ON events(date_from);

    CREATE TABLE IF NOT EXISTS listening_history (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp    INTEGER NOT NULL,
      track_name   TEXT,
      artist_name  TEXT,
      album_name   TEXT,
      ms_played    INTEGER NOT NULL,
      media_type   TEXT    NOT NULL DEFAULT 'track' CHECK(media_type IN ('track','episode')),
      spotify_uri  TEXT,
      created_at   INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_listening_history_timestamp ON listening_history(timestamp);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_listening_history_dedupe ON listening_history(timestamp, spotify_uri, ms_played);

    -- Precomputed daily rollups of listening_history, keyed by local-calendar-day
    -- (local midnight as a UTC ms, matching bucketExprSql). The timeline's density
    -- ribbon and top-artist queries read these (thousands of rows) instead of
    -- re-aggregating every play with per-row strftime. Rebuilt from scratch on import.
    CREATE TABLE IF NOT EXISTS listening_daily (
      day        INTEGER PRIMARY KEY,
      ms_played  INTEGER NOT NULL,
      play_count INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS listening_artist_daily (
      day         INTEGER NOT NULL,
      artist_name TEXT    NOT NULL,
      ms_played   INTEGER NOT NULL,
      play_count  INTEGER NOT NULL,
      PRIMARY KEY (day, artist_name)
    );

    -- Freshness marker: the listening_history row count the rollups were built from.
    CREATE TABLE IF NOT EXISTS listening_rollup_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- Books & Recipes categories. folder_name is the sanitized lowercase
    -- subfolder under files/books/ or files/recipes/ that copy-mode items in
    -- the category live in; stored (not derived) so on-disk names adopted by
    -- the books-folder import are preserved verbatim.
    CREATE TABLE IF NOT EXISTS shelf_categories (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      kind        TEXT    NOT NULL CHECK(kind IN ('book','recipe')),
      name        TEXT    NOT NULL COLLATE NOCASE,
      folder_name TEXT    NOT NULL COLLATE NOCASE,
      created_at  INTEGER NOT NULL,
      UNIQUE(kind, name),
      UNIQUE(kind, folder_name)
    );

    -- Entries marked as a book or recipe. entry_id as PK makes the kinds
    -- mutually exclusive; marking as the other kind is an upsert.
    CREATE TABLE IF NOT EXISTS shelf_items (
      entry_id    INTEGER PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
      kind        TEXT    NOT NULL CHECK(kind IN ('book','recipe')),
      category_id INTEGER REFERENCES shelf_categories(id) ON DELETE SET NULL,
      added_at    INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_shelf_items_kind ON shelf_items(kind, category_id);
  `);
  applyMigrations(db2);
}
function applyMigrations(db2) {
  const entryCols = new Set(
    db2.prepare("PRAGMA table_info(entries)").all().map((r) => r.name)
  );
  if (!entryCols.has("is_missing")) db2.exec(`ALTER TABLE entries ADD COLUMN is_missing  INTEGER NOT NULL DEFAULT 0`);
  if (!entryCols.has("content_hash")) db2.exec(`ALTER TABLE entries ADD COLUMN content_hash TEXT`);
  if (!entryCols.has("original_file_name")) db2.exec(`ALTER TABLE entries ADD COLUMN original_file_name TEXT`);
  if (!entryCols.has("import_mode")) db2.exec(`ALTER TABLE entries ADD COLUMN import_mode  TEXT NOT NULL DEFAULT 'copy'`);
  if (!entryCols.has("latitude")) db2.exec(`ALTER TABLE entries ADD COLUMN latitude  REAL`);
  if (!entryCols.has("longitude")) db2.exec(`ALTER TABLE entries ADD COLUMN longitude REAL`);
  if (!entryCols.has("gps_scanned")) db2.exec(`ALTER TABLE entries ADD COLUMN gps_scanned INTEGER NOT NULL DEFAULT 0`);
  if (!entryCols.has("volume_id")) db2.exec(`ALTER TABLE entries ADD COLUMN volume_id INTEGER REFERENCES volumes(id) ON DELETE SET NULL`);
  if (!entryCols.has("plain_text")) {
    db2.exec(`ALTER TABLE entries ADD COLUMN plain_text TEXT`);
    const rows = db2.prepare(`SELECT id, rich_text_json FROM entries WHERE rich_text_json IS NOT NULL`).all();
    const set = db2.prepare(`UPDATE entries SET plain_text = ? WHERE id = ?`);
    db2.transaction(() => {
      for (const r of rows) set.run(plainTextFromJson(r.rich_text_json), r.id);
    })();
  }
  db2.exec(`CREATE INDEX IF NOT EXISTS idx_entries_timestamp ON entries(timestamp)`);
  db2.exec(`CREATE INDEX IF NOT EXISTS idx_entries_title_ts ON entries(title, timestamp DESC)`);
  db2.exec(`CREATE INDEX IF NOT EXISTS idx_entries_type_ts ON entries(type, timestamp DESC)`);
  db2.exec(`CREATE INDEX IF NOT EXISTS idx_entries_content_hash ON entries(content_hash)`);
  db2.exec(`CREATE INDEX IF NOT EXISTS idx_entries_volume_id ON entries(volume_id)`);
  const groupCols = new Set(
    db2.prepare("PRAGMA table_info(groups)").all().map((r) => r.name)
  );
  if (!groupCols.has("description")) db2.exec(`ALTER TABLE groups ADD COLUMN description TEXT`);
  if (!groupCols.has("date_from")) db2.exec(`ALTER TABLE groups ADD COLUMN date_from INTEGER`);
  if (!groupCols.has("date_to")) db2.exec(`ALTER TABLE groups ADD COLUMN date_to INTEGER`);
}
let db = null;
function getDb() {
  if (!db) {
    const dbPath = path.join(getLibraryPath(), "timeline.db");
    db = new Database(dbPath);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    db.pragma("foreign_keys = ON");
    initSchema(db);
  }
  return db;
}
function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}
const settingsFile = () => path.join(getLibraryPath(), "settings.json");
const legacyGlobalFile = () => path.join(electron.app.getPath("userData"), "settings.json");
let cached = null;
function migrateWatchedFolders(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((f) => typeof f === "string" ? { path: f, volumeId: null } : f);
}
function readRawSettings() {
  for (const file of [settingsFile(), legacyGlobalFile()]) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf-8"));
    } catch {
    }
  }
  return null;
}
function getSettings() {
  if (cached) return cached;
  const parsed = readRawSettings();
  const base = parsed ?? {};
  cached = {
    // libraryPath is injected from the active profile, never persisted here.
    libraryPath: getLibraryPath(),
    watchedFolders: migrateWatchedFolders(base.watchedFolders),
    duplicateScanMode: base.duplicateScanMode ?? "hash",
    histogramHeight: base.histogramHeight !== void 0 ? base.histogramHeight : 420,
    theme: base.theme ?? "light",
    heatmapScale: base.heatmapScale ?? "log",
    heatmapMaxCount: base.heatmapMaxCount ?? null,
    curveTension: base.curveTension ?? 1,
    fileBrowserHeight: base.fileBrowserHeight ?? base.dayViewHeight ?? 240,
    fileBrowserMode: base.fileBrowserMode ?? base.dayViewMode ?? "medium",
    mapMode: base.mapMode ?? "offline",
    groupSidebarWidth: base.groupSidebarWidth ?? 220,
    eventsPanelWidth: base.eventsPanelWidth ?? 272,
    spotifyPanelWidth: base.spotifyPanelWidth ?? 272,
    spotifyHistoryCollapsed: base.spotifyHistoryCollapsed ?? false,
    touchMode: base.touchMode ?? false,
    uiScale: base.uiScale ?? 1
  };
  return cached;
}
function saveSettings(settings) {
  cached = { ...settings, libraryPath: getLibraryPath() };
  const { libraryPath: _omit, ...toStore } = settings;
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(toStore, null, 2), "utf-8");
}
function invalidateSettingsCache() {
  cached = null;
}
function applyUiScale() {
  const scale = clampUiScale(getSettings().uiScale);
  for (const win of electron.BrowserWindow.getAllWindows()) {
    if (!win.webContents.isDestroyed()) win.webContents.setZoomFactor(scale);
  }
}
function clampUiScale(v) {
  const n = typeof v === "number" && Number.isFinite(v) ? v : 1;
  return Math.min(2, Math.max(0.75, n));
}
function listGroups() {
  return getDb().prepare("SELECT * FROM groups ORDER BY name").all();
}
function getGroupSubtreeIds(rootId) {
  const rows = getDb().prepare(`
    WITH RECURSIVE subtree(id) AS (
      SELECT id FROM groups WHERE id = ?
      UNION
      SELECT g.id FROM groups g JOIN subtree s ON g.parent_id = s.id
    )
    SELECT id FROM subtree
  `).all(rootId);
  return rows.map((r) => r.id);
}
function getGroupDateRange(groupId) {
  const db2 = getDb();
  const group = db2.prepare("SELECT date_from, date_to FROM groups WHERE id = ?").get(groupId);
  if (group?.date_from != null && group.date_to != null) {
    return { from: group.date_from, to: group.date_to };
  }
  const ids = getGroupSubtreeIds(groupId);
  const row = db2.prepare(
    `SELECT MIN(timestamp) AS min, MAX(timestamp) AS max FROM entries WHERE group_id IN (${ids.join(", ")})`
  ).get();
  if (row.min == null) return null;
  return { from: row.min, to: row.max + 1 };
}
function getGroupStatsForPeriod(from, to) {
  return getDb().prepare(`
    SELECT group_id, COUNT(*) AS count, MIN(timestamp) AS first_ts, MAX(timestamp) AS last_ts
    FROM entries
    WHERE group_id IS NOT NULL AND timestamp >= ? AND timestamp < ?
    GROUP BY group_id
  `).all(from, to);
}
function createGroup(data) {
  const db2 = getDb();
  const result = db2.prepare(`
    INSERT INTO groups (name, parent_id, color, description, date_from, date_to, created_at)
    VALUES (@name, @parent_id, @color, @description, @date_from, @date_to, @created_at)
  `).run({
    name: data.name,
    parent_id: data.parent_id,
    color: data.color,
    description: data.description ?? null,
    date_from: data.date_from ?? null,
    date_to: data.date_to ?? null,
    created_at: Date.now()
  });
  return db2.prepare("SELECT * FROM groups WHERE id = ?").get(result.lastInsertRowid);
}
const AUTO_COLORS = [
  "#ef4444",
  "#f97316",
  "#f59e0b",
  "#84cc16",
  "#22c55e",
  "#10b981",
  "#06b6d4",
  "#3b82f6",
  "#8b5cf6",
  "#ec4899",
  "#6b7280",
  "#78716c"
];
function autoColor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = h * 31 + name.charCodeAt(i) | 0;
  return AUTO_COLORS[Math.abs(h) % AUTO_COLORS.length];
}
function findOrCreateGroupPath(segments) {
  const db2 = getDb();
  let parentId = null;
  for (const name of segments) {
    const existing = parentId === null ? db2.prepare("SELECT id FROM groups WHERE parent_id IS NULL AND name = ? COLLATE NOCASE").get(name) : db2.prepare("SELECT id FROM groups WHERE parent_id = ? AND name = ? COLLATE NOCASE").get(parentId, name);
    if (existing) {
      parentId = existing.id;
    } else {
      const result = db2.prepare(`
        INSERT INTO groups (name, parent_id, color, created_at)
        VALUES (?, ?, ?, ?)
      `).run(name, parentId, autoColor(name), Date.now());
      parentId = result.lastInsertRowid;
    }
  }
  return parentId;
}
function updateGroup(id, patch) {
  const db2 = getDb();
  const fields = Object.keys(patch).map((k) => `${k} = @${k}`).join(", ");
  db2.prepare(`UPDATE groups SET ${fields} WHERE id = @id`).run({ ...patch, id });
  return db2.prepare("SELECT * FROM groups WHERE id = ?").get(id);
}
function deleteGroup(id) {
  getDb().prepare("DELETE FROM groups WHERE id = ?").run(id);
}
function assignEntriesToGroup(groupId, entryIds) {
  if (entryIds.length === 0) return;
  const db2 = getDb();
  const stmt = db2.prepare("UPDATE entries SET group_id = ? WHERE id = ?");
  db2.transaction((ids) => {
    for (const id of ids) stmt.run(groupId, id);
  })(entryIds);
}
function removeEntriesFromGroup(entryIds) {
  if (entryIds.length === 0) return;
  const placeholders = entryIds.map(() => "?").join(", ");
  getDb().prepare(`
    UPDATE entries
    SET group_id = (SELECT parent_id FROM groups WHERE groups.id = entries.group_id)
    WHERE id IN (${placeholders}) AND group_id IS NOT NULL
  `).run(...entryIds);
}
function assignEntriesForPeriod(groupId, from, to) {
  const result = getDb().prepare(`UPDATE entries SET group_id = ? WHERE timestamp >= ? AND timestamp < ?`).run(groupId, from, to);
  return result.changes;
}
function bucketExprSql(zoomLevel, column = "timestamp") {
  if (zoomLevel === "year") {
    return `CAST(strftime('%s', strftime('%Y', datetime(${column}/1000, 'unixepoch', 'localtime')) || '-01-01', 'utc') AS INTEGER) * 1000`;
  }
  if (zoomLevel === "month") {
    return `CAST(strftime('%s', strftime('%Y-%m', datetime(${column}/1000, 'unixepoch', 'localtime')) || '-01', 'utc') AS INTEGER) * 1000`;
  }
  return `CAST(strftime('%s', date(datetime(${column}/1000, 'unixepoch', 'localtime')), 'utc') AS INTEGER) * 1000`;
}
const MAX_RANGE_BUCKETS = 2e4;
function localBucketRanges(zoomLevel, from, to) {
  if (!(to > from)) return [];
  const d = new Date(from);
  const first = zoomLevel === "year" ? new Date(d.getFullYear(), 0, 1) : zoomLevel === "month" ? new Date(d.getFullYear(), d.getMonth(), 1) : new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const next = (x) => zoomLevel === "year" ? new Date(x.getFullYear() + 1, 0, 1) : zoomLevel === "month" ? new Date(x.getFullYear(), x.getMonth() + 1, 1) : new Date(x.getFullYear(), x.getMonth(), x.getDate() + 1);
  const out = [];
  for (let cur = first; cur.getTime() < to; ) {
    const n = next(cur);
    out.push([cur.getTime(), n.getTime()]);
    if (out.length > MAX_RANGE_BUCKETS) return null;
    cur = n;
  }
  return out;
}
function rangeIndex(ranges, ts) {
  let lo = 0, hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = lo + hi >> 1;
    if (ts < ranges[mid][0]) hi = mid - 1;
    else if (ts >= ranges[mid][1]) lo = mid + 1;
    else return mid;
  }
  return -1;
}
function groupFilterSql(groupId) {
  return `group_id IN (${getGroupSubtreeIds(groupId).join(", ")})`;
}
function getHistogram(from, to, zoomLevel, groupId) {
  const ranges = localBucketRanges(zoomLevel, from, to);
  if (ranges) {
    const rows = getDb().prepare(`
      SELECT timestamp, group_id, type FROM entries
      WHERE timestamp >= :from AND timestamp < :to${groupId != null ? ` AND ${groupFilterSql(groupId)}` : ""}
      ORDER BY timestamp
    `).raw().all({ from, to });
    const out = [];
    let i = -1, end = -Infinity;
    let tally = /* @__PURE__ */ new Map();
    const flush = () => {
      for (const b of tally.values()) out.push(b);
      tally = /* @__PURE__ */ new Map();
    };
    for (const [ts, gid, type] of rows) {
      if (ts >= end) {
        flush();
        i = rangeIndex(ranges, ts);
        if (i < 0) {
          end = -Infinity;
          continue;
        }
        end = ranges[i][1];
      }
      const key2 = gid == null ? type : type + gid;
      const b = tally.get(key2);
      if (b) b.count++;
      else tally.set(key2, { bucket_start: ranges[i][0], group_id: gid, type, count: 1 });
    }
    flush();
    return out;
  }
  const bucketExpr = bucketExprSql(zoomLevel);
  const sql = `
    SELECT
      ${bucketExpr} AS bucket_start,
      group_id,
      type,
      COUNT(*) AS count
    FROM entries
    WHERE timestamp >= :from AND timestamp < :to${groupId != null ? ` AND ${groupFilterSql(groupId)}` : ""}
    GROUP BY bucket_start, group_id, type
    ORDER BY bucket_start
  `;
  return getDb().prepare(sql).all({ from, to });
}
function getEntriesForDay(dateMs) {
  const end = dateMs + 864e5;
  return getDb().prepare(`
    SELECT * FROM entries
    WHERE timestamp >= ? AND timestamp < ?
    ORDER BY timestamp
  `).all(dateMs, end);
}
function getEntriesForPeriod(from, to, groupId) {
  if (groupId != null) {
    return getDb().prepare(
      `SELECT * FROM entries WHERE timestamp >= ? AND timestamp < ? AND ${groupFilterSql(groupId)} ORDER BY timestamp`
    ).all(from, to);
  }
  return getDb().prepare(
    `SELECT * FROM entries WHERE timestamp >= ? AND timestamp < ? ORDER BY timestamp`
  ).all(from, to);
}
function getDataExtent() {
  const row = getDb().prepare(`SELECT MIN(timestamp) AS min, MAX(timestamp) AS max FROM entries`).get();
  if (row.min == null) return null;
  return { min: row.min, max: row.max };
}
function getEntry(id) {
  return getDb().prepare("SELECT * FROM entries WHERE id = ?").get(id);
}
function updateEntry(id, patch) {
  const row = { ...patch };
  if (patch.rich_text_json !== void 0) row.plain_text = plainTextFromJson(patch.rich_text_json);
  const fields = Object.keys(row).map((k) => `${k} = @${k}`).join(", ");
  getDb().prepare(`UPDATE entries SET ${fields} WHERE id = @id`).run({ ...row, id });
}
function deleteEntries(ids) {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(", ");
  getDb().prepare(`DELETE FROM entries WHERE id IN (${placeholders})`).run(...ids);
}
function buildListScopeSql(opts) {
  const f = buildSearchFilterSql(opts.filters ?? {});
  const clauses = [];
  if (f.whereSql) clauses.push(f.whereSql.replace(/^WHERE /, ""));
  if (opts.groupId != null) clauses.push(`e.${groupFilterSql(opts.groupId)}`);
  return {
    fromSql: `entries e LEFT JOIN groups g ON g.id = e.group_id ${f.tagJoin}`,
    whereSql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    params: f.params,
    // The tag-filter join can yield one row per matching tag; collapse those.
    // Left off otherwise so the plain listing keeps using the timestamp index.
    groupSql: f.tagJoin ? "GROUP BY e.id" : ""
  };
}
function listAllEntries(opts) {
  const dir = opts.sortDir === "asc" ? "ASC" : "DESC";
  const { fromSql, whereSql, params, groupSql } = buildListScopeSql(opts);
  const paginated = Number.isFinite(opts.limit) && Number.isFinite(opts.offset);
  const pageSql = paginated ? "LIMIT @limit OFFSET @offset" : "";
  if (paginated) {
    params.limit = opts.limit;
    params.offset = opts.offset;
  }
  const tagNamesSql = paginated ? `, (SELECT group_concat(name, ', ') FROM (SELECT t.name FROM entry_tags x JOIN tags t ON t.id = x.tag_id WHERE x.entry_id = e.id ORDER BY t.name)) AS tag_names` : "";
  if (opts.sortBy === "tag") {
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
    `).all(params);
  }
  const col = opts.sortBy === "date" ? "e.timestamp" : opts.sortBy === "title" ? "e.title" : "e.type";
  const order = opts.sortBy === "date" ? `e.timestamp ${dir}, e.id ${dir}` : dir === "ASC" ? `${col} ASC, e.timestamp DESC, e.id ASC` : `${col} DESC, e.timestamp ASC, e.id DESC`;
  return getDb().prepare(`
    SELECT e.*${tagNamesSql} FROM ${fromSql}
    ${whereSql}
    ${groupSql}
    ORDER BY ${order}
    ${pageSql}
  `).all(params);
}
function listAllEntryIds(opts) {
  const { fromSql, whereSql, params } = buildListScopeSql(opts);
  return getDb().prepare(`SELECT DISTINCT e.id FROM ${fromSql} ${whereSql}`).pluck().all(params);
}
function countAllEntries(opts) {
  const { fromSql, whereSql, params } = buildListScopeSql(opts);
  const row = getDb().prepare(`SELECT COUNT(DISTINCT e.id) AS count FROM ${fromSql} ${whereSql}`).get(params);
  return row.count;
}
function getMonthBuckets(opts) {
  const dir = opts.sortDir === "asc" ? "ASC" : "DESC";
  const { fromSql, whereSql, params } = buildListScopeSql(opts);
  const extent = getDataExtent();
  if (!extent) return [];
  const ranges = localBucketRanges("month", extent.min, extent.max + 1);
  if (ranges) {
    const stamps = getDb().prepare(`
      SELECT DISTINCT e.id, e.timestamp FROM ${fromSql} ${whereSql}
    `).raw().all(params);
    const counts = new Array(ranges.length).fill(0);
    for (const [, ts] of stamps) {
      const i = rangeIndex(ranges, ts);
      if (i >= 0) counts[i]++;
    }
    const out = [];
    counts.forEach((count, i) => {
      if (count > 0) out.push({ bucketStart: ranges[i][0], count });
    });
    return opts.sortDir === "asc" ? out : out.reverse();
  }
  const bucketExpr = bucketExprSql("month", "e.timestamp");
  const rows = getDb().prepare(`
    SELECT ${bucketExpr} AS bucket_start, COUNT(DISTINCT e.id) AS count
    FROM ${fromSql}
    ${whereSql}
    GROUP BY bucket_start
    ORDER BY bucket_start ${dir}
  `).all(params);
  return rows.map((r) => ({ bucketStart: r.bucket_start, count: r.count }));
}
const RECENTLY_ADDED_WINDOW_MS = 30 * 24 * 60 * 60 * 1e3;
function getRecentlyAdded(opts) {
  const since = Date.now() - RECENTLY_ADDED_WINDOW_MS;
  const where = [`created_at >= @since`];
  if (opts.groupId != null) where.push(groupFilterSql(opts.groupId));
  return getDb().prepare(`
    SELECT * FROM entries
    WHERE ${where.join(" AND ")}
    ORDER BY created_at DESC
    LIMIT @limit
  `).all({ since, limit: opts.limit });
}
function countRecentlyAdded(opts) {
  const since = Date.now() - RECENTLY_ADDED_WINDOW_MS;
  const where = [`created_at >= @since`];
  if (opts.groupId != null) where.push(groupFilterSql(opts.groupId));
  const row = getDb().prepare(`SELECT COUNT(*) AS count FROM entries WHERE ${where.join(" AND ")}`).get({ since });
  return row.count;
}
function getEntryReferences(entryId) {
  return getDb().prepare(`
    SELECT e.* FROM entries e
    JOIN entry_references er ON er.ref_entry_id = e.id
    WHERE er.entry_id = ?
    ORDER BY e.timestamp DESC
  `).all(entryId);
}
function existingEntryIds(ids) {
  const clean = [...new Set(ids)].filter(Number.isInteger);
  if (clean.length === 0) return [];
  return getDb().prepare(`SELECT id FROM entries WHERE id IN (${clean.map(() => "?").join(", ")})`).pluck().all(...clean);
}
function setEntryReferences(entryId, refEntryIds) {
  const db2 = getDb();
  const ids = refEntryIds.filter((id) => id !== entryId);
  db2.transaction(() => {
    db2.prepare("DELETE FROM entry_references WHERE entry_id = ?").run(entryId);
    const ins = db2.prepare("INSERT OR IGNORE INTO entry_references (entry_id, ref_entry_id) SELECT ?, id FROM entries WHERE id = ?");
    for (const id of ids) ins.run(entryId, id);
  })();
  return getEntryReferences(entryId);
}
function getEntryReferencedBy(entryId) {
  return getDb().prepare(`
    SELECT e.* FROM entries e
    JOIN entry_references er ON er.entry_id = e.id
    WHERE er.ref_entry_id = ?
    ORDER BY e.timestamp DESC
  `).all(entryId);
}
function likeContains(text) {
  return `%${text.replace(/[\\%_]/g, "\\$&")}%`;
}
const SEARCHABLE_PATH_SQL = `(CASE WHEN e.file_path LIKE 'files/%' THEN substr(e.file_path, 7) ELSE e.file_path END)`;
function groupsTaggedWithin(tagIds) {
  const ids = tagIds.map(Number).filter(Number.isInteger);
  if (!ids.length) return [];
  const rows = getDb().prepare(`
    WITH RECURSIVE t(id) AS (
      SELECT group_id FROM group_tags WHERE tag_id IN (${ids.map(() => "?").join(", ")})
      UNION
      SELECT g.id FROM groups g JOIN t ON g.parent_id = t.id
    )
    SELECT id FROM t
  `).raw().all(...ids);
  return rows.map((r) => r[0]);
}
function buildSearchFilterSql(filters) {
  const where = [];
  const params = {};
  if (filters.text && filters.text.trim()) {
    where.push(`(e.title LIKE @text ESCAPE '\\' OR e.plain_text LIKE @text ESCAPE '\\'
      OR (e.type != 'journal' AND ${SEARCHABLE_PATH_SQL} LIKE @text ESCAPE '\\')
      OR g.name LIKE @text ESCAPE '\\')`);
    params.text = likeContains(filters.text.trim());
  }
  if (filters.fileName && filters.fileName.trim()) {
    where.push(`${SEARCHABLE_PATH_SQL} LIKE @fileName ESCAPE '\\'`);
    params.fileName = likeContains(filters.fileName.trim());
  }
  if (filters.types && filters.types.length > 0) {
    const keys = filters.types.map((_, i) => `@type${i}`);
    where.push(`e.type IN (${keys.join(", ")})`);
    filters.types.forEach((t, i) => {
      params[`type${i}`] = t;
    });
  }
  if (filters.from != null) {
    where.push("e.timestamp >= @from");
    params.from = filters.from;
  }
  if (filters.to != null) {
    where.push("e.timestamp <= @to");
    params.to = filters.to;
  }
  let tagJoin = "";
  if (filters.tagIds && filters.tagIds.length > 0) {
    const keys = filters.tagIds.map((_, i) => `@tag${i}`);
    filters.tagIds.forEach((id, i) => {
      params[`tag${i}`] = id;
    });
    tagJoin = `
      LEFT JOIN entry_tags et ON et.entry_id = e.id AND et.tag_id IN (${keys.join(", ")})
    `;
    const groupIds = groupsTaggedWithin(filters.tagIds);
    where.push(groupIds.length ? `(et.tag_id IS NOT NULL OR e.group_id IN (${groupIds.join(", ")}))` : "et.tag_id IS NOT NULL");
  }
  return { whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "", tagJoin, params };
}
function searchEntries(filters, page) {
  const { whereSql, tagJoin, params } = buildSearchFilterSql(filters);
  const sql = `
    SELECT DISTINCT e.* FROM entries e
    LEFT JOIN groups g ON g.id = e.group_id
    ${tagJoin}
    ${whereSql}
    ORDER BY e.timestamp DESC
    LIMIT @limit OFFSET @offset
  `;
  return getDb().prepare(sql).all({ ...params, limit: page.limit, offset: page.offset });
}
function countSearchResults(filters) {
  const { whereSql, tagJoin, params } = buildSearchFilterSql(filters);
  const sql = `
    SELECT COUNT(*) AS count FROM (
      SELECT DISTINCT e.id FROM entries e
      LEFT JOIN groups g ON g.id = e.group_id
      ${tagJoin}
      ${whereSql}
    )
  `;
  const row = getDb().prepare(sql).get(params);
  return row.count;
}
function insertEntry(entry) {
  const result = getDb().prepare(`
    INSERT INTO entries
      (type, timestamp, title, file_path, thumbnail_small, thumbnail_medium,
       thumbnail_large, duration_seconds, rich_text_json, plain_text, group_id, needs_date_review,
       is_missing, content_hash, original_file_name, import_mode, volume_id, latitude, longitude, gps_scanned, created_at)
    VALUES
      (@type, @timestamp, @title, @file_path, @thumbnail_small, @thumbnail_medium,
       @thumbnail_large, @duration_seconds, @rich_text_json, @plain_text, @group_id, @needs_date_review,
       @is_missing, @content_hash, @original_file_name, @import_mode, @volume_id, @latitude, @longitude, @gps_scanned, @created_at)
  `).run({ ...entry, plain_text: plainTextFromJson(entry.rich_text_json) });
  return result.lastInsertRowid;
}
function getEntriesWithLocation() {
  return getDb().prepare(
    `SELECT * FROM entries WHERE latitude IS NOT NULL AND longitude IS NOT NULL ORDER BY timestamp`
  ).all();
}
function getUnscannedGpsPhotos() {
  return getDb().prepare(
    `SELECT * FROM entries WHERE type = 'photo' AND gps_scanned = 0 AND file_path IS NOT NULL AND is_missing = 0`
  ).all();
}
function getEntriesNeedingBackfill() {
  return getDb().prepare(`
    SELECT * FROM entries
    WHERE file_path IS NOT NULL AND is_missing = 0
      AND (
        type = 'document'
        OR (type = 'photo' AND (thumbnail_small IS NULL OR needs_date_review = 1 OR gps_scanned = 0))
        OR (type = 'video' AND (thumbnail_small IS NULL OR needs_date_review = 1 OR latitude IS NULL))
      )
    ORDER BY id
  `).all();
}
function getJournalsNeedingFile() {
  return getDb().prepare(`
    SELECT * FROM entries WHERE type = 'journal' AND file_path IS NULL
    ORDER BY id
  `).all();
}
function getEntriesWithFilePathPrefix(prefix) {
  return getDb().prepare(
    `SELECT * FROM entries WHERE file_path LIKE ? AND import_mode = 'reference'`
  ).all(`${prefix}%`);
}
function findEntryByHash(hash) {
  return getDb().prepare("SELECT * FROM entries WHERE content_hash = ? LIMIT 1").get(hash);
}
function getAllEntriesWithFilePaths() {
  return getDb().prepare("SELECT * FROM entries WHERE file_path IS NOT NULL").all();
}
function setEntriesTimestamp(ids, timestamp) {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(", ");
  getDb().prepare(
    `UPDATE entries SET timestamp = ?, needs_date_review = 0 WHERE id IN (${placeholders})`
  ).run(timestamp, ...ids);
}
function shiftEntriesTimestamp(ids, deltaMs) {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(", ");
  getDb().prepare(
    `UPDATE entries SET timestamp = timestamp + ?, needs_date_review = 0 WHERE id IN (${placeholders})`
  ).run(deltaMs, ...ids);
}
function markEntriesMissing(ids) {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(", ");
  getDb().prepare(`UPDATE entries SET is_missing = 1 WHERE id IN (${placeholders})`).run(...ids);
}
function markEntriesFound(ids) {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(", ");
  getDb().prepare(`UPDATE entries SET is_missing = 0 WHERE id IN (${placeholders})`).run(...ids);
}
function findDuplicatesByHash() {
  const rows = getDb().prepare(`
    SELECT content_hash AS key, COUNT(*) AS count, GROUP_CONCAT(id) AS ids
    FROM entries
    WHERE content_hash IS NOT NULL
    GROUP BY content_hash
    HAVING COUNT(*) > 1
  `).all();
  return rows.map((r) => ({ key: r.key, count: r.count, entryIds: r.ids.split(",").map(Number) }));
}
function findDuplicatesByNameSize() {
  const rows = getDb().prepare(`
    SELECT title AS key, COUNT(*) AS count, GROUP_CONCAT(id) AS ids
    FROM entries
    WHERE title IS NOT NULL
    GROUP BY title
    HAVING COUNT(*) > 1
  `).all();
  return rows.map((r) => ({ key: r.key, count: r.count, entryIds: r.ids.split(",").map(Number) }));
}
const req = Module.createRequire(__filename);
function useWasmBinding() {
  if (process.platform !== "linux" || process.env.TIMELINE_SHARP === "native") return;
  const bindingPath = req.resolve("sharp/lib/sharp.js");
  if (req.cache[bindingPath]) return;
  try {
    const sharpReq = Module.createRequire(bindingPath);
    const binding = sharpReq("@img/sharp-wasm32/sharp.node");
    const m = new Module(bindingPath);
    m.filename = bindingPath;
    m.loaded = true;
    m.exports = binding;
    req.cache[bindingPath] = m;
    console.log("[sharp] using the WebAssembly build");
  } catch (err) {
    console.warn("[sharp] WebAssembly build not available, using the native one:", err.message);
  }
}
useWasmBinding();
const sharp = req("sharp");
function listVolumes() {
  return getDb().prepare("SELECT * FROM volumes ORDER BY label").all();
}
function getVolumeById(id) {
  return getDb().prepare("SELECT * FROM volumes WHERE id = ?").get(id);
}
function getVolumeBySerial(serial) {
  return getDb().prepare("SELECT * FROM volumes WHERE volume_serial = ?").get(serial);
}
function insertVolume(data) {
  const result = getDb().prepare(`
    INSERT INTO volumes (label, volume_serial, last_mount_path, last_seen_at, created_at)
    VALUES (@label, @volume_serial, @last_mount_path, @last_seen_at, @created_at)
  `).run(data);
  return result.lastInsertRowid;
}
function touchVolume(id, mountPath, seenAt) {
  getDb().prepare("UPDATE volumes SET last_mount_path = ?, last_seen_at = ? WHERE id = ?").run(mountPath, seenAt, id);
}
function updateVolumeLabel(id, label) {
  getDb().prepare("UPDATE volumes SET label = ? WHERE id = ?").run(label, id);
}
async function listMountedVolumes() {
  if (process.platform === "win32") return (await Promise.resolve().then(() => require("./windows-G00j6lnD.js"))).detect();
  if (process.platform === "darwin") return (await Promise.resolve().then(() => require("./darwin-BTiGefM7.js"))).detect();
  return (await Promise.resolve().then(() => require("./linux-CvC22Gu_.js"))).detect();
}
let cache = [];
let primarySerial = null;
async function refreshVolumes() {
  cache = await listMountedVolumes();
  primarySerial = findVolumeForPath(electron.app.getPath("userData"))?.serial ?? null;
  const now = Date.now();
  for (const dv of cache) {
    const existing = getVolumeBySerial(dv.serial);
    if (existing) touchVolume(existing.id, dv.mountPath, now);
  }
}
function findVolumeForPath(absPath) {
  let best = null;
  for (const v of cache) {
    if (isPathUnder(v.mountPath, absPath) && (!best || v.mountPath.length > best.mountPath.length)) {
      best = v;
    }
  }
  return best;
}
function getMountPathForSerial(serial) {
  return cache.find((v) => v.serial === serial)?.mountPath ?? null;
}
function getVolumeStatuses() {
  return listVolumes().map((v) => {
    const detected = cache.find((dv) => dv.serial === v.volume_serial);
    return {
      id: v.id,
      label: v.label,
      volume_serial: v.volume_serial,
      connected: !!detected,
      mountPath: detected?.mountPath ?? null
    };
  });
}
function findOrCreateVolumeForPath(absPath) {
  const detected = findVolumeForPath(absPath);
  if (!detected || detected.serial === primarySerial) return { volumeId: null, osLabel: null };
  const existing = getVolumeBySerial(detected.serial);
  if (existing) return { volumeId: existing.id, osLabel: detected.osLabel };
  const now = Date.now();
  const id = insertVolume({
    label: detected.osLabel,
    volume_serial: detected.serial,
    last_mount_path: detected.mountPath,
    last_seen_at: now,
    created_at: now
  });
  return { volumeId: id, osLabel: detected.osLabel };
}
function backfillWatchedFolderVolumes() {
  const settings = getSettings();
  let changed = false;
  const next = settings.watchedFolders.map((f) => {
    if (f.volumeId != null) return f;
    const { volumeId } = findOrCreateVolumeForPath(f.path);
    if (volumeId == null) return f;
    changed = true;
    return { ...f, volumeId };
  });
  if (changed) saveSettings({ ...settings, watchedFolders: next });
}
function resolveEntryAbsolutePath(entry) {
  if (!entry.file_path) return null;
  if (entry.import_mode === "copy") return path.join(getLibraryPath(), entry.file_path);
  if (entry.volume_id == null) return entry.file_path;
  const vol = getVolumeById(entry.volume_id);
  if (!vol) return null;
  const mountPath = getMountPathForSerial(vol.volume_serial);
  if (!mountPath) return null;
  return path.join(mountPath, entry.file_path);
}
let et = null;
function tool() {
  if (!et) et = new exiftoolVendored.ExifTool({ maxProcs: 1 });
  return et;
}
async function endExifTool() {
  if (!et) return;
  const inst = et;
  et = null;
  try {
    await inst.end();
  } catch {
  }
}
const RAW_PREVIEW_TAGS = ["JpgFromRaw", "PreviewImage", "ThumbnailImage"];
async function extractRawPreview(absPath) {
  for (const tag of RAW_PREVIEW_TAGS) {
    try {
      const buf = await tool().extractBinaryTagToBuffer(tag, absPath);
      if (buf && buf.length > 0) return buf;
    } catch {
    }
  }
  return null;
}
async function readRawMetadata(absPath) {
  let tags;
  try {
    tags = await tool().read(absPath);
  } catch {
    return { timestamp: null, gps: null };
  }
  let timestamp = null;
  const dt = tags.DateTimeOriginal ?? tags.CreateDate;
  if (dt instanceof exiftoolVendored.ExifDateTime) {
    const ms = new Date(dt.year, dt.month - 1, dt.day, dt.hour, dt.minute, dt.second).getTime();
    if (!Number.isNaN(ms)) timestamp = ms;
  }
  return { timestamp, gps: parseGps(tags) };
}
function parseGps(tags) {
  let lat = Number(tags.GPSLatitude);
  let lon = Number(tags.GPSLongitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (/^S/i.test(String(tags.GPSLatitudeRef ?? ""))) lat = -Math.abs(lat);
  if (/^W/i.test(String(tags.GPSLongitudeRef ?? ""))) lon = -Math.abs(lon);
  if (lat === 0 && lon === 0) return null;
  return { latitude: lat, longitude: lon };
}
const VIDEO_DATE_TAGS = ["CreationDate", "DateTimeOriginal", "CreateDate", "MediaCreateDate", "TrackCreateDate"];
async function readVideoMetadata(absPath) {
  let tags;
  try {
    tags = await tool().read(absPath);
  } catch {
    return { timestamp: null, gps: null };
  }
  let timestamp = null;
  for (const tag of VIDEO_DATE_TAGS) {
    const v = tags[tag];
    if (v instanceof exiftoolVendored.ExifDateTime && v.year >= 1971) {
      const ms = v.toMillis();
      if (Number.isFinite(ms)) {
        timestamp = ms;
        break;
      }
    }
  }
  return { timestamp, gps: parseGps(tags) };
}
function pad(n) {
  return String(n).padStart(2, "0");
}
async function writePhotoDate(absPath, timestampMs) {
  const d = new Date(timestampMs);
  const stamp = `${d.getFullYear()}:${pad(d.getMonth() + 1)}:${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  await tool().write(
    absPath,
    { DateTimeOriginal: stamp, CreateDate: stamp, ModifyDate: stamp },
    { writeArgs: ["-overwrite_original"] }
  );
}
async function writePhotoGPS(absPath, latitude, longitude) {
  await tool().write(
    absPath,
    {
      GPSLatitude: Math.abs(latitude),
      GPSLatitudeRef: latitude >= 0 ? "N" : "S",
      GPSLongitude: Math.abs(longitude),
      GPSLongitudeRef: longitude >= 0 ? "E" : "W"
    },
    { writeArgs: ["-overwrite_original"] }
  );
}
const TTL_MS = 6e4;
const recent = /* @__PURE__ */ new Map();
let lastPrune = 0;
const key = (p) => path.resolve(p);
function noteSelfWrite(absPath) {
  const now = Date.now();
  recent.set(key(absPath), now + TTL_MS);
  if (now - lastPrune > TTL_MS) {
    lastPrune = now;
    for (const [k, until] of recent) if (until < now) recent.delete(k);
  }
}
function isSelfWrite(absPath) {
  const k = key(absPath);
  const until = recent.get(k);
  if (until == null) return false;
  if (until < Date.now()) {
    recent.delete(k);
    return false;
  }
  return true;
}
function mountPathForVolumeId(volumeId) {
  const vol = getVolumeById(volumeId);
  return vol ? getMountPathForSerial(vol.volume_serial) : null;
}
const IMAGE_EXTS = /* @__PURE__ */ new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".tiff",
  ".tif",
  ".bmp",
  ".heic",
  ".heif",
  ".avif",
  ".svg"
]);
const RAW_EXTS = /* @__PURE__ */ new Set([
  ".arw",
  ".sr2",
  ".srf",
  // Sony
  ".cr2",
  ".cr3",
  ".crw",
  // Canon
  ".nef",
  ".nrw",
  // Nikon
  ".dng",
  // Adobe / generic
  ".raf",
  // Fujifilm
  ".rw2",
  // Panasonic
  ".orf",
  // Olympus
  ".pef",
  // Pentax
  ".srw"
  // Samsung
]);
const VIDEO_EXTS = /* @__PURE__ */ new Set([
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".webm",
  ".flv",
  ".m4v",
  ".wmv",
  ".mpg",
  ".mpeg"
]);
const AUDIO_EXTS = /* @__PURE__ */ new Set([
  ".mp3",
  ".wav",
  ".flac",
  ".ogg",
  ".m4a",
  ".aac",
  ".wma",
  ".opus"
]);
function detectType(ext) {
  const e = ext.toLowerCase();
  if (IMAGE_EXTS.has(e) || RAW_EXTS.has(e)) return "photo";
  if (VIDEO_EXTS.has(e)) return "video";
  if (AUDIO_EXTS.has(e)) return "audio";
  return "document";
}
async function computeFileHash(filePath) {
  const hash = crypto.createHash("sha256");
  const handle = await fs$1.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(65536);
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}
async function extractExifTimestamp(sourcePath) {
  try {
    const data = await exifr.parse(sourcePath, ["DateTimeOriginal", "CreateDate"]);
    const date = data?.DateTimeOriginal ?? data?.CreateDate;
    if (date instanceof Date && !isNaN(date.getTime())) return date.getTime();
    return null;
  } catch {
    return null;
  }
}
async function extractExifGps(sourcePath) {
  try {
    const gps = await exifr.gps(sourcePath);
    if (gps && Number.isFinite(gps.latitude) && Number.isFinite(gps.longitude) && (gps.latitude !== 0 || gps.longitude !== 0)) {
      return { latitude: gps.latitude, longitude: gps.longitude };
    }
    return null;
  } catch {
    return null;
  }
}
async function relinkEntry(entry, sourcePath, relDir, fileName) {
  let storedFilePath;
  if (entry.import_mode === "reference") {
    const mountPath = entry.volume_id != null ? mountPathForVolumeId(entry.volume_id) : null;
    storedFilePath = mountPath ? path.relative(mountPath, sourcePath).split(path.sep).join("/") : sourcePath;
  } else {
    const relToFiles = path.relative(getFilesPath(), sourcePath);
    const alreadyInLibrary = !relToFiles.startsWith("..") && !path.isAbsolute(relToFiles);
    if (alreadyInLibrary) {
      storedFilePath = path.relative(getLibraryPath(), sourcePath).split(path.sep).join("/");
    } else {
      const destDir = path.join(getFilesPath(), relDir);
      await fs$1.mkdir(destDir, { recursive: true });
      const destName = await copyWithUniqueName(sourcePath, destDir, fileName);
      storedFilePath = path.join("files", relDir, destName).split(path.sep).join("/");
    }
  }
  updateEntry(entry.id, { file_path: storedFilePath, is_missing: 0 });
}
async function generateImageThumbnails(source, baseName) {
  const sizes = [
    ["small", 128],
    ["medium", 256],
    ["large", 512]
  ];
  try {
    const out = { small: "", medium: "", large: "" };
    for (const [size, dim] of sizes) {
      const fileName = `${baseName}.webp`;
      const outPath = path.join(getThumbnailPath(size), fileName);
      await sharp(source, { failOn: "none", limitInputPixels: false }).rotate().resize(dim, dim, { fit: "inside", withoutEnlargement: true }).webp({ quality: 82 }).toFile(outPath);
      out[size] = `thumbnails/${size}/${fileName}`;
    }
    return out;
  } catch (err) {
    if (typeof source === "string") {
      console.warn(`Thumbnail generation failed for ${source}: ${err.message}`);
    }
    return null;
  }
}
let ffmpegPath;
function resolveFfmpeg() {
  if (ffmpegPath !== void 0) return ffmpegPath;
  const bundled = ffmpegStatic ? ffmpegStatic.replace("app.asar", "app.asar.unpacked") : null;
  const candidates = [process.env.TIMELINE_FFMPEG, "ffmpeg", bundled].filter(Boolean);
  for (const cand of candidates) {
    try {
      if (child_process.spawnSync(cand, ["-version"], { stdio: "ignore" }).status === 0) {
        ffmpegPath = cand;
        return cand;
      }
    } catch {
    }
  }
  ffmpegPath = null;
  console.warn("ffmpeg not found (set TIMELINE_FFMPEG or add it to PATH) — video thumbnails will be skipped");
  return null;
}
function extractVideoFrame(videoPath, seekSeconds) {
  const ffmpeg = resolveFfmpeg();
  if (!ffmpeg) return Promise.resolve(null);
  return new Promise((resolve) => {
    const args = [
      "-loglevel",
      "error",
      "-ss",
      String(seekSeconds),
      "-i",
      videoPath,
      "-frames:v",
      "1",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "pipe:1"
    ];
    const proc = child_process.spawn(ffmpeg, args);
    const chunks = [];
    let failed = false;
    proc.stdout.on("data", (d) => chunks.push(d));
    proc.on("error", () => {
      failed = true;
      resolve(null);
    });
    proc.on("close", (code) => {
      if (failed) return;
      const buf = Buffer.concat(chunks);
      resolve(code === 0 && buf.length > 0 ? buf : null);
    });
  });
}
async function generateVideoThumbnails(videoPath, baseName) {
  for (const seek of [1, 0]) {
    const frame = await extractVideoFrame(videoPath, seek);
    if (frame) {
      const thumb = await generateImageThumbnails(frame, baseName);
      if (thumb) return thumb;
    }
  }
  return null;
}
async function copyWithUniqueName(sourcePath, destDir, fileName) {
  const ext = path.extname(fileName);
  const stem = path.basename(fileName, ext);
  for (let n = 1; ; n++) {
    const destName = n === 1 ? fileName : `${stem} (${n})${ext}`;
    try {
      noteSelfWrite(path.join(destDir, destName));
      await fs$1.copyFile(sourcePath, path.join(destDir, destName), fs$1.constants.COPYFILE_EXCL);
      return destName;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
  }
}
const inFlightHashes = /* @__PURE__ */ new Set();
async function ingestOne(sourcePath, relDir, groupPath, mode, volumeId) {
  const fileName = path.basename(sourcePath);
  const ext = path.extname(fileName);
  const type = detectType(ext);
  const contentHash = await computeFileHash(sourcePath);
  const existing = findEntryByHash(contentHash);
  if (existing) {
    if (existing.is_missing && existing.file_path) {
      await relinkEntry(existing, sourcePath, relDir, fileName);
    }
    return { ok: true, skipped: true };
  }
  if (inFlightHashes.has(contentHash)) return { ok: true, skipped: true };
  inFlightHashes.add(contentHash);
  try {
    const groupId = groupPath.length > 0 ? findOrCreateGroupPath(groupPath) : null;
    const baseName = `${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
    const isReference = mode === "reference";
    let storedFilePath;
    if (isReference) {
      const mountPath = volumeId != null ? mountPathForVolumeId(volumeId) : null;
      storedFilePath = mountPath ? path.relative(mountPath, sourcePath).split(path.sep).join("/") : sourcePath;
    } else {
      const relToFiles = path.relative(getFilesPath(), sourcePath);
      const alreadyInLibrary = !relToFiles.startsWith("..") && !path.isAbsolute(relToFiles);
      if (alreadyInLibrary) {
        storedFilePath = path.relative(getLibraryPath(), sourcePath).split(path.sep).join("/");
      } else {
        const destDir = path.join(getFilesPath(), relDir);
        await fs$1.mkdir(destDir, { recursive: true });
        const destName = await copyWithUniqueName(sourcePath, destDir, fileName);
        storedFilePath = path.join("files", relDir, destName).split(path.sep).join("/");
      }
    }
    const stat = await fs$1.stat(sourcePath);
    let timestamp = stat.mtime.getTime() || Date.now();
    let needsDateReview = 1;
    let thumb = null;
    let gps = null;
    if (type === "photo" && RAW_EXTS.has(ext.toLowerCase())) {
      const meta = await readRawMetadata(sourcePath);
      if (meta.timestamp !== null) {
        timestamp = meta.timestamp;
        needsDateReview = 0;
      }
      gps = meta.gps;
      const preview = await extractRawPreview(sourcePath);
      if (preview) thumb = await generateImageThumbnails(preview, baseName);
    } else if (type === "photo" && ext.toLowerCase() !== ".svg") {
      const exifTimestamp = await extractExifTimestamp(sourcePath);
      if (exifTimestamp !== null) {
        timestamp = exifTimestamp;
        needsDateReview = 0;
      }
      gps = await extractExifGps(sourcePath);
      thumb = await generateImageThumbnails(sourcePath, baseName);
    } else if (type === "video") {
      const meta = await readVideoMetadata(sourcePath);
      if (meta.timestamp !== null) {
        timestamp = meta.timestamp;
        needsDateReview = 0;
      }
      gps = meta.gps;
      thumb = await generateVideoThumbnails(sourcePath, baseName);
    }
    const id = insertEntry({
      type,
      timestamp,
      title: fileName,
      file_path: storedFilePath,
      thumbnail_small: thumb?.small ?? null,
      thumbnail_medium: thumb?.medium ?? null,
      thumbnail_large: thumb?.large ?? null,
      duration_seconds: null,
      rich_text_json: null,
      group_id: groupId,
      needs_date_review: needsDateReview,
      is_missing: 0,
      content_hash: contentHash,
      original_file_name: fileName,
      import_mode: isReference ? "reference" : "copy",
      volume_id: isReference ? volumeId : null,
      latitude: gps?.latitude ?? null,
      longitude: gps?.longitude ?? null,
      gps_scanned: 1,
      created_at: Date.now()
    });
    return { ok: true, id };
  } finally {
    inFlightHashes.delete(contentHash);
  }
}
async function backfillGps() {
  const photos = getUnscannedGpsPhotos();
  let found = 0;
  for (const entry of photos) {
    const absPath = resolveEntryAbsolutePath(entry);
    if (!absPath) continue;
    const gps = RAW_EXTS.has(path.extname(absPath).toLowerCase()) ? (await readRawMetadata(absPath)).gps : await extractExifGps(absPath);
    if (gps) {
      updateEntry(entry.id, { latitude: gps.latitude, longitude: gps.longitude, gps_scanned: 1 });
      found++;
    } else {
      updateEntry(entry.id, { gps_scanned: 1 });
    }
  }
  return found;
}
async function rescanLibrary(onProgress) {
  const candidates = getEntriesNeedingBackfill();
  const result = { scanned: 0, reclassified: 0, thumbnailsAdded: 0, datesUpdated: 0, gpsAdded: 0, journalFilesWritten: 0 };
  const total = candidates.length;
  for (const entry of candidates) {
    onProgress({ processed: result.scanned, total, current: path.basename(entry.file_path ?? "") });
    result.scanned++;
    const absPath = resolveEntryAbsolutePath(entry);
    if (!absPath) continue;
    const ext = path.extname(absPath).toLowerCase();
    if (entry.type === "video") {
      if (!VIDEO_EXTS.has(ext)) continue;
      const patch2 = {};
      if (!entry.thumbnail_small) {
        const baseName = `${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
        const thumb = await generateVideoThumbnails(absPath, baseName);
        if (thumb) {
          patch2.thumbnail_small = thumb.small;
          patch2.thumbnail_medium = thumb.medium;
          patch2.thumbnail_large = thumb.large;
        }
      }
      const needDate2 = entry.needs_date_review === 1;
      const needGps2 = entry.latitude == null;
      if (needDate2 || needGps2) {
        const meta = await readVideoMetadata(absPath);
        if (needDate2 && meta.timestamp !== null) {
          patch2.timestamp = meta.timestamp;
          patch2.needs_date_review = 0;
        }
        if (needGps2 && meta.gps) {
          patch2.latitude = meta.gps.latitude;
          patch2.longitude = meta.gps.longitude;
        }
      }
      if (Object.keys(patch2).length > 0) updateEntry(entry.id, patch2);
      if (patch2.thumbnail_small) result.thumbnailsAdded++;
      if (patch2.needs_date_review === 0) result.datesUpdated++;
      if (patch2.latitude != null) result.gpsAdded++;
      continue;
    }
    const isRaw = RAW_EXTS.has(ext);
    const isImage = IMAGE_EXTS.has(ext);
    if (!isRaw && !isImage) continue;
    const patch = {};
    const wasDocument = entry.type === "document";
    if (wasDocument) patch.type = "photo";
    const needDate = entry.needs_date_review === 1;
    const needGps = entry.gps_scanned === 0 || wasDocument;
    const rawMeta = isRaw && (needDate || needGps) ? await readRawMetadata(absPath) : null;
    if (!entry.thumbnail_small && ext !== ".svg") {
      const baseName = `${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
      const source = isRaw ? await extractRawPreview(absPath) : absPath;
      if (source) {
        const thumb = await generateImageThumbnails(source, baseName);
        if (thumb) {
          patch.thumbnail_small = thumb.small;
          patch.thumbnail_medium = thumb.medium;
          patch.thumbnail_large = thumb.large;
        }
      }
    }
    if (needDate) {
      const ts = isRaw ? rawMeta?.timestamp ?? null : await extractExifTimestamp(absPath);
      if (ts !== null) {
        patch.timestamp = ts;
        patch.needs_date_review = 0;
      }
    }
    if (needGps) {
      const gps = isRaw ? rawMeta?.gps ?? null : await extractExifGps(absPath);
      if (gps) {
        patch.latitude = gps.latitude;
        patch.longitude = gps.longitude;
      }
      patch.gps_scanned = 1;
    }
    if (Object.keys(patch).length > 0) updateEntry(entry.id, patch);
    if (patch.type) result.reclassified++;
    if (patch.thumbnail_small) result.thumbnailsAdded++;
    if (patch.needs_date_review === 0) result.datesUpdated++;
    if (patch.latitude != null) result.gpsAdded++;
  }
  onProgress({ processed: total, total, current: "" });
  return result;
}
const JUNK_NAMES = /* @__PURE__ */ new Set([
  "system volume information",
  "$recycle.bin",
  "lost+found",
  "thumbs.db",
  "desktop.ini"
]);
function isJunkEntry(name) {
  if (name.startsWith(".")) return true;
  return JUNK_NAMES.has(name.toLowerCase());
}
async function walkDir(root, rootName, dir, out) {
  const entries = await fs$1.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (isJunkEntry(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkDir(root, rootName, full, out);
    } else if (entry.isFile()) {
      const relDir = path.relative(root, dir);
      const groupPath = relDir === "" ? [rootName] : [rootName, ...relDir.split(path.sep)];
      out.push({ filePath: full, relDir, groupPath });
    }
  }
}
async function expandPaths(inputPaths) {
  const out = [];
  for (const p of inputPaths) {
    const stat = await fs$1.stat(p);
    if (stat.isDirectory()) {
      await walkDir(p, path.basename(p), p, out);
    } else {
      out.push({ filePath: p, relDir: "", groupPath: [] });
    }
  }
  return out;
}
const CONCURRENCY = 4;
async function ingestFiles(filePaths, mode, volumeId, onProgress) {
  const files = await expandPaths(filePaths);
  const total = files.length;
  if (total === 0) return { insertedIds: [], failures: [], total: 0, duplicates: 0 };
  let nextIndex = 0;
  let completed = 0;
  const insertedIds = [];
  let duplicates = 0;
  const failures = [];
  onProgress({ total, completed: 0, current: path.basename(files[0].filePath) });
  const worker = async () => {
    while (true) {
      const i = nextIndex++;
      if (i >= total) return;
      const { filePath: src, relDir, groupPath } = files[i];
      const fileName = path.basename(src);
      let error;
      try {
        const result = await ingestOne(src, relDir, groupPath, mode, volumeId);
        if (result.id != null) insertedIds.push(result.id);
        else if (result.skipped) duplicates++;
      } catch (e) {
        error = e.message ?? String(e);
        failures.push({ file: src, error });
      }
      completed++;
      onProgress({ total, completed, current: fileName, error });
    }
  };
  const workers = Array.from({ length: Math.min(CONCURRENCY, total) }, worker);
  await Promise.all(workers);
  return { insertedIds, failures, total, duplicates };
}
let isSyncing = false;
let watcher = null;
function isCurrentlySyncing() {
  return isSyncing;
}
async function runSync(onProgress) {
  if (isSyncing) return;
  isSyncing = true;
  try {
    await refreshVolumes();
    const settings = getSettings();
    const entries = getAllEntriesWithFilePaths();
    const missingIds = [];
    const recoveredIds = [];
    onProgress({
      phase: "checking",
      checked: 0,
      missing: 0,
      recovered: 0,
      found: 0,
      ingested: 0,
      total: entries.length,
      current: ""
    });
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const absPath = resolveEntryAbsolutePath(entry);
      if (absPath == null) {
        onProgress({
          phase: "checking",
          checked: i + 1,
          missing: missingIds.length,
          recovered: recoveredIds.length,
          found: 0,
          ingested: 0,
          total: entries.length,
          current: entry.title ?? ""
        });
        continue;
      }
      let exists = false;
      try {
        await fs$1.access(absPath);
        exists = true;
      } catch {
      }
      if (exists && entry.is_missing) recoveredIds.push(entry.id);
      else if (!exists && !entry.is_missing) missingIds.push(entry.id);
      onProgress({
        phase: "checking",
        checked: i + 1,
        missing: missingIds.length,
        recovered: recoveredIds.length,
        found: 0,
        ingested: 0,
        total: entries.length,
        current: path.basename(absPath)
      });
    }
    if (missingIds.length > 0) markEntriesMissing(missingIds);
    if (recoveredIds.length > 0) markEntriesFound(recoveredIds);
    await backfillGps();
    onProgress({
      phase: "scanning",
      checked: entries.length,
      missing: missingIds.length,
      recovered: recoveredIds.length,
      found: 0,
      ingested: 0,
      total: entries.length,
      current: "Scanning for new files…"
    });
    const existingAbsPaths = new Set(
      entries.map((e) => resolveEntryAbsolutePath(e)).filter((p) => p != null)
    );
    const newLibraryFiles = [];
    await scanFolder(getFilesPath(), existingAbsPaths, newLibraryFiles);
    const newWatchedByFolder = [];
    for (const folder of settings.watchedFolders) {
      const files = [];
      await scanFolder(folder.path, existingAbsPaths, files);
      if (files.length > 0) newWatchedByFolder.push({ volumeId: folder.volumeId, files });
    }
    const newFiles = [...newLibraryFiles, ...newWatchedByFolder.flatMap((f) => f.files)];
    let ingested = 0;
    const reportIngest = (progress) => {
      onProgress({
        phase: "ingesting",
        checked: entries.length,
        missing: missingIds.length,
        recovered: recoveredIds.length,
        found: newFiles.length,
        ingested: ingested + progress.completed,
        total: newFiles.length,
        current: progress.current,
        error: progress.error
      });
    };
    if (newLibraryFiles.length > 0) {
      await ingestFiles(newLibraryFiles, "copy", null, reportIngest);
      ingested += newLibraryFiles.length;
    }
    for (const { volumeId, files } of newWatchedByFolder) {
      await ingestFiles(files, "reference", volumeId, reportIngest);
      ingested += files.length;
    }
    onProgress({
      phase: "done",
      checked: entries.length,
      missing: missingIds.length,
      recovered: recoveredIds.length,
      found: newFiles.length,
      ingested: newFiles.length,
      total: newFiles.length,
      current: ""
    });
  } finally {
    isSyncing = false;
  }
}
async function scanFolder(dir, existingPaths, newFiles) {
  let dirents;
  try {
    dirents = await fs$1.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of dirents) {
    const fullPath = path.join(dir, d.name);
    if (d.isDirectory()) {
      await scanFolder(fullPath, existingPaths, newFiles);
    } else if (d.isFile() && !existingPaths.has(fullPath)) {
      newFiles.push(fullPath);
    }
  }
}
function scanDuplicates(mode) {
  return mode === "hash" ? findDuplicatesByHash() : findDuplicatesByNameSize();
}
function startWatcher() {
  if (watcher) return;
  const settings = getSettings();
  const dirs = [getFilesPath(), ...settings.watchedFolders.map((f) => f.path)];
  watcher = chokidar.watch(dirs, {
    ignoreInitial: true,
    persistent: true,
    depth: 99,
    awaitWriteFinish: { stabilityThreshold: 1e3, pollInterval: 500 },
    // Skip files the app wrote itself (see selfWrites.ts).
    ignored: (p) => isSelfWrite(p)
  });
  watcher.on("add", async (filePath) => {
    if (isSelfWrite(filePath)) return;
    const wins = electron.BrowserWindow.getAllWindows();
    let mode = "copy";
    let volumeId = null;
    if (!isPathUnder(getFilesPath(), filePath)) {
      mode = "reference";
      const folder = settings.watchedFolders.filter((f) => isPathUnder(f.path, filePath)).sort((a, b) => b.path.length - a.path.length)[0];
      volumeId = folder?.volumeId ?? null;
    }
    await ingestFiles([filePath], mode, volumeId, () => {
    });
    for (const win of wins) {
      if (!win.webContents.isDestroyed()) win.webContents.send("sync:watcherIngest");
    }
  });
}
function stopWatcher() {
  watcher?.close();
  watcher = null;
}
function restartWatcher() {
  stopWatcher();
  startWatcher();
}
const MANIFEST_FORMAT = "timeline-backup";
const FORMAT_VERSION = 1;
async function readAndValidateManifest(dir) {
  try {
    const manifest = JSON.parse(await fs$1.readFile(path.join(dir, "manifest.json"), "utf-8"));
    if (manifest.format !== MANIFEST_FORMAT) throw new Error("bad format");
    if (manifest.formatVersion > FORMAT_VERSION) {
      throw new Error("This backup was created by a newer version of the app.");
    }
    await fs$1.access(path.join(dir, "timeline.db"));
    return manifest;
  } catch (err) {
    const detail = err instanceof Error && err.message.includes("newer version") ? ` ${err.message}` : "";
    throw new Error(`This file is not a valid Timeline backup archive.${detail}`);
  }
}
const STORED_EXTS = /* @__PURE__ */ new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".heic",
  ".heif",
  ".avif",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".webm",
  ".flv",
  ".m4v",
  ".wmv",
  ".mpg",
  ".mpeg",
  ".mp3",
  ".flac",
  ".ogg",
  ".m4a",
  ".aac",
  ".wma",
  ".opus",
  ".zip",
  ".gz",
  ".7z",
  ".rar",
  ".docx",
  ".xlsx",
  ".pptx",
  ".pdf"
]);
async function walkForZip(root, zipPrefix, out) {
  let dirents;
  try {
    dirents = await fs$1.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of dirents) {
    const abs = path.join(root, d.name);
    const rel = `${zipPrefix}/${d.name}`;
    if (d.isDirectory()) await walkForZip(abs, rel, out);
    else if (d.isFile()) out.push({ abs, rel });
  }
}
async function exportBackup(destZip, type, onProgress) {
  if (isCurrentlySyncing()) {
    throw new Error("A library sync is in progress — wait for it to finish before exporting.");
  }
  const libraryPath = getLibraryPath();
  const tmpDir = await fs$1.mkdtemp(path.join(electron.app.getPath("temp"), "timeline-export-"));
  stopWatcher();
  try {
    onProgress({ phase: "preparing", completed: 0, total: 0, current: "Snapshotting database…" });
    const snapshotPath = path.join(tmpDir, "timeline.db");
    await getDb().backup(snapshotPath);
    const snap = new Database(snapshotPath);
    let referencedFiles = [];
    const skippedReferences = [];
    try {
      if (type === "full") {
        const refs = snap.prepare(`SELECT id, file_path FROM entries WHERE import_mode = 'reference' AND file_path IS NOT NULL`).all();
        const rewrite = snap.prepare(
          `UPDATE entries SET file_path = ?, import_mode = 'copy' WHERE id = ?`
        );
        for (const ref of refs) {
          try {
            await fs$1.access(ref.file_path);
          } catch {
            skippedReferences.push(ref.file_path);
            continue;
          }
          const rel = `files/referenced/${ref.id}_${path.basename(ref.file_path)}`;
          rewrite.run(rel, ref.id);
          referencedFiles.push({ abs: ref.file_path, rel });
        }
      }
      const count = (table) => snap.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
      const manifest = {
        format: MANIFEST_FORMAT,
        formatVersion: FORMAT_VERSION,
        exportType: type,
        appVersion: electron.app.getVersion(),
        exportedAt: Date.now(),
        includesFiles: type === "full",
        counts: {
          entries: count("entries"),
          groups: count("groups"),
          tags: count("tags"),
          events: count("events")
        }
      };
      await fs$1.writeFile(path.join(tmpDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf-8");
      const zipEntries = [
        { abs: path.join(tmpDir, "manifest.json"), rel: "manifest.json" },
        { abs: snapshotPath, rel: "timeline.db" }
      ];
      const settingsAbs = path.join(libraryPath, "settings.json");
      try {
        await fs$1.access(settingsAbs);
        zipEntries.push({ abs: settingsAbs, rel: "settings.json" });
      } catch {
      }
      const controlFileCount = zipEntries.length;
      await walkForZip(path.join(libraryPath, "thumbnails"), "thumbnails", zipEntries);
      if (type === "full") {
        await walkForZip(path.join(libraryPath, "files"), "files", zipEntries);
        await walkForZip(path.join(libraryPath, "spotify"), "spotify", zipEntries);
        zipEntries.push(...referencedFiles);
      }
      await writeZip(destZip, zipEntries, onProgress);
      onProgress({ phase: "done", completed: zipEntries.length, total: zipEntries.length, current: "" });
      return {
        entries: manifest.counts.entries,
        filesIncluded: type === "full" ? zipEntries.length - controlFileCount : 0,
        skippedReferences
      };
    } finally {
      snap.close();
    }
  } catch (err) {
    await fs$1.rm(destZip, { force: true }).catch(() => {
    });
    throw err;
  } finally {
    await fs$1.rm(tmpDir, { recursive: true, force: true }).catch(() => {
    });
    startWatcher();
  }
}
function writeZip(destZip, entries, onProgress) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(destZip);
    const archive = archiver("zip", { zlib: { level: 6 } });
    let completed = 0;
    output.on("close", () => resolve());
    output.on("error", reject);
    archive.on("error", reject);
    archive.on("warning", (err) => {
      if (err.code !== "ENOENT") reject(err);
    });
    archive.on("entry", (entry) => {
      completed++;
      onProgress({ phase: "archiving", completed, total: entries.length, current: entry.name });
    });
    archive.pipe(output);
    for (const e of entries) {
      const store = STORED_EXTS.has(path.extname(e.rel).toLowerCase());
      archive.file(e.abs, { name: e.rel, store });
    }
    archive.finalize();
  });
}
async function importBackup(zipPath, destDir, onProgress) {
  if (isCurrentlySyncing()) {
    throw new Error("A library sync is in progress — wait for it to finish before importing.");
  }
  await fs$1.mkdir(destDir, { recursive: true });
  if ((await fs$1.readdir(destDir)).length > 0) {
    throw new Error("The destination folder must be empty.");
  }
  let extracted = 0;
  await extractZip(zipPath, {
    dir: destDir,
    onEntry: (entry, zipfile) => {
      extracted++;
      onProgress({ phase: "extracting", completed: extracted, total: zipfile.entryCount, current: entry.fileName });
    }
  });
  let manifest;
  try {
    manifest = await readAndValidateManifest(destDir);
  } catch (err) {
    for (const name of await fs$1.readdir(destDir)) {
      await fs$1.rm(path.join(destDir, name), { recursive: true, force: true });
    }
    throw err;
  }
  stopWatcher();
  closeDb();
  const imported = addExistingProfile(path.basename(destDir), destDir);
  switchProfile(imported.id);
  invalidateSettingsCache();
  ensureLibraryDirs();
  getDb();
  const entries = getAllEntriesWithFilePaths();
  const missingIds = [];
  const foundIds = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const abs = entry.import_mode === "reference" ? entry.file_path : path.join(destDir, entry.file_path);
    try {
      await fs$1.access(abs);
      foundIds.push(entry.id);
    } catch {
      missingIds.push(entry.id);
    }
    if (i % 50 === 0 || i === entries.length - 1) {
      onProgress({ phase: "checking", completed: i + 1, total: entries.length, current: path.basename(entry.file_path) });
    }
  }
  markEntriesFound(foundIds);
  markEntriesMissing(missingIds);
  startWatcher();
  onProgress({ phase: "done", completed: entries.length, total: entries.length, current: "" });
  return {
    libraryPath: destDir,
    exportType: manifest.exportType,
    entries: manifest.counts.entries,
    missingFiles: missingIds.length
  };
}
let yearlySummariesCache = null;
const DAY_EXPR = bucketExprSql("day");
let rollupsEnsured = false;
function ensureRollups() {
  if (rollupsEnsured) return;
  const db2 = getDb();
  const count = db2.prepare("SELECT COUNT(*) AS c FROM listening_history").get().c;
  const marker = db2.prepare(`SELECT value FROM listening_rollup_meta WHERE key = 'source_count'`).get();
  if (!marker || Number(marker.value) !== count) rebuildRollups(count);
  rollupsEnsured = true;
}
function rebuildRollups(count) {
  const db2 = getDb();
  db2.transaction(() => {
    db2.prepare("DELETE FROM listening_daily").run();
    db2.prepare(`
      INSERT INTO listening_daily (day, ms_played, play_count)
      SELECT ${DAY_EXPR} AS day, SUM(ms_played), COUNT(*)
      FROM listening_history GROUP BY day
    `).run();
    db2.prepare("DELETE FROM listening_artist_daily").run();
    db2.prepare(`
      INSERT INTO listening_artist_daily (day, artist_name, ms_played, play_count)
      SELECT ${DAY_EXPR} AS day, artist_name, SUM(ms_played), COUNT(*)
      FROM listening_history
      WHERE media_type = 'track' AND artist_name IS NOT NULL
      GROUP BY day, artist_name
    `).run();
    db2.prepare(`INSERT OR REPLACE INTO listening_rollup_meta (key, value) VALUES ('source_count', ?)`).run(String(count));
  })();
}
function insertPlays(plays) {
  const db2 = getDb();
  const now = Date.now();
  const stmt = db2.prepare(`
    INSERT OR IGNORE INTO listening_history
      (timestamp, track_name, artist_name, album_name, ms_played, media_type, spotify_uri, created_at)
    VALUES
      (@timestamp, @track_name, @artist_name, @album_name, @ms_played, @media_type, @spotify_uri, @created_at)
  `);
  const insertMany = db2.transaction((rows) => {
    let inserted2 = 0;
    for (const row of rows) {
      const info = stmt.run({ ...row, created_at: now });
      if (info.changes > 0) inserted2++;
    }
    return inserted2;
  });
  const inserted = insertMany(plays);
  if (inserted > 0) {
    yearlySummariesCache = null;
    rollupsEnsured = false;
  }
  return inserted;
}
function getPlaysForPeriod(from, to) {
  return getDb().prepare(
    `SELECT * FROM listening_history WHERE timestamp >= ? AND timestamp < ? ORDER BY timestamp`
  ).all(from, to);
}
function getTopArtists(from, to, limit) {
  ensureRollups();
  return getDb().prepare(`
    SELECT artist_name, SUM(ms_played) AS ms_played, SUM(play_count) AS play_count
    FROM listening_artist_daily
    WHERE day >= ? AND day < ?
    GROUP BY artist_name
    ORDER BY ms_played DESC
    LIMIT ?
  `).all(from, to, limit);
}
function getListeningHistogram(from, to, zoomLevel) {
  ensureRollups();
  const rows = getDb().prepare(
    `SELECT day, ms_played FROM listening_daily WHERE day >= ? AND day < ? ORDER BY day`
  ).all(from, to);
  if (zoomLevel === "day") {
    return rows.map((r) => ({ bucket_start: r.day, ms_played: r.ms_played }));
  }
  const totals = /* @__PURE__ */ new Map();
  for (const r of rows) {
    const d = new Date(r.day);
    const bucket = zoomLevel === "year" ? new Date(d.getFullYear(), 0, 1).getTime() : new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    totals.set(bucket, (totals.get(bucket) ?? 0) + r.ms_played);
  }
  return [...totals.entries()].map(([bucket_start, ms_played]) => ({ bucket_start, ms_played })).sort((a, b) => a.bucket_start - b.bucket_start);
}
function getYearlySummaries() {
  if (yearlySummariesCache !== null) return yearlySummariesCache;
  ensureRollups();
  const db2 = getDb();
  const dailyRows = db2.prepare(`SELECT day, ms_played, play_count FROM listening_daily`).all();
  const artistDailyRows = db2.prepare(`SELECT day, artist_name, ms_played, play_count FROM listening_artist_daily`).all();
  const yearExpr = `CAST(strftime('%Y', datetime(timestamp/1000, 'unixepoch', 'localtime')) AS INTEGER)`;
  const topTrackRows = db2.prepare(`
    WITH by_track_year AS (
      SELECT ${yearExpr} AS year, track_name, artist_name, SUM(ms_played) AS ms_played, COUNT(*) AS play_count
      FROM listening_history
      WHERE media_type = 'track' AND track_name IS NOT NULL
      GROUP BY year, track_name, artist_name
    ), ranked AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY year ORDER BY ms_played DESC) AS rnk
      FROM by_track_year
    )
    SELECT year, track_name, artist_name, ms_played, play_count FROM ranked WHERE rnk = 1
  `).all();
  const totalsByYear = /* @__PURE__ */ new Map();
  const monthlyByYear = /* @__PURE__ */ new Map();
  for (const r of dailyRows) {
    const d = new Date(r.day);
    const year = d.getFullYear();
    const t = totalsByYear.get(year) ?? { ms_played: 0, play_count: 0 };
    t.ms_played += r.ms_played;
    t.play_count += r.play_count;
    totalsByYear.set(year, t);
    let monthly = monthlyByYear.get(year);
    if (!monthly) {
      monthly = new Array(12).fill(0);
      monthlyByYear.set(year, monthly);
    }
    monthly[d.getMonth()] += r.ms_played;
  }
  const artistsByYear = /* @__PURE__ */ new Map();
  for (const r of artistDailyRows) {
    const year = new Date(r.day).getFullYear();
    let byArtist = artistsByYear.get(year);
    if (!byArtist) {
      byArtist = /* @__PURE__ */ new Map();
      artistsByYear.set(year, byArtist);
    }
    const a = byArtist.get(r.artist_name) ?? { artist_name: r.artist_name, ms_played: 0, play_count: 0 };
    a.ms_played += r.ms_played;
    a.play_count += r.play_count;
    byArtist.set(r.artist_name, a);
  }
  const trackByYear = /* @__PURE__ */ new Map();
  for (const r of topTrackRows) {
    trackByYear.set(r.year, { track_name: r.track_name, artist_name: r.artist_name, ms_played: r.ms_played, play_count: r.play_count });
  }
  yearlySummariesCache = [...totalsByYear.entries()].sort(([a], [b]) => b - a).map(([year, totals]) => {
    const topArtists = [...artistsByYear.get(year)?.values() ?? []].sort((a, b) => b.ms_played - a.ms_played).slice(0, 5);
    return {
      year,
      msPlayed: totals.ms_played,
      playCount: totals.play_count,
      topArtists,
      topTrack: trackByYear.get(year) ?? null,
      monthly: monthlyByYear.get(year) ?? new Array(12).fill(0)
    };
  });
  return yearlySummariesCache;
}
function getYearDetail(year) {
  const db2 = getDb();
  const from = new Date(year, 0, 1).getTime();
  const to = new Date(year + 1, 0, 1).getTime();
  const totals = db2.prepare(`
    SELECT SUM(ms_played) AS ms_played, COUNT(*) AS play_count,
           MIN(timestamp) AS first_play, MAX(timestamp) AS last_play
    FROM listening_history WHERE timestamp >= ? AND timestamp < ?
  `).get(from, to);
  if (!totals.play_count) return null;
  const uniqueCounts = db2.prepare(`
    SELECT COUNT(DISTINCT artist_name) AS artists, COUNT(DISTINCT track_name) AS tracks, COUNT(DISTINCT album_name) AS albums
    FROM listening_history WHERE timestamp >= ? AND timestamp < ? AND media_type = 'track'
  `).get(from, to);
  const topArtists = db2.prepare(`
    SELECT artist_name, SUM(ms_played) AS ms_played, COUNT(*) AS play_count
    FROM listening_history
    WHERE timestamp >= ? AND timestamp < ? AND media_type = 'track' AND artist_name IS NOT NULL
    GROUP BY artist_name ORDER BY ms_played DESC LIMIT 15
  `).all(from, to);
  const topTracks = db2.prepare(`
    SELECT track_name, artist_name, SUM(ms_played) AS ms_played, COUNT(*) AS play_count
    FROM listening_history
    WHERE timestamp >= ? AND timestamp < ? AND media_type = 'track' AND track_name IS NOT NULL
    GROUP BY track_name, artist_name ORDER BY ms_played DESC LIMIT 15
  `).all(from, to);
  const topAlbums = db2.prepare(`
    SELECT album_name, artist_name, SUM(ms_played) AS ms_played, COUNT(*) AS play_count
    FROM listening_history
    WHERE timestamp >= ? AND timestamp < ? AND media_type = 'track' AND album_name IS NOT NULL
    GROUP BY album_name, artist_name ORDER BY ms_played DESC LIMIT 15
  `).all(from, to);
  const monthlyRows = db2.prepare(`
    SELECT CAST(strftime('%m', datetime(timestamp/1000, 'unixepoch', 'localtime')) AS INTEGER) AS month,
           SUM(ms_played) AS ms_played
    FROM listening_history WHERE timestamp >= ? AND timestamp < ? GROUP BY month
  `).all(from, to);
  const monthly = new Array(12).fill(0);
  for (const r of monthlyRows) monthly[r.month - 1] = r.ms_played;
  const dowRows = db2.prepare(`
    SELECT CAST(strftime('%w', datetime(timestamp/1000, 'unixepoch', 'localtime')) AS INTEGER) AS dow,
           SUM(ms_played) AS ms_played
    FROM listening_history WHERE timestamp >= ? AND timestamp < ? GROUP BY dow
  `).all(from, to);
  const dayOfWeek = new Array(7).fill(0);
  for (const r of dowRows) dayOfWeek[r.dow] = r.ms_played;
  const hourRows = db2.prepare(`
    SELECT CAST(strftime('%H', datetime(timestamp/1000, 'unixepoch', 'localtime')) AS INTEGER) AS hour,
           SUM(ms_played) AS ms_played
    FROM listening_history WHERE timestamp >= ? AND timestamp < ? GROUP BY hour
  `).all(from, to);
  const hourOfDay = new Array(24).fill(0);
  for (const r of hourRows) hourOfDay[r.hour] = r.ms_played;
  return {
    year,
    msPlayed: totals.ms_played ?? 0,
    playCount: totals.play_count,
    uniqueArtists: uniqueCounts.artists,
    uniqueTracks: uniqueCounts.tracks,
    uniqueAlbums: uniqueCounts.albums,
    firstPlay: totals.first_play,
    lastPlay: totals.last_play,
    topArtists,
    topTracks,
    topAlbums,
    monthly,
    dayOfWeek,
    hourOfDay
  };
}
function getArtistMonthlyForYear(year, artistName) {
  const db2 = getDb();
  const from = new Date(year, 0, 1).getTime();
  const to = new Date(year + 1, 0, 1).getTime();
  const rows = db2.prepare(`
    SELECT CAST(strftime('%m', datetime(timestamp/1000, 'unixepoch', 'localtime')) AS INTEGER) AS month,
           SUM(ms_played) AS ms_played
    FROM listening_history
    WHERE timestamp >= ? AND timestamp < ? AND artist_name = ?
    GROUP BY month
  `).all(from, to, artistName);
  const monthly = new Array(12).fill(0);
  for (const r of rows) monthly[r.month - 1] = r.ms_played;
  return monthly;
}
const JOURNAL_DIR_NAME = "Journal Entries";
function sanitizeFileName$1(name) {
  return name.replace(/[\/\\:*?"<>|]/g, "").replace(/\s+/g, " ").replace(/^\.+/, "").trim().slice(0, 200).trim();
}
async function pathExists$2(p) {
  try {
    await fs$1.access(p);
    return true;
  } catch {
    return false;
  }
}
async function uniquePath(dir, stem, ext) {
  let n = 1;
  let dest = path.join(dir, `${stem}${ext}`);
  while (await pathExists$2(dest)) {
    n += 1;
    dest = path.join(dir, `${stem} (${n})${ext}`);
  }
  return dest;
}
async function syncJournalFile(entryId) {
  const entry = getEntry(entryId);
  if (!entry || entry.type !== "journal") return;
  const text = entry.rich_text_json ? extractPlainText(JSON.parse(entry.rich_text_json)) : "";
  let destPath;
  if (entry.file_path) {
    destPath = path.join(getLibraryPath(), entry.file_path);
  } else {
    const dir = path.join(getFilesPath(), JOURNAL_DIR_NAME);
    await fs$1.mkdir(dir, { recursive: true });
    const stem = sanitizeFileName$1(entry.title ?? "") || `Journal ${new Date(entry.timestamp).toISOString().slice(0, 10)}`;
    destPath = await uniquePath(dir, stem, ".txt");
  }
  noteSelfWrite(destPath);
  await fs$1.writeFile(destPath, text, "utf8");
  const hash = await computeFileHash(destPath);
  const relPath = path.relative(getLibraryPath(), destPath).split(path.sep).join("/");
  updateEntry(entryId, {
    file_path: relPath,
    content_hash: hash,
    original_file_name: entry.original_file_name ?? path.basename(destPath)
  });
}
async function backfillJournalFiles() {
  const candidates = getJournalsNeedingFile();
  for (const entry of candidates) await syncJournalFile(entry.id);
  return candidates.length;
}
let session = null;
async function disposeSession() {
  if (!session) return;
  const s = session;
  session = null;
  try {
    s.srcDb.close();
  } catch {
  }
  await fs$1.rm(s.tmpDir, { recursive: true, force: true }).catch(() => {
  });
}
async function cancelMerge() {
  await disposeSession();
}
async function prepareMerge(zipPath, onProgress) {
  if (isCurrentlySyncing()) {
    throw new Error("A library sync is in progress — wait for it to finish before merging.");
  }
  await disposeSession();
  const tmpDir = await fs$1.mkdtemp(path.join(electron.app.getPath("temp"), "timeline-merge-"));
  try {
    let extracted = 0;
    await extractZip(zipPath, {
      dir: tmpDir,
      onEntry: (entry, zipfile) => {
        extracted++;
        onProgress({ phase: "extracting", completed: extracted, total: zipfile.entryCount, current: entry.fileName });
      }
    });
    const manifest = await readAndValidateManifest(tmpDir);
    if (manifest.exportType !== "full") {
      throw new Error("Only full backups can be merged — use 'Export full backup' on the other machine.");
    }
    const srcDb = new Database(path.join(tmpDir, "timeline.db"));
    initSchema(srcDb);
    session = { zipPath, tmpDir, srcDb, manifest, plan: [] };
  } catch (err) {
    await fs$1.rm(tmpDir, { recursive: true, force: true }).catch(() => {
    });
    session = null;
    throw err;
  }
  return analyze(session, onProgress);
}
async function analyze(s, onProgress) {
  const dest = getDb();
  const src = s.srcDb;
  const findByHash = dest.prepare("SELECT * FROM entries WHERE content_hash = ? LIMIT 1");
  const findJournal = dest.prepare(
    `SELECT * FROM entries WHERE content_hash = ? AND type = 'journal' AND timestamp = ? LIMIT 1`
  );
  const findByShape = dest.prepare("SELECT * FROM entries WHERE type = ? AND timestamp = ? AND title IS ? LIMIT 1");
  const srcEntries = src.prepare("SELECT * FROM entries ORDER BY id").all();
  const plan = [];
  const newByKey = /* @__PURE__ */ new Map();
  let entriesNew = 0, entriesDuplicate = 0, entriesMissingFile = 0;
  for (let i = 0; i < srcEntries.length; i++) {
    const e = srcEntries[i];
    let archivePath = null;
    if (e.file_path && e.import_mode === "copy") {
      const cand = path.join(s.tmpDir, e.file_path);
      try {
        await fs$1.access(cand);
        archivePath = cand;
      } catch {
      }
    }
    const key2 = e.content_hash == null ? null : e.type === "journal" ? `${e.content_hash}@${e.timestamp}` : e.content_hash;
    const existing = e.content_hash ? e.type === "journal" ? findJournal.get(e.content_hash, e.timestamp) : findByHash.get(e.content_hash) : findByShape.get(e.type, e.timestamp, e.title);
    if (existing) {
      const canRelink = !!existing.is_missing && existing.import_mode === "copy" && archivePath !== null;
      plan.push({ src: e, action: canRelink ? "relink" : "duplicate", existingId: existing.id, archivePath });
      entriesDuplicate++;
    } else if (key2 != null && newByKey.has(key2)) {
      plan.push({ src: e, action: "dup-of-new", dupOfSrcId: newByKey.get(key2), archivePath });
      entriesDuplicate++;
    } else {
      if (key2 != null) newByKey.set(key2, e.id);
      plan.push({ src: e, action: "new", archivePath });
      entriesNew++;
      if (e.file_path && !archivePath) entriesMissingFile++;
    }
    if (i % 100 === 0 || i === srcEntries.length - 1) {
      onProgress({ phase: "analyzing", completed: i + 1, total: srcEntries.length, current: e.title ?? "" });
    }
  }
  s.plan = plan;
  const destTag = dest.prepare("SELECT id FROM tags WHERE name = ?");
  const tagsNew = src.prepare("SELECT name FROM tags").all().filter((t) => !destTag.get(t.name)).length;
  const destRootGroup = dest.prepare("SELECT id FROM groups WHERE parent_id IS NULL AND name = ? COLLATE NOCASE");
  const destChildGroup = dest.prepare("SELECT id FROM groups WHERE parent_id = ? AND name = ? COLLATE NOCASE");
  const srcGroups = src.prepare("SELECT * FROM groups ORDER BY id").all();
  let groupsNew = 0;
  {
    const mapped = /* @__PURE__ */ new Map();
    let pending = [...srcGroups];
    while (pending.length > 0) {
      const next = [];
      for (const g of pending) {
        const parent = g.parent_id == null ? null : mapped.get(g.parent_id);
        if (g.parent_id != null && parent === void 0) {
          next.push(g);
          continue;
        }
        if (parent === "new") {
          mapped.set(g.id, "new");
          groupsNew++;
          continue;
        }
        const hit = parent == null ? destRootGroup.get(g.name) : destChildGroup.get(parent, g.name);
        if (hit) mapped.set(g.id, hit.id);
        else {
          mapped.set(g.id, "new");
          groupsNew++;
        }
      }
      if (next.length === pending.length) break;
      pending = next;
    }
  }
  const destPerson = dest.prepare("SELECT id FROM people WHERE name = ? COLLATE NOCASE AND kind = ?");
  const peopleNew = src.prepare("SELECT name, kind FROM people").all().filter((p) => !destPerson.get(p.name, p.kind)).length;
  const volumesNew = src.prepare("SELECT volume_serial FROM volumes").all().filter((v) => !getVolumeBySerial(v.volume_serial)).length;
  const destEvent = dest.prepare("SELECT id FROM events WHERE title = ? AND date_from = ? AND date_to IS ?");
  const eventsNew = src.prepare("SELECT title, date_from, date_to FROM events").all().filter((ev) => !destEvent.get(ev.title, ev.date_from, ev.date_to)).length;
  const destPlay = dest.prepare("SELECT 1 FROM listening_history WHERE timestamp = ? AND spotify_uri IS ? AND ms_played = ?");
  const playsNew = src.prepare("SELECT timestamp, spotify_uri, ms_played FROM listening_history").all().filter((p) => !destPlay.get(p.timestamp, p.spotify_uri, p.ms_played)).length;
  const destShelfCat = dest.prepare("SELECT id FROM shelf_categories WHERE kind = ? AND name = ? COLLATE NOCASE");
  const shelfCategoriesNew = src.prepare("SELECT kind, name FROM shelf_categories").all().filter((c) => !destShelfCat.get(c.kind, c.name)).length;
  const planBySrcId = new Map(plan.map((p) => [p.src.id, p]));
  const destShelfItem = dest.prepare("SELECT 1 FROM shelf_items WHERE entry_id = ?");
  let shelfItemsNew = 0;
  for (const r of src.prepare("SELECT entry_id FROM shelf_items").all()) {
    const p = planBySrcId.get(r.entry_id);
    if (!p) continue;
    if (p.action === "new" || p.action === "dup-of-new") shelfItemsNew++;
    else if (!destShelfItem.get(p.existingId)) shelfItemsNew++;
  }
  return {
    zipPath: s.zipPath,
    exportedAt: s.manifest.exportedAt,
    appVersion: s.manifest.appVersion,
    entriesNew,
    entriesDuplicate,
    entriesMissingFile,
    tagsNew,
    groupsNew,
    peopleNew,
    eventsNew,
    playsNew,
    volumesNew,
    shelfCategoriesNew,
    shelfItemsNew
  };
}
async function executeMerge(onProgress) {
  if (!session) throw new Error("No merge in progress — pick a backup archive first.");
  if (isCurrentlySyncing()) {
    throw new Error("A library sync is in progress — wait for it to finish before merging.");
  }
  const s = session;
  const copiedFiles = [];
  stopWatcher();
  try {
    await analyze(s, onProgress);
    const toCopy = s.plan.filter((p) => (p.action === "new" || p.action === "relink") && p.archivePath !== null);
    for (let i = 0; i < toCopy.length; i++) {
      const p = toCopy[i];
      const fileName = path.basename(p.src.file_path);
      const relDir = path.posix.dirname(p.src.file_path).replace(/^files\/?/, "");
      const destDir = path.join(getFilesPath(), relDir);
      await fs$1.mkdir(destDir, { recursive: true });
      const destName = await copyWithUniqueName(p.archivePath, destDir, fileName);
      const destAbs = path.join(destDir, destName);
      copiedFiles.push(destAbs);
      p.destFilePath = path.join("files", relDir, destName).split(path.sep).join("/");
      if (p.action === "new") {
        const stem = `${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
        const thumbs = { small: null, medium: null, large: null };
        for (const size of ["small", "medium", "large"]) {
          const srcThumb = p.src[`thumbnail_${size}`];
          if (!srcThumb) continue;
          const srcAbs = path.join(s.tmpDir, srcThumb);
          const ext = path.extname(srcThumb) || ".webp";
          const destThumbAbs = path.join(getThumbnailPath(size), `${stem}${ext}`);
          try {
            await fs$1.copyFile(srcAbs, destThumbAbs, fs$1.constants.COPYFILE_EXCL);
            copiedFiles.push(destThumbAbs);
            thumbs[size] = `thumbnails/${size}/${stem}${ext}`;
          } catch {
          }
        }
        p.destThumbs = thumbs;
      }
      if (i % 20 === 0 || i === toCopy.length - 1) {
        onProgress({ phase: "copying", completed: i + 1, total: toCopy.length, current: fileName });
      }
    }
    const result = getDb().transaction(() => runMergeTransaction(s, onProgress))();
    try {
      const spotifySrc = path.join(s.tmpDir, "spotify");
      for (const name of await fs$1.readdir(spotifySrc).catch(() => [])) {
        await fs$1.copyFile(path.join(spotifySrc, name), path.join(getSpotifyPath(), name), fs$1.constants.COPYFILE_EXCL).catch(() => {
        });
      }
    } catch {
    }
    for (const id of result.journalIdsNeedingFile) {
      await syncJournalFile(id).catch(() => {
      });
    }
    onProgress({ phase: "done", completed: 1, total: 1, current: "" });
    return result.summary;
  } catch (err) {
    for (const f of copiedFiles) await fs$1.rm(f, { force: true }).catch(() => {
    });
    throw err;
  } finally {
    startWatcher();
    await disposeSession();
  }
}
function runMergeTransaction(s, onProgress) {
  const dest = getDb();
  const src = s.srcDb;
  const volumeMap = /* @__PURE__ */ new Map();
  for (const v of src.prepare("SELECT * FROM volumes").all()) {
    const existing = getVolumeBySerial(v.volume_serial);
    if (existing) volumeMap.set(v.id, existing.id);
    else {
      volumeMap.set(v.id, insertVolume({
        label: v.label,
        volume_serial: v.volume_serial,
        last_mount_path: v.last_mount_path,
        last_seen_at: v.last_seen_at,
        created_at: v.created_at
      }));
    }
  }
  const tagMap = /* @__PURE__ */ new Map();
  let tagsCreated = 0;
  const destTag = dest.prepare("SELECT id FROM tags WHERE name = ?");
  const insTag = dest.prepare("INSERT INTO tags (name) VALUES (?)");
  for (const t of src.prepare("SELECT * FROM tags").all()) {
    const hit = destTag.get(t.name);
    if (hit) tagMap.set(t.id, hit.id);
    else {
      tagMap.set(t.id, insTag.run(t.name).lastInsertRowid);
      tagsCreated++;
    }
  }
  const groupMap = /* @__PURE__ */ new Map();
  let groupsCreated = 0;
  const destRootGroup = dest.prepare("SELECT * FROM groups WHERE parent_id IS NULL AND name = ? COLLATE NOCASE");
  const destChildGroup = dest.prepare("SELECT * FROM groups WHERE parent_id = ? AND name = ? COLLATE NOCASE");
  const insGroup = dest.prepare(`
    INSERT INTO groups (name, parent_id, color, description, date_from, date_to, created_at)
    VALUES (@name, @parent_id, @color, @description, @date_from, @date_to, @created_at)
  `);
  const fillGroup = dest.prepare(`
    UPDATE groups SET
      description = COALESCE(description, @description),
      date_from   = COALESCE(date_from, @date_from),
      date_to     = COALESCE(date_to, @date_to)
    WHERE id = @id
  `);
  let pendingGroups = src.prepare("SELECT * FROM groups ORDER BY id").all();
  while (pendingGroups.length > 0) {
    const next = [];
    for (const g of pendingGroups) {
      if (g.parent_id != null && !groupMap.has(g.parent_id)) {
        next.push(g);
        continue;
      }
      const parentId = g.parent_id == null ? null : groupMap.get(g.parent_id);
      const hit = parentId == null ? destRootGroup.get(g.name) : destChildGroup.get(parentId, g.name);
      if (hit) {
        groupMap.set(g.id, hit.id);
        fillGroup.run({ id: hit.id, description: g.description, date_from: g.date_from, date_to: g.date_to });
      } else {
        groupMap.set(g.id, insGroup.run({
          name: g.name,
          parent_id: parentId,
          color: g.color,
          description: g.description,
          date_from: g.date_from,
          date_to: g.date_to,
          created_at: g.created_at
        }).lastInsertRowid);
        groupsCreated++;
      }
    }
    if (next.length === pendingGroups.length) break;
    pendingGroups = next;
  }
  const peopleMap = /* @__PURE__ */ new Map();
  let peopleCreated = 0;
  const destPerson = dest.prepare("SELECT * FROM people WHERE name = ? COLLATE NOCASE AND kind = ?");
  const insPerson = dest.prepare(`
    INSERT INTO people (kind, name, color, relationship, birthday, notes, email, phone, address, species, breed, avatar_entry_id, created_at)
    VALUES (@kind, @name, @color, @relationship, @birthday, @notes, @email, @phone, @address, @species, @breed, NULL, @created_at)
  `);
  const fillPerson = dest.prepare(`
    UPDATE people SET
      relationship = COALESCE(relationship, @relationship),
      birthday     = COALESCE(birthday, @birthday),
      notes        = COALESCE(notes, @notes),
      email        = COALESCE(email, @email),
      phone        = COALESCE(phone, @phone),
      address      = COALESCE(address, @address),
      species      = COALESCE(species, @species),
      breed        = COALESCE(breed, @breed)
    WHERE id = @id
  `);
  const srcPeople = src.prepare("SELECT * FROM people").all();
  for (const p of srcPeople) {
    const hit = destPerson.get(p.name, p.kind);
    if (hit) {
      peopleMap.set(p.id, hit.id);
      fillPerson.run({
        id: hit.id,
        relationship: p.relationship,
        birthday: p.birthday,
        notes: p.notes,
        email: p.email,
        phone: p.phone,
        address: p.address,
        species: p.species,
        breed: p.breed
      });
    } else {
      peopleMap.set(p.id, insPerson.run({
        kind: p.kind,
        name: p.name,
        color: p.color,
        relationship: p.relationship,
        birthday: p.birthday,
        notes: p.notes,
        email: p.email,
        phone: p.phone,
        address: p.address,
        species: p.species,
        breed: p.breed,
        created_at: p.created_at
      }).lastInsertRowid);
      peopleCreated++;
    }
  }
  const entryMap = /* @__PURE__ */ new Map();
  const journalIdsNeedingFile = [];
  let entriesImported = 0, duplicatesSkipped = 0, missingFiles = 0;
  for (let i = 0; i < s.plan.length; i++) {
    const p = s.plan[i];
    const e = p.src;
    if (p.action === "duplicate" || p.action === "relink") {
      entryMap.set(e.id, p.existingId);
      duplicatesSkipped++;
      const destEntry = getEntry(p.existingId);
      if (destEntry) {
        const patch = {};
        if (destEntry.latitude == null && e.latitude != null) {
          patch.latitude = e.latitude;
          patch.longitude = e.longitude;
          patch.gps_scanned = 1;
        }
        if (destEntry.group_id == null && e.group_id != null && groupMap.has(e.group_id)) {
          patch.group_id = groupMap.get(e.group_id);
        }
        if (p.action === "relink" && p.destFilePath) {
          patch.file_path = p.destFilePath;
          patch.is_missing = 0;
        }
        if (Object.keys(patch).length > 0) updateEntry(p.existingId, patch);
      }
    } else if (p.action === "dup-of-new") {
      const mapped = entryMap.get(p.dupOfSrcId);
      if (mapped != null) entryMap.set(e.id, mapped);
      duplicatesSkipped++;
    } else {
      const fileMissing = e.file_path != null && p.destFilePath == null;
      if (fileMissing) missingFiles++;
      const newId = insertEntry({
        type: e.type,
        timestamp: e.timestamp,
        title: e.title,
        // Missing from the archive: keep the source path so relink-by-hash can
        // recover it later (e.g. when the drive it lives on is attached here).
        file_path: p.destFilePath ?? e.file_path,
        thumbnail_small: p.destThumbs?.small ?? null,
        thumbnail_medium: p.destThumbs?.medium ?? null,
        thumbnail_large: p.destThumbs?.large ?? null,
        duration_seconds: e.duration_seconds,
        rich_text_json: e.rich_text_json,
        group_id: e.group_id != null ? groupMap.get(e.group_id) ?? null : null,
        needs_date_review: e.needs_date_review,
        is_missing: fileMissing ? 1 : 0,
        content_hash: e.content_hash,
        original_file_name: e.original_file_name,
        import_mode: e.import_mode,
        volume_id: e.volume_id != null ? volumeMap.get(e.volume_id) ?? null : null,
        latitude: e.latitude,
        longitude: e.longitude,
        gps_scanned: e.gps_scanned,
        created_at: e.created_at
        // when it was really added — just on the other machine
      });
      entryMap.set(e.id, newId);
      entriesImported++;
      if (e.type === "journal" && e.file_path == null) journalIdsNeedingFile.push(newId);
    }
    if (i % 100 === 0 || i === s.plan.length - 1) {
      onProgress({ phase: "merging", completed: i + 1, total: s.plan.length, current: e.title ?? "" });
    }
  }
  const insEntryTag = dest.prepare("INSERT OR IGNORE INTO entry_tags (entry_id, tag_id) VALUES (?, ?)");
  for (const r of src.prepare("SELECT * FROM entry_tags").all()) {
    const eId = entryMap.get(r.entry_id);
    const tId = tagMap.get(r.tag_id);
    if (eId != null && tId != null) insEntryTag.run(eId, tId);
  }
  const insEntryPerson = dest.prepare("INSERT OR IGNORE INTO entry_people (entry_id, person_id) VALUES (?, ?)");
  for (const r of src.prepare("SELECT * FROM entry_people").all()) {
    const eId = entryMap.get(r.entry_id);
    const pId = peopleMap.get(r.person_id);
    if (eId != null && pId != null) insEntryPerson.run(eId, pId);
  }
  const insGroupTag = dest.prepare("INSERT OR IGNORE INTO group_tags (group_id, tag_id) VALUES (?, ?)");
  for (const r of src.prepare("SELECT * FROM group_tags").all()) {
    const gId = groupMap.get(r.group_id);
    const tId = tagMap.get(r.tag_id);
    if (gId != null && tId != null) insGroupTag.run(gId, tId);
  }
  const shelfCatMap = /* @__PURE__ */ new Map();
  let shelfCategoriesCreated = 0;
  const destShelfCat = dest.prepare("SELECT id FROM shelf_categories WHERE kind = ? AND name = ? COLLATE NOCASE");
  const destShelfCatByFolder = dest.prepare("SELECT id FROM shelf_categories WHERE kind = ? AND folder_name = ? COLLATE NOCASE");
  const insShelfCat = dest.prepare(`
    INSERT INTO shelf_categories (kind, name, folder_name, created_at) VALUES (?, ?, ?, ?)
  `);
  for (const c of src.prepare("SELECT * FROM shelf_categories").all()) {
    const hit = destShelfCat.get(c.kind, c.name);
    if (hit) {
      shelfCatMap.set(c.id, hit.id);
      continue;
    }
    let folderName = c.folder_name;
    for (let n = 2; destShelfCatByFolder.get(c.kind, folderName); n++) folderName = `${c.folder_name}_${n}`;
    shelfCatMap.set(c.id, insShelfCat.run(c.kind, c.name, folderName, c.created_at).lastInsertRowid);
    shelfCategoriesCreated++;
  }
  let shelfItemsImported = 0;
  const insShelfItem = dest.prepare(`
    INSERT OR IGNORE INTO shelf_items (entry_id, kind, category_id, added_at) VALUES (?, ?, ?, ?)
  `);
  for (const r of src.prepare("SELECT * FROM shelf_items").all()) {
    const eId = entryMap.get(r.entry_id);
    if (eId == null) continue;
    const cId = r.category_id != null ? shelfCatMap.get(r.category_id) ?? null : null;
    shelfItemsImported += insShelfItem.run(eId, r.kind, cId, r.added_at).changes;
  }
  const insRef = dest.prepare("INSERT OR IGNORE INTO entry_references (entry_id, ref_entry_id) VALUES (?, ?)");
  for (const r of src.prepare("SELECT * FROM entry_references").all()) {
    const a = entryMap.get(r.entry_id);
    const b = entryMap.get(r.ref_entry_id);
    if (a != null && b != null && a !== b) insRef.run(a, b);
  }
  const setAvatar = dest.prepare("UPDATE people SET avatar_entry_id = ? WHERE id = ? AND avatar_entry_id IS NULL");
  for (const p of srcPeople) {
    if (p.avatar_entry_id == null) continue;
    const avatarId = entryMap.get(p.avatar_entry_id);
    const personId = peopleMap.get(p.id);
    if (avatarId != null && personId != null) setAvatar.run(avatarId, personId);
  }
  let eventsCreated = 0;
  const destEvent = dest.prepare("SELECT id FROM events WHERE title = ? AND date_from = ? AND date_to IS ?");
  const insEvent = dest.prepare(`
    INSERT INTO events (title, description, color, date_from, date_to, created_at)
    VALUES (@title, @description, @color, @date_from, @date_to, @created_at)
  `);
  for (const ev of src.prepare("SELECT title, description, color, date_from, date_to, created_at FROM events").all()) {
    if (destEvent.get(ev.title, ev.date_from, ev.date_to)) continue;
    insEvent.run(ev);
    eventsCreated++;
  }
  const srcPlays = src.prepare(`
    SELECT timestamp, track_name, artist_name, album_name, ms_played, media_type, spotify_uri
    FROM listening_history
  `).all();
  const playsInserted = srcPlays.length > 0 ? insertPlays(srcPlays) : 0;
  return {
    summary: {
      entriesImported,
      duplicatesSkipped,
      missingFiles,
      tagsCreated,
      groupsCreated,
      peopleCreated,
      eventsCreated,
      playsInserted,
      shelfCategoriesCreated,
      shelfItemsImported
    },
    journalIdsNeedingFile
  };
}
function progressSender$1(sender) {
  return (e) => {
    if (!sender.isDestroyed()) sender.send("backup:progress", e);
  };
}
function registerBackupHandlers() {
  electron.ipcMain.handle("backup:export", async (event, type) => {
    const win = electron.BrowserWindow.fromWebContents(event.sender) ?? electron.BrowserWindow.getAllWindows()[0];
    const date = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
    const result = await electron.dialog.showSaveDialog(win, {
      title: type === "full" ? "Export full backup" : "Export metadata-only backup",
      defaultPath: `timeline-${type === "full" ? "backup" : "metadata"}-${date}.zip`,
      filters: [{ name: "Zip archive", extensions: ["zip"] }]
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    const summary = await exportBackup(result.filePath, type, progressSender$1(event.sender));
    return { canceled: false, path: result.filePath, ...summary };
  });
  electron.ipcMain.handle("backup:pickArchive", async (event) => {
    const win = electron.BrowserWindow.fromWebContents(event.sender) ?? electron.BrowserWindow.getAllWindows()[0];
    const result = await electron.dialog.showOpenDialog(win, {
      title: "Select backup archive",
      filters: [{ name: "Timeline backup", extensions: ["zip"] }],
      properties: ["openFile"]
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  electron.ipcMain.handle("backup:import", async (event, zipPath, destDir) => {
    return importBackup(zipPath, destDir, progressSender$1(event.sender));
  });
  electron.ipcMain.handle("backup:prepareMerge", async (event, zipPath) => {
    return prepareMerge(zipPath, progressSender$1(event.sender));
  });
  electron.ipcMain.handle("backup:executeMerge", async (event) => {
    return executeMerge(progressSender$1(event.sender));
  });
  electron.ipcMain.handle("backup:cancelMerge", async () => {
    return cancelMerge();
  });
}
function sanitizeFileName(name) {
  return name.replace(/[/\\:*?"<>|\u0000-\u001f]/g, "").replace(/\s+/g, " ").replace(/^\.+/, "").trim().slice(0, 200).trim();
}
async function pathExists$1(p) {
  try {
    await fs$1.access(p);
    return true;
  } catch {
    return false;
  }
}
function registerEntryHandlers() {
  electron.ipcMain.handle("entries:histogram", (_, from, to, zoomLevel, groupId) => getHistogram(from, to, zoomLevel, groupId ?? void 0));
  electron.ipcMain.handle("entries:forDay", (_, dateMs) => getEntriesForDay(dateMs));
  electron.ipcMain.handle("entries:forPeriod", (_, from, to, groupId) => getEntriesForPeriod(from, to, groupId ?? void 0));
  electron.ipcMain.handle("entries:extent", () => getDataExtent());
  electron.ipcMain.handle("entries:locations", () => getEntriesWithLocation());
  electron.ipcMain.handle("entries:search", (_, filters, page) => searchEntries(filters ?? {}, page));
  electron.ipcMain.handle("entries:searchCount", (_, filters) => countSearchResults(filters ?? {}));
  electron.ipcMain.handle("entries:listAll", (_, opts) => listAllEntries(opts));
  electron.ipcMain.handle("entries:listAllCount", (_, opts) => countAllEntries(opts ?? {}));
  electron.ipcMain.handle("entries:listAllIds", (_, opts) => listAllEntryIds(opts ?? {}));
  electron.ipcMain.handle("entries:monthBuckets", (_, opts) => getMonthBuckets(opts));
  electron.ipcMain.handle("entries:recentlyAdded", (_, opts) => getRecentlyAdded(opts));
  electron.ipcMain.handle("entries:recentlyAddedCount", (_, opts) => countRecentlyAdded(opts ?? {}));
  electron.ipcMain.handle("entries:references", (_, entryId) => getEntryReferences(entryId));
  electron.ipcMain.handle("entries:existingIds", (_, ids) => existingEntryIds(Array.isArray(ids) ? ids : []));
  electron.ipcMain.handle("entries:setReferences", (_, entryId, refEntryIds) => setEntryReferences(entryId, refEntryIds));
  electron.ipcMain.handle("entries:referencedBy", (_, entryId) => getEntryReferencedBy(entryId));
  electron.ipcMain.handle("entries:get", (_, id) => getEntry(id));
  electron.ipcMain.handle("entries:update", async (_, id, patch) => {
    updateEntry(id, patch);
    if (patch.rich_text_json !== void 0 && getEntry(id)?.type === "journal") {
      await syncJournalFile(id);
    }
  });
  electron.ipcMain.handle("entries:rename", async (_, id, newTitle, renameOnDisk) => {
    const entry = getEntry(id);
    if (!entry) return { ok: false, fileRenamed: false, error: "Entry not found." };
    const title = newTitle.trim() || null;
    if (!renameOnDisk || !entry.file_path || entry.is_missing) {
      updateEntry(id, { title });
      return { ok: true, fileRenamed: false };
    }
    const abs = resolveEntryAbsolutePath(entry);
    if (!abs) {
      updateEntry(id, { title });
      return { ok: true, fileRenamed: false, note: "The file is not currently reachable, so only the display name was changed." };
    }
    const ext = path.posix.extname(entry.file_path);
    const stem = sanitizeFileName(title ?? "");
    if (!stem) {
      updateEntry(id, { title });
      return { ok: true, fileRenamed: false, note: "That name has no characters usable in a file name, so only the display name was changed." };
    }
    const dir = path.dirname(abs);
    let base = stem + ext;
    let dest = path.join(dir, base);
    if (path.resolve(dest) !== path.resolve(abs)) {
      let n = 1;
      while (await pathExists$1(dest)) {
        n += 1;
        base = `${stem} (${n})${ext}`;
        dest = path.join(dir, base);
      }
    }
    try {
      if (path.resolve(dest) !== path.resolve(abs)) {
        noteSelfWrite(dest);
        await fs$1.rename(abs, dest);
      }
    } catch (err) {
      updateEntry(id, { title });
      return { ok: false, fileRenamed: false, error: `Could not rename the file on disk: ${err.message}` };
    }
    const dirPart = path.posix.dirname(entry.file_path);
    const newFilePath = dirPart === "." ? base : `${dirPart}/${base}`;
    updateEntry(id, {
      title,
      file_path: newFilePath,
      original_file_name: entry.original_file_name ?? path.posix.basename(entry.file_path)
    });
    return { ok: true, fileRenamed: true };
  });
  electron.ipcMain.handle("entries:setDate", async (_, params) => {
    const { ids, mode, value, writeExif } = params;
    if (mode === "set") setEntriesTimestamp(ids, value);
    else shiftEntriesTimestamp(ids, value);
    const result = { updated: ids.length, exifWritten: 0, exifSkipped: 0, exifFailed: 0 };
    if (!writeExif) return result;
    for (const id of ids) {
      const entry = getEntry(id);
      const writable = entry && (entry.type === "photo" || entry.type === "video") && entry.import_mode === "copy" && !entry.is_missing;
      const abs = writable ? resolveEntryAbsolutePath(entry) : null;
      if (!abs) {
        result.exifSkipped++;
        continue;
      }
      try {
        await writePhotoDate(abs, entry.timestamp);
        const hash = await computeFileHash(abs);
        updateEntry(id, { content_hash: hash });
        result.exifWritten++;
      } catch {
        result.exifFailed++;
      }
    }
    return result;
  });
  electron.ipcMain.handle("entries:setLocation", async (_, params) => {
    const { ids, latitude, longitude, writeExif } = params;
    for (const id of ids) {
      updateEntry(id, { latitude, longitude, gps_scanned: 1 });
    }
    const result = { updated: ids.length, exifWritten: 0, exifSkipped: 0, exifFailed: 0 };
    if (!writeExif) return result;
    for (const id of ids) {
      const entry = getEntry(id);
      const writable = entry && (entry.type === "photo" || entry.type === "video") && entry.import_mode === "copy" && !entry.is_missing;
      const abs = writable ? resolveEntryAbsolutePath(entry) : null;
      if (!abs) {
        result.exifSkipped++;
        continue;
      }
      try {
        await writePhotoGPS(abs, latitude, longitude);
        const hash = await computeFileHash(abs);
        updateEntry(id, { content_hash: hash });
        result.exifWritten++;
      } catch {
        result.exifFailed++;
      }
    }
    return result;
  });
  electron.ipcMain.handle("library:rescan", async (event) => {
    const sender = event.sender;
    const result = await rescanLibrary((evt) => {
      if (!sender.isDestroyed()) sender.send("library:rescanProgress", evt);
    });
    result.journalFilesWritten = await backfillJournalFiles();
    return result;
  });
  electron.ipcMain.handle("entries:delete", async (_, ids) => {
    const entries = ids.map((id) => getEntry(id)).filter(Boolean);
    const libraryPath = getLibraryPath();
    for (const entry of entries) {
      for (const key2 of ["thumbnail_small", "thumbnail_medium", "thumbnail_large"]) {
        const rel = entry[key2];
        if (!rel) continue;
        try {
          await fs$1.unlink(path.join(libraryPath, rel));
        } catch {
        }
      }
      if (entry.import_mode === "copy" && entry.file_path) {
        try {
          await electron.shell.trashItem(path.join(libraryPath, entry.file_path));
        } catch {
        }
      }
    }
    deleteEntries(ids);
  });
  electron.ipcMain.handle("entries:create", async (_, data) => {
    const id = insertEntry({
      type: data.type,
      timestamp: data.timestamp,
      title: data.title ?? null,
      file_path: null,
      thumbnail_small: null,
      thumbnail_medium: null,
      thumbnail_large: null,
      duration_seconds: null,
      rich_text_json: data.rich_text_json ?? null,
      group_id: data.group_id ?? null,
      needs_date_review: 0,
      is_missing: 0,
      content_hash: null,
      original_file_name: null,
      import_mode: "copy",
      volume_id: null,
      latitude: null,
      longitude: null,
      gps_scanned: 0,
      created_at: Date.now()
    });
    if (data.type === "journal") await syncJournalFile(id);
    return id;
  });
}
function listEvents() {
  return getDb().prepare("SELECT * FROM events ORDER BY date_from, title").all();
}
function createEvent(data) {
  const db2 = getDb();
  const result = db2.prepare(`
    INSERT INTO events (title, description, color, date_from, date_to, created_at)
    VALUES (@title, @description, @color, @date_from, @date_to, @created_at)
  `).run({
    title: data.title,
    description: data.description ?? null,
    color: data.color,
    date_from: data.date_from,
    date_to: data.date_to ?? null,
    created_at: Date.now()
  });
  return db2.prepare("SELECT * FROM events WHERE id = ?").get(result.lastInsertRowid);
}
function updateEvent(id, patch) {
  const db2 = getDb();
  const fields = Object.keys(patch).map((k) => `${k} = @${k}`).join(", ");
  db2.prepare(`UPDATE events SET ${fields} WHERE id = @id`).run({ ...patch, id });
  return db2.prepare("SELECT * FROM events WHERE id = ?").get(id);
}
function deleteEvent(id) {
  getDb().prepare("DELETE FROM events WHERE id = ?").run(id);
}
function registerEventHandlers() {
  electron.ipcMain.handle("events:list", () => listEvents());
  electron.ipcMain.handle("events:create", (_, data) => createEvent(data));
  electron.ipcMain.handle("events:update", (_, id, patch) => updateEvent(id, patch));
  electron.ipcMain.handle("events:delete", (_, id) => deleteEvent(id));
}
function registerGroupHandlers() {
  electron.ipcMain.handle("groups:list", () => listGroups());
  electron.ipcMain.handle("groups:statsForPeriod", (_, from, to) => getGroupStatsForPeriod(from, to));
  electron.ipcMain.handle("groups:dateRange", (_, groupId) => getGroupDateRange(groupId));
  electron.ipcMain.handle("groups:create", (_, data) => createGroup(data));
  electron.ipcMain.handle("groups:update", (_, id, patch) => updateGroup(id, patch));
  electron.ipcMain.handle("groups:delete", (_, id) => deleteGroup(id));
  electron.ipcMain.handle("groups:assignEntries", (_, groupId, entryIds) => assignEntriesToGroup(groupId, entryIds));
  electron.ipcMain.handle("groups:removeEntries", (_, entryIds) => removeEntriesFromGroup(entryIds));
  electron.ipcMain.handle("groups:assignEntriesForPeriod", (_, groupId, from, to) => assignEntriesForPeriod(groupId, from, to));
}
function listTags() {
  return getDb().prepare("SELECT * FROM tags ORDER BY name").all();
}
function getOrCreateTag(name) {
  const db2 = getDb();
  const trimmed = name.trim();
  const existing = db2.prepare("SELECT * FROM tags WHERE name = ?").get(trimmed);
  if (existing) return existing;
  const result = db2.prepare("INSERT INTO tags (name) VALUES (?)").run(trimmed);
  return db2.prepare("SELECT * FROM tags WHERE id = ?").get(result.lastInsertRowid);
}
function createTag(name) {
  return getOrCreateTag(name);
}
function deleteTag(id) {
  getDb().prepare("DELETE FROM tags WHERE id = ?").run(id);
}
function getEntryTags(entryId) {
  return getDb().prepare(`
    SELECT t.* FROM tags t
    JOIN entry_tags et ON et.tag_id = t.id
    WHERE et.entry_id = ?
    ORDER BY t.name
  `).all(entryId);
}
function setEntryTags(entryId, tagNames) {
  const db2 = getDb();
  const tags = tagNames.map((n) => n.trim()).filter(Boolean).map(getOrCreateTag);
  db2.transaction(() => {
    db2.prepare("DELETE FROM entry_tags WHERE entry_id = ?").run(entryId);
    const ins = db2.prepare("INSERT OR IGNORE INTO entry_tags (entry_id, tag_id) VALUES (?, ?)");
    for (const t of tags) ins.run(entryId, t.id);
  })();
  return getEntryTags(entryId);
}
function getGroupTags(groupId) {
  return getDb().prepare(`
    SELECT t.* FROM tags t
    JOIN group_tags gt ON gt.tag_id = t.id
    WHERE gt.group_id = ?
    ORDER BY t.name
  `).all(groupId);
}
function setGroupTags(groupId, tagNames) {
  const db2 = getDb();
  const tags = tagNames.map((n) => n.trim()).filter(Boolean).map(getOrCreateTag);
  db2.transaction(() => {
    db2.prepare("DELETE FROM group_tags WHERE group_id = ?").run(groupId);
    const ins = db2.prepare("INSERT OR IGNORE INTO group_tags (group_id, tag_id) VALUES (?, ?)");
    for (const t of tags) ins.run(groupId, t.id);
  })();
  return getGroupTags(groupId);
}
function bulkSetEntryTags(entryIds, tagNames) {
  if (entryIds.length === 0 || tagNames.length === 0) return;
  const db2 = getDb();
  const tags = tagNames.map((n) => n.trim()).filter(Boolean).map(getOrCreateTag);
  if (tags.length === 0) return;
  const ins = db2.prepare("INSERT OR IGNORE INTO entry_tags (entry_id, tag_id) VALUES (?, ?)");
  db2.transaction(() => {
    for (const id of entryIds) {
      for (const t of tags) ins.run(id, t.id);
    }
  })();
}
async function writeImportErrorLog(failures) {
  try {
    const logPath = path.join(electron.app.getPath("userData"), "import-errors.log");
    const lines = [
      `[${(/* @__PURE__ */ new Date()).toISOString()}] ${failures.length} file(s) failed to import:`,
      ...failures.map((f) => `  ${f.file} — ${f.error}`),
      "",
      ""
    ];
    await fs$1.appendFile(logPath, lines.join("\n"), "utf8");
    return logPath;
  } catch {
    return null;
  }
}
function registerIngestHandlers() {
  electron.ipcMain.handle("ingest:pickFiles", async (_event, mode = "files") => {
    const win = electron.BrowserWindow.getFocusedWindow() ?? electron.BrowserWindow.getAllWindows()[0];
    const result = await electron.dialog.showOpenDialog(win, mode === "folder" ? {
      title: "Import folder",
      properties: ["openDirectory", "multiSelections"]
    } : {
      title: "Import files",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "All files", extensions: ["*"] }]
    });
    if (result.canceled) return [];
    return result.filePaths;
  });
  electron.ipcMain.handle("ingest:countFiles", async (_, paths) => {
    const files = await expandPaths(paths);
    const byType = { photo: 0, video: 0, audio: 0, document: 0, journal: 0 };
    for (const f of files) {
      const type = detectType(path.extname(f.filePath));
      byType[type]++;
    }
    return { total: files.length, byType };
  });
  electron.ipcMain.handle("ingest:start", async (event, filePaths, tagNames = []) => {
    const sender = event.sender;
    const send2 = (channel, data) => {
      if (!sender.isDestroyed()) sender.send(channel, data);
    };
    try {
      const { insertedIds, failures, total, duplicates } = await ingestFiles(filePaths, "copy", null, (progress) => {
        send2("ingest:progress", progress);
      });
      if (tagNames.length > 0 && insertedIds.length > 0) {
        bulkSetEntryTags(insertedIds, tagNames);
      }
      if (total === 0) return;
      const logPath = failures.length > 0 ? await writeImportErrorLog(failures) : null;
      const done = { total, imported: insertedIds.length, duplicates, failures, logPath };
      send2("ingest:done", done);
    } catch (e) {
      const failures = [{ file: filePaths.join(", "), error: e.message ?? String(e) }];
      const logPath = await writeImportErrorLog(failures);
      const done = { total: filePaths.length, imported: 0, duplicates: 0, failures, logPath };
      send2("ingest:done", done);
    }
  });
  electron.ipcMain.handle("sync:run", async (event) => {
    const sender = event.sender;
    await runSync((progress) => {
      if (!sender.isDestroyed()) sender.send("sync:progress", progress);
    });
  });
  electron.ipcMain.handle("sync:isSyncing", () => isCurrentlySyncing());
  electron.ipcMain.handle("sync:scanDuplicates", (_, mode) => scanDuplicates(mode));
}
const LAYERS = {
  countries: {
    file: "ne_10m_admin_0_countries.geojson",
    url: "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_admin_0_countries.geojson"
  },
  states: {
    file: "ne_10m_admin_1_states_provinces_lines.geojson",
    url: "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_admin_1_states_provinces_lines.geojson"
  },
  places: {
    file: "ne_10m_populated_places_simple.geojson",
    url: "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_populated_places_simple.geojson"
  }
};
const mapDir = () => path.join(getLibraryPath(), "map");
async function allDownloaded() {
  for (const { file } of Object.values(LAYERS)) {
    try {
      await fs$1.access(path.join(mapDir(), file));
    } catch {
      return false;
    }
  }
  return true;
}
async function contentLength(url2) {
  const res = await fetch(url2, { method: "HEAD" });
  return Number(res.headers.get("content-length") ?? 0);
}
async function downloadTo(url2, dest, onChunk) {
  const res = await fetch(url2);
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} downloading ${url2}`);
  const chunks = [];
  const reader = res.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    onChunk(value.byteLength);
  }
  const tmp = `${dest}.download`;
  await fs$1.writeFile(tmp, Buffer.concat(chunks));
  await fs$1.rename(tmp, dest);
}
let downloading = false;
function registerMapHandlers() {
  electron.ipcMain.handle("map:hiresStatus", async () => ({
    downloaded: await allDownloaded(),
    downloading
  }));
  electron.ipcMain.handle("map:getLayer", async (_, layer) => {
    const def = LAYERS[layer];
    if (!def) return null;
    try {
      return await fs$1.readFile(path.join(mapDir(), def.file), "utf-8");
    } catch {
      return null;
    }
  });
  electron.ipcMain.handle("geocode:search", async (_, query) => {
    const q = query.trim();
    if (!q) return [];
    const url2 = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=0&limit=6&q=${encodeURIComponent(q)}`;
    try {
      const res = await fetch(url2, {
        headers: { "User-Agent": "Timeline-Photo-App/1.0 (personal photo library)" }
      });
      if (!res.ok) return [];
      const rows = await res.json();
      return rows.map((r) => ({
        label: r.display_name,
        latitude: Number(r.lat),
        longitude: Number(r.lon),
        source: "online"
      })).filter((r) => Number.isFinite(r.latitude) && Number.isFinite(r.longitude));
    } catch {
      return [];
    }
  });
  electron.ipcMain.handle("map:downloadHires", async (event) => {
    if (downloading) return;
    downloading = true;
    const sender = event.sender;
    try {
      await fs$1.mkdir(mapDir(), { recursive: true });
      const defs = Object.values(LAYERS);
      const sizes = await Promise.all(defs.map((d) => contentLength(d.url)));
      const total = sizes.reduce((a, b) => a + b, 0);
      let received = 0;
      let lastSent = 0;
      for (const def of defs) {
        await downloadTo(def.url, path.join(mapDir(), def.file), (bytes) => {
          received += bytes;
          if (received - lastSent >= 256 * 1024 || received === total) {
            lastSent = received;
            if (!sender.isDestroyed()) {
              sender.send("map:downloadProgress", { received, total, file: def.file });
            }
          }
        });
      }
    } finally {
      downloading = false;
    }
  });
}
function listPeople() {
  return getDb().prepare(`
    SELECT p.*,
           COUNT(ep.entry_id)        AS count,
           av.thumbnail_small        AS avatar_thumb
    FROM people p
    LEFT JOIN entry_people ep ON ep.person_id = p.id
    LEFT JOIN entries av       ON av.id = p.avatar_entry_id
    GROUP BY p.id
    ORDER BY p.name COLLATE NOCASE
  `).all();
}
function getPerson(id) {
  return getDb().prepare("SELECT * FROM people WHERE id = ?").get(id);
}
function createPerson(data) {
  const db2 = getDb();
  const result = db2.prepare(`
    INSERT INTO people
      (kind, name, color, relationship, birthday, notes, email, phone, address, species, breed, avatar_entry_id, created_at)
    VALUES
      (@kind, @name, @color, @relationship, @birthday, @notes, @email, @phone, @address, @species, @breed, @avatar_entry_id, @created_at)
  `).run({
    kind: data.kind,
    name: data.name.trim(),
    color: data.color,
    relationship: data.relationship ?? null,
    birthday: data.birthday ?? null,
    notes: data.notes ?? null,
    email: data.email ?? null,
    phone: data.phone ?? null,
    address: data.address ?? null,
    species: data.species ?? null,
    breed: data.breed ?? null,
    avatar_entry_id: data.avatar_entry_id ?? null,
    created_at: Date.now()
  });
  return getPerson(result.lastInsertRowid);
}
function updatePerson(id, patch) {
  const db2 = getDb();
  const keys = Object.keys(patch);
  if (keys.length > 0) {
    const fields = keys.map((k) => `${k} = @${k}`).join(", ");
    db2.prepare(`UPDATE people SET ${fields} WHERE id = @id`).run({ ...patch, id });
  }
  return getPerson(id);
}
function deletePerson(id) {
  getDb().prepare("DELETE FROM people WHERE id = ?").run(id);
}
function getEntryPeople(entryId) {
  return getDb().prepare(`
    SELECT p.* FROM people p
    JOIN entry_people ep ON ep.person_id = p.id
    WHERE ep.entry_id = ?
    ORDER BY p.name COLLATE NOCASE
  `).all(entryId);
}
function setEntryPeople(entryId, personIds) {
  const db2 = getDb();
  db2.transaction(() => {
    db2.prepare("DELETE FROM entry_people WHERE entry_id = ?").run(entryId);
    const ins = db2.prepare("INSERT OR IGNORE INTO entry_people (entry_id, person_id) VALUES (?, ?)");
    for (const pid of personIds) ins.run(entryId, pid);
  })();
  return getEntryPeople(entryId);
}
function bulkAddPeopleToEntries(entryIds, personIds) {
  if (entryIds.length === 0 || personIds.length === 0) return;
  const db2 = getDb();
  const ins = db2.prepare("INSERT OR IGNORE INTO entry_people (entry_id, person_id) VALUES (?, ?)");
  db2.transaction(() => {
    for (const eid of entryIds) {
      for (const pid of personIds) ins.run(eid, pid);
    }
  })();
}
function getPersonEntries(personId) {
  return getDb().prepare(`
    SELECT e.* FROM entries e
    JOIN entry_people ep ON ep.entry_id = e.id
    WHERE ep.person_id = ?
    ORDER BY e.timestamp DESC
  `).all(personId);
}
function registerPeopleHandlers() {
  electron.ipcMain.handle("people:list", () => listPeople());
  electron.ipcMain.handle("people:get", (_, id) => getPerson(id));
  electron.ipcMain.handle("people:create", (_, data) => createPerson(data));
  electron.ipcMain.handle("people:update", (_, id, patch) => updatePerson(id, patch));
  electron.ipcMain.handle("people:delete", (_, id) => deletePerson(id));
  electron.ipcMain.handle("people:forEntry", (_, entryId) => getEntryPeople(entryId));
  electron.ipcMain.handle("people:setForEntry", (_, entryId, personIds) => setEntryPeople(entryId, personIds));
  electron.ipcMain.handle("people:addToEntries", (_, entryIds, personIds) => bulkAddPeopleToEntries(entryIds, personIds));
  electron.ipcMain.handle("people:entries", (_, personId) => getPersonEntries(personId));
}
function listCategories(kind) {
  return getDb().prepare(`
    SELECT c.*, COUNT(si.entry_id) AS count
    FROM shelf_categories c
    LEFT JOIN shelf_items si ON si.category_id = c.id
    WHERE c.kind = ?
    GROUP BY c.id
    ORDER BY c.name COLLATE NOCASE
  `).all(kind);
}
function getCategory(id) {
  return getDb().prepare("SELECT * FROM shelf_categories WHERE id = ?").get(id);
}
function createCategory(kind, name, folderName) {
  const result = getDb().prepare(`
    INSERT INTO shelf_categories (kind, name, folder_name, created_at)
    VALUES (?, ?, ?, ?)
  `).run(kind, name.trim(), folderName, Date.now());
  return getCategory(result.lastInsertRowid);
}
function renameCategory(id, name, folderName) {
  getDb().prepare("UPDATE shelf_categories SET name = ?, folder_name = ? WHERE id = ?").run(name.trim(), folderName, id);
  return getCategory(id);
}
function deleteCategory(id) {
  getDb().prepare("DELETE FROM shelf_categories WHERE id = ?").run(id);
}
function findOrCreateCategoryByFolder(kind, folderName) {
  const existing = getDb().prepare("SELECT * FROM shelf_categories WHERE kind = ? AND folder_name = ?").get(kind, folderName);
  if (existing) return existing;
  return createCategory(kind, folderName, folderName);
}
function upsertShelfItems(entryIds, kind, categoryId) {
  if (entryIds.length === 0) return;
  const db2 = getDb();
  const ins = db2.prepare(`
    INSERT INTO shelf_items (entry_id, kind, category_id, added_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(entry_id) DO UPDATE SET kind = excluded.kind, category_id = excluded.category_id
  `);
  const now = Date.now();
  db2.transaction(() => {
    for (const id of entryIds) ins.run(id, kind, categoryId, now);
  })();
}
function markIfUnmarked(entryIds, kind, categoryId) {
  if (entryIds.length === 0) return 0;
  const db2 = getDb();
  const ins = db2.prepare(`
    INSERT OR IGNORE INTO shelf_items (entry_id, kind, category_id, added_at)
    VALUES (?, ?, ?, ?)
  `);
  const now = Date.now();
  let inserted = 0;
  db2.transaction(() => {
    for (const id of entryIds) inserted += ins.run(id, kind, categoryId, now).changes;
  })();
  return inserted;
}
function unmarkEntries(entryIds) {
  if (entryIds.length === 0) return;
  const db2 = getDb();
  const del = db2.prepare("DELETE FROM shelf_items WHERE entry_id = ?");
  db2.transaction(() => {
    for (const id of entryIds) del.run(id);
  })();
}
function listShelfEntries(kind, filter) {
  const where = filter === "all" ? "" : filter === "uncategorized" ? "AND si.category_id IS NULL" : "AND si.category_id = @categoryId";
  return getDb().prepare(`
    SELECT e.*, si.category_id AS category_id
    FROM entries e
    JOIN shelf_items si ON si.entry_id = e.id
    WHERE si.kind = @kind ${where}
    ORDER BY e.title COLLATE NOCASE, e.timestamp
  `).all({ kind, categoryId: typeof filter === "number" ? filter : null });
}
function getShelfInfoForEntries(entryIds) {
  if (entryIds.length === 0) return [];
  const placeholders = entryIds.map(() => "?").join(",");
  return getDb().prepare(`
    SELECT entry_id, kind, category_id FROM shelf_items WHERE entry_id IN (${placeholders})
  `).all(...entryIds);
}
function listItemIdsInCategory(categoryId) {
  return getDb().prepare("SELECT entry_id FROM shelf_items WHERE category_id = ?").all(categoryId).map((r) => r.entry_id);
}
function listCopyEntryPathsUnder(prefixDir) {
  return getDb().prepare(`
    SELECT id, file_path FROM entries
    WHERE import_mode = 'copy' AND file_path LIKE ?
  `).all(prefixDir + "%");
}
function rewriteCopyFilePathPrefix(oldPrefix, newPrefix) {
  return getDb().prepare(`
    UPDATE entries
    SET file_path = ? || substr(file_path, ?)
    WHERE import_mode = 'copy' AND file_path LIKE ? ESCAPE '\\'
  `).run(
    newPrefix,
    oldPrefix.length + 1,
    oldPrefix.replace(/[\\%_]/g, (c) => "\\" + c) + "%"
  ).changes;
}
function shelfFolderName(kind) {
  return kind === "book" ? "books" : "recipes";
}
function shelfRootDir(kind) {
  return path.join(getFilesPath(), shelfFolderName(kind));
}
function sanitizeCategoryFolderName(name) {
  let s = name.normalize("NFC").trim().toLowerCase();
  s = s.replace(/[^a-z0-9._-]+/g, "_");
  s = s.replace(/^[._-]+|[._-]+$/g, "");
  s = s.slice(0, 64);
  if (s === "" || s === "." || s === "..") {
    throw new Error("Category name must contain a letter or digit");
  }
  return s;
}
async function renameWithUniqueName(sourceAbs, destDir, fileName) {
  const ext = path.extname(fileName);
  const stem = path.basename(fileName, ext);
  for (let n = 1; ; n++) {
    const destName = n === 1 ? fileName : `${stem} (${n})${ext}`;
    const destPath = path.join(destDir, destName);
    try {
      await fs.promises.access(destPath);
      continue;
    } catch {
    }
    noteSelfWrite(destPath);
    try {
      await fs.promises.rename(sourceAbs, destPath);
    } catch (err) {
      if (err.code !== "EXDEV") throw err;
      await fs.promises.copyFile(sourceAbs, destPath, fs.constants.COPYFILE_EXCL);
      const [src, dst] = await Promise.all([fs.promises.stat(sourceAbs), fs.promises.stat(destPath)]);
      if (src.size !== dst.size) {
        await fs.promises.unlink(destPath);
        throw new Error("copy verification failed (size mismatch)");
      }
      await fs.promises.unlink(sourceAbs);
    }
    return destName;
  }
}
async function moveEntriesIntoShelf(entryIds, kind, category) {
  const destDir = category ? path.join(shelfRootDir(kind), category.folder_name) : shelfRootDir(kind);
  const result = { moved: 0, skippedReference: 0, failures: [] };
  for (const id of entryIds) {
    const entry = getEntry(id);
    if (!entry || !entry.file_path) continue;
    if (entry.import_mode !== "copy") {
      result.skippedReference++;
      continue;
    }
    if (entry.is_missing) continue;
    const currentAbs = path.join(getLibraryPath(), entry.file_path);
    if (path.dirname(currentAbs) === destDir) continue;
    try {
      await fs.promises.mkdir(destDir, { recursive: true });
      const destName = await renameWithUniqueName(currentAbs, destDir, path.basename(currentAbs));
      const newRel = path.join("files", shelfFolderName(kind), category ? category.folder_name : "", destName).split(path.sep).join("/");
      updateEntry(id, { file_path: newRel });
      result.moved++;
    } catch (err) {
      result.failures.push({ entryId: id, error: err.message });
    }
  }
  return result;
}
async function realCasedChild(parentDir, name) {
  let names;
  try {
    names = await fs.promises.readdir(parentDir);
  } catch {
    return null;
  }
  const lower = name.toLowerCase();
  return names.find((n) => n.toLowerCase() === lower) ?? null;
}
async function rmdirIfEmpty(dir) {
  try {
    await fs.promises.rmdir(dir);
  } catch {
  }
}
async function renameCategoryFolder(kind, oldFolderName, newFolderName) {
  if (oldFolderName === newFolderName) return { needsPerFileMove: false };
  const root = shelfRootDir(kind);
  const oldDir = path.join(root, oldFolderName);
  const newDir = path.join(root, newFolderName);
  const oldExists = await realCasedChild(root, oldFolderName) !== null;
  if (!oldExists) return { needsPerFileMove: false };
  const newExists = await realCasedChild(root, newFolderName) !== null;
  if (newExists) return { needsPerFileMove: true };
  await fs.promises.rename(oldDir, newDir);
  const prefix = (f) => `files/${shelfFolderName(kind)}/${f}/`;
  rewriteCopyFilePathPrefix(prefix(oldFolderName), prefix(newFolderName));
  return { needsPerFileMove: false };
}
function friendlyConstraintError(err, name) {
  const msg = err.message ?? String(err);
  if (msg.includes("UNIQUE constraint failed")) {
    return new Error(`A category like "${name}" already exists on this shelf`);
  }
  return err;
}
function registerShelfHandlers() {
  electron.ipcMain.handle("shelf:listCategories", (_, kind) => listCategories(kind));
  electron.ipcMain.handle("shelf:createCategory", async (_, kind, name) => {
    const folderName = sanitizeCategoryFolderName(name);
    let category;
    try {
      category = createCategory(kind, name, folderName);
    } catch (err) {
      throw friendlyConstraintError(err, name);
    }
    await fs.promises.mkdir(path.join(shelfRootDir(kind), folderName), { recursive: true });
    return category;
  });
  electron.ipcMain.handle("shelf:renameCategory", async (_, id, name) => {
    const category = getCategory(id);
    if (!category) throw new Error("Unknown category");
    const newFolderName = sanitizeCategoryFolderName(name);
    if (newFolderName === category.folder_name) {
      try {
        return renameCategory(id, name, category.folder_name);
      } catch (err) {
        throw friendlyConstraintError(err, name);
      }
    }
    stopWatcher();
    try {
      const { needsPerFileMove } = await renameCategoryFolder(category.kind, category.folder_name, newFolderName);
      let renamed;
      try {
        renamed = renameCategory(id, name, newFolderName);
      } catch (err) {
        await renameCategoryFolder(category.kind, newFolderName, category.folder_name).catch(() => {
        });
        throw friendlyConstraintError(err, name);
      }
      if (needsPerFileMove) {
        await moveEntriesIntoShelf(listItemIdsInCategory(id), category.kind, renamed);
        await rmdirIfEmpty(path.join(shelfRootDir(category.kind), category.folder_name));
      }
      return renamed;
    } finally {
      startWatcher();
    }
  });
  electron.ipcMain.handle("shelf:deleteCategory", async (_, id) => {
    const category = getCategory(id);
    if (!category) throw new Error("Unknown category");
    const itemIds = listItemIdsInCategory(id);
    stopWatcher();
    try {
      const move = await moveEntriesIntoShelf(itemIds, category.kind, null);
      deleteCategory(id);
      await rmdirIfEmpty(path.join(shelfRootDir(category.kind), category.folder_name));
      return { marked: itemIds.length, ...move };
    } finally {
      startWatcher();
    }
  });
  electron.ipcMain.handle("shelf:listEntries", (_, kind, filter) => listShelfEntries(kind, filter));
  electron.ipcMain.handle("shelf:forEntries", (_, entryIds) => getShelfInfoForEntries(entryIds));
  electron.ipcMain.handle("shelf:markEntries", async (_, entryIds, kind, categoryId) => {
    const category = categoryId != null ? getCategory(categoryId) : null;
    if (categoryId != null && (!category || category.kind !== kind)) throw new Error("Unknown category");
    upsertShelfItems(entryIds, kind, category?.id ?? null);
    stopWatcher();
    try {
      const move = await moveEntriesIntoShelf(entryIds, kind, category);
      return { marked: entryIds.length, ...move };
    } finally {
      startWatcher();
    }
  });
  electron.ipcMain.handle("shelf:unmarkEntries", (_, entryIds) => {
    unmarkEntries(entryIds);
  });
  electron.ipcMain.handle("shelf:importBooksFolder", async (event) => {
    const sender = event.sender;
    const send2 = (channel, data) => {
      if (!sender.isDestroyed()) sender.send(channel, data);
    };
    const booksRoot = shelfRootDir("book");
    const result = { indexed: 0, alreadyIndexed: 0, marked: 0, categoriesCreated: 0, failures: [] };
    let rootEntries;
    try {
      rootEntries = await fs.promises.readdir(booksRoot, { withFileTypes: true });
    } catch {
      return result;
    }
    const existingFolders = new Set(listCategories("book").map((c) => c.folder_name));
    const categoryByFolder = /* @__PURE__ */ new Map();
    const filePaths = [];
    const walk = async (dir) => {
      for (const d of await fs.promises.readdir(dir, { withFileTypes: true })) {
        if (d.name.startsWith(".")) continue;
        const full = path.join(dir, d.name);
        if (d.isDirectory()) await walk(full);
        else if (d.isFile()) filePaths.push(full);
      }
    };
    for (const d of rootEntries) {
      if (d.name.startsWith(".")) continue;
      const full = path.join(booksRoot, d.name);
      if (d.isDirectory()) {
        const category = findOrCreateCategoryByFolder("book", d.name);
        categoryByFolder.set(d.name, category.id);
        if (!existingFolders.has(d.name)) result.categoriesCreated++;
        await walk(full);
      } else if (d.isFile()) {
        filePaths.push(full);
      }
    }
    stopWatcher();
    try {
      const { insertedIds, failures, total, duplicates } = await ingestFiles(filePaths, "copy", null, (progress) => {
        send2("ingest:progress", progress);
      });
      result.indexed = insertedIds.length;
      result.alreadyIndexed = total - insertedIds.length - failures.length;
      result.failures = failures;
      if (total > 0) {
        const logPath = failures.length > 0 ? await writeImportErrorLog(failures) : null;
        const done = { total, imported: insertedIds.length, duplicates, failures, logPath };
        send2("ingest:done", done);
      }
    } finally {
      startWatcher();
    }
    const prefix = "files/books/";
    const byCategory = /* @__PURE__ */ new Map();
    for (const row of listCopyEntryPathsUnder(prefix)) {
      if (!row.file_path.startsWith(prefix)) continue;
      const parts = row.file_path.split("/");
      const categoryId = parts.length >= 4 ? categoryByFolder.get(parts[2]) ?? null : null;
      const bucket = byCategory.get(categoryId) ?? [];
      bucket.push(row.id);
      byCategory.set(categoryId, bucket);
    }
    for (const [categoryId, ids] of byCategory) {
      result.marked += markIfUnmarked(ids, "book", categoryId);
    }
    return result;
  });
}
function registerTagHandlers() {
  electron.ipcMain.handle("tags:list", () => listTags());
  electron.ipcMain.handle("tags:create", (_, name) => createTag(name));
  electron.ipcMain.handle("tags:delete", (_, id) => deleteTag(id));
  electron.ipcMain.handle("tags:forEntry", (_, entryId) => getEntryTags(entryId));
  electron.ipcMain.handle("tags:setForEntry", (_, entryId, names) => setEntryTags(entryId, names));
  electron.ipcMain.handle("tags:addToEntries", (_, entryIds, names) => bulkSetEntryTags(entryIds, names));
  electron.ipcMain.handle("tags:forGroup", (_, groupId) => getGroupTags(groupId));
  electron.ipcMain.handle("tags:setForGroup", (_, groupId, names) => setGroupTags(groupId, names));
}
const TOTAL_FILES = 1e3;
const DENSE_DAYS = 3;
const DENSE_MIN = 25;
const DENSE_MAX = 45;
const SPARSE_YEARS = 5;
const TEST_DIR = "test-data";
const MS_DAY = 864e5;
const GENERAL_TAGS = ["friends", "holidays", "pets", "birthday"];
const HOME_TAGS = ["work", "school", "family"];
const TRAVEL_TAGS = ["travel", "vacation", "nature", "beach", "hiking"];
const TEST_TAGS = [...GENERAL_TAGS, ...HOME_TAGS, ...TRAVEL_TAGS];
const TEST_EXTS = [
  ".jpg",
  ".jpg",
  ".jpg",
  ".jpeg",
  ".png",
  ".png",
  ".gif",
  ".webp",
  ".heic",
  ".mp4",
  ".mp4",
  ".mov",
  ".mkv",
  ".mp3",
  ".wav",
  ".m4a",
  ".pdf",
  ".pdf",
  ".txt",
  ".docx"
];
const WORLD_LOCATIONS = [
  { name: "New York", lat: 40.7128, lng: -74.006 },
  { name: "Paris", lat: 48.8566, lng: 2.3522 },
  { name: "Tokyo", lat: 35.6762, lng: 139.6503 },
  { name: "Sydney", lat: -33.8688, lng: 151.2093 },
  { name: "Cape Town", lat: -33.9249, lng: 18.4241 },
  { name: "Rio de Janeiro", lat: -22.9068, lng: -43.1729 },
  { name: "London", lat: 51.5074, lng: -0.1278 },
  { name: "San Francisco", lat: 37.7749, lng: -122.4194 },
  { name: "Reykjavik", lat: 64.1466, lng: -21.9426 },
  { name: "Banff", lat: 51.1784, lng: -115.5708 }
];
const LOCATION_RATE = 0.35;
const OUTLIER_RATE = 0.08;
const JITTER_DEG = 0.12;
const GROUP_THEMES = [
  { name: "Paris Trip", color: "#3b82f6", location: WORLD_LOCATIONS[1], tagBias: ["travel", "vacation"] },
  { name: "Tokyo Trip", color: "#ef4444", location: WORLD_LOCATIONS[2], tagBias: ["travel", "vacation"] },
  { name: "Rio Carnival", color: "#f59e0b", location: WORLD_LOCATIONS[5], tagBias: ["travel", "friends"] },
  { name: "Banff Camping", color: "#22c55e", location: WORLD_LOCATIONS[9], tagBias: ["nature", "hiking"] },
  { name: "Cape Town Safari", color: "#84cc16", location: WORLD_LOCATIONS[4], tagBias: ["travel", "nature"] },
  { name: "Ben's Birthday", color: "#ec4899", tagBias: ["birthday", "family"] },
  { name: "Family Reunion", color: "#8b5cf6", tagBias: ["family", "friends"] },
  { name: "Graduation Day", color: "#06b6d4", tagBias: ["family", "friends"] },
  { name: "Wedding Weekend", color: "#f97316", tagBias: ["friends", "family"] },
  { name: "Company Retreat", color: "#6b7280", tagBias: ["work", "friends"] }
];
const GROUP_DAY_MIN = 4;
const GROUP_DAY_MAX = 9;
const GROUP_ASSIGN_MIN = 0.55;
const GROUP_ASSIGN_MAX = 1;
const randInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const randFloat = (min, max) => min + Math.random() * (max - min);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
function randomTimeInDay(dayStartMs) {
  return dayStartMs + randInt(8, 21) * 36e5 + randInt(0, 3599999);
}
function jitteredLocation(center) {
  return {
    latitude: center.lat + randFloat(-JITTER_DEG, JITTER_DEG),
    longitude: center.lng + randFloat(-JITTER_DEG, JITTER_DEG)
  };
}
function randomWorldLocation() {
  return { latitude: randFloat(-60, 70), longitude: randFloat(-180, 180) };
}
function decideLocation(type, theme) {
  if (type !== "photo" && type !== "video") return { latitude: null, longitude: null };
  if (theme?.location && Math.random() < 0.9) return jitteredLocation(theme.location);
  if (Math.random() < LOCATION_RATE) {
    const loc = Math.random() < OUTLIER_RATE ? randomWorldLocation() : jitteredLocation(pick(WORLD_LOCATIONS));
    return loc;
  }
  return { latitude: null, longitude: null };
}
function tagPoolFor(theme, hasLocation) {
  const bias = theme?.tagBias ?? (hasLocation ? TRAVEL_TAGS : HOME_TAGS);
  return [...TEST_TAGS, ...bias, ...bias];
}
function pickTags(pool, count) {
  const shuffled = [...pool].sort(() => Math.random() - 0.5);
  const out = [];
  for (const t of shuffled) {
    if (!out.includes(t)) out.push(t);
    if (out.length === count) break;
  }
  return out;
}
function buildTimestamps() {
  const now = /* @__PURE__ */ new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const slots = [];
  const usedDays = /* @__PURE__ */ new Set();
  for (let d = 0; d < DENSE_DAYS; d++) {
    let dayStart;
    do {
      dayStart = today - randInt(30, 2 * 365) * MS_DAY;
    } while (usedDays.has(dayStart));
    usedDays.add(dayStart);
    const count = randInt(DENSE_MIN, DENSE_MAX);
    for (let i = 0; i < count && slots.length < TOTAL_FILES; i++) {
      slots.push({ ts: randomTimeInDay(dayStart), theme: null });
    }
  }
  const themeDayStart = /* @__PURE__ */ new Map();
  for (const theme of GROUP_THEMES) {
    let dayStart;
    do {
      dayStart = today - randInt(14, 4 * 365) * MS_DAY;
    } while (usedDays.has(dayStart));
    usedDays.add(dayStart);
    themeDayStart.set(theme, dayStart);
    const count = randInt(GROUP_DAY_MIN, GROUP_DAY_MAX);
    for (let i = 0; i < count && slots.length < TOTAL_FILES; i++) {
      slots.push({ ts: randomTimeInDay(dayStart), theme });
    }
  }
  while (slots.length < TOTAL_FILES) {
    const dayStart = today - randInt(0, SPARSE_YEARS * 365) * MS_DAY;
    slots.push({ ts: randomTimeInDay(dayStart), theme: null });
  }
  return { slots, themeDayStart };
}
async function generateTestData() {
  ensureLibraryDirs();
  const destDir = path.join(getFilesPath(), TEST_DIR);
  await fs$1.mkdir(destDir, { recursive: true });
  const { slots, themeDayStart } = buildTimestamps();
  const runId = crypto.randomBytes(4).toString("hex");
  const pending = [];
  const WRITE_BATCH = 50;
  for (let start = 0; start < slots.length; start += WRITE_BATCH) {
    const batch = slots.slice(start, start + WRITE_BATCH);
    await Promise.all(batch.map(async (slot, j) => {
      const n = start + j;
      const ext = pick(TEST_EXTS);
      const type = detectType(ext);
      const fileName = `test_${runId}_${String(n + 1).padStart(4, "0")}${ext}`;
      const content = `timeline test file ${runId} ${n + 1}
`;
      noteSelfWrite(path.join(destDir, fileName));
      await fs$1.writeFile(path.join(destDir, fileName), content);
      const { latitude, longitude } = decideLocation(type, slot.theme);
      pending.push({
        fileName,
        relPath: ["files", TEST_DIR, fileName].join("/"),
        timestamp: slot.ts,
        contentHash: crypto.createHash("sha256").update(content).digest("hex"),
        type,
        theme: slot.theme,
        latitude,
        longitude
      });
    }));
  }
  const db2 = getDb();
  const insertEntry2 = db2.prepare(`
    INSERT INTO entries
      (type, timestamp, title, file_path, thumbnail_small, thumbnail_medium,
       thumbnail_large, duration_seconds, rich_text_json, group_id, needs_date_review,
       is_missing, content_hash, import_mode, latitude, longitude, gps_scanned, created_at)
    VALUES
      (@type, @timestamp, @title, @file_path, NULL, NULL, NULL, NULL, NULL, NULL, 0, 0,
       @content_hash, 'copy', @latitude, @longitude, @gps_scanned, @created_at)
  `);
  const insertTag = db2.prepare("INSERT OR IGNORE INTO tags (name) VALUES (?)");
  const getTagId = db2.prepare("SELECT id FROM tags WHERE name = ?");
  const insertEntryTag = db2.prepare("INSERT OR IGNORE INTO entry_tags (entry_id, tag_id) VALUES (?, ?)");
  const insertGroup = db2.prepare(`
    INSERT INTO groups (name, parent_id, color, description, date_from, date_to, created_at)
    VALUES (@name, NULL, @color, NULL, @date_from, @date_to, @created_at)
  `);
  const assignGroup = db2.prepare("UPDATE entries SET group_id = ? WHERE id = ?");
  const groupsMade = db2.transaction(() => {
    const tagIdByName = /* @__PURE__ */ new Map();
    for (const name of TEST_TAGS) {
      insertTag.run(name);
      tagIdByName.set(name, getTagId.get(name).id);
    }
    const createdAt = Date.now();
    const groupEntries = /* @__PURE__ */ new Map();
    for (const p of pending) {
      const result = insertEntry2.run({
        type: p.type,
        timestamp: p.timestamp,
        title: p.fileName,
        file_path: p.relPath,
        content_hash: p.contentHash,
        latitude: p.latitude,
        longitude: p.longitude,
        gps_scanned: p.type === "photo" || p.type === "video" ? 1 : 0,
        created_at: createdAt
      });
      const entryId = result.lastInsertRowid;
      if (p.theme) {
        const arr = groupEntries.get(p.theme) ?? [];
        arr.push(entryId);
        groupEntries.set(p.theme, arr);
      }
      if (Math.random() < 0.6) {
        const pool = tagPoolFor(p.theme, p.latitude !== null);
        const count = randInt(1, 3);
        for (const name of pickTags(pool, count)) {
          insertEntryTag.run(entryId, tagIdByName.get(name));
        }
      }
    }
    let made = 0;
    for (const [theme, entryIds] of groupEntries) {
      if (entryIds.length < GROUP_DAY_MIN) continue;
      const dayStart = themeDayStart.get(theme);
      const result = insertGroup.run({
        name: theme.name,
        color: theme.color,
        date_from: dayStart,
        date_to: dayStart + MS_DAY,
        created_at: createdAt
      });
      const groupId = result.lastInsertRowid;
      made++;
      const shuffled = [...entryIds].sort(() => Math.random() - 0.5);
      const takeCount = Math.max(2, Math.round(entryIds.length * randFloat(GROUP_ASSIGN_MIN, GROUP_ASSIGN_MAX)));
      for (const id of shuffled.slice(0, takeCount)) assignGroup.run(groupId, id);
    }
    return made;
  })();
  return {
    entries: pending.length,
    tags: TEST_TAGS.length,
    denseDays: DENSE_DAYS,
    located: pending.filter((p) => p.latitude !== null).length,
    groups: groupsMade
  };
}
async function pathExists(p) {
  try {
    await fs$1.access(p);
    return true;
  } catch {
    return false;
  }
}
function registerSettingsHandlers() {
  electron.ipcMain.handle("settings:get", () => getSettings());
  electron.ipcMain.handle("settings:set", (_, patch) => {
    saveSettings({ ...getSettings(), ...patch });
    if ("uiScale" in patch) applyUiScale();
    if ("watchedFolders" in patch) restartWatcher();
  });
  electron.ipcMain.handle("settings:pickFolder", async () => {
    const win = electron.BrowserWindow.getFocusedWindow() ?? electron.BrowserWindow.getAllWindows()[0];
    const result = await electron.dialog.showOpenDialog(win, {
      title: "Select folder",
      properties: ["openDirectory", "createDirectory"]
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  electron.ipcMain.handle("settings:getLibraryFileCount", async () => {
    try {
      const files = await fs$1.readdir(getFilesPath());
      return files.length;
    } catch {
      return 0;
    }
  });
  electron.ipcMain.handle("settings:checkPaths", async () => {
    const s = getSettings();
    const libraryExists = await pathExists(s.libraryPath);
    const watchedFolders = await Promise.all(
      s.watchedFolders.map(async (f) => ({ path: f.path, exists: await pathExists(f.path) }))
    );
    return { libraryExists, watchedFolders };
  });
  electron.ipcMain.handle("settings:resolveWatchedFolder", async (_, oldPath, newPath) => {
    const entries = getEntriesWithFilePathPrefix(oldPath);
    const foundIds = [];
    const missingIds = [];
    for (const entry of entries) {
      const relPart = entry.file_path.slice(oldPath.length);
      const newFilePath = path.join(newPath, relPart);
      const exists = await pathExists(newFilePath);
      updateEntry(entry.id, { file_path: newFilePath });
      if (exists) foundIds.push(entry.id);
      else missingIds.push(entry.id);
    }
    if (foundIds.length > 0) markEntriesFound(foundIds);
    if (missingIds.length > 0) markEntriesMissing(missingIds);
    const s = getSettings();
    saveSettings({
      ...s,
      watchedFolders: s.watchedFolders.map((f) => f.path === oldPath ? { ...f, path: newPath } : f)
    });
    restartWatcher();
    return { found: foundIds.length, total: entries.length };
  });
  electron.ipcMain.handle("settings:relocateLibrary", async (_, newPath) => {
    const entries = getAllEntriesWithFilePaths().filter((e) => e.import_mode === "copy");
    const foundIds = [];
    const missingIds = [];
    for (const entry of entries) {
      const absPath = path.join(newPath, entry.file_path);
      const exists = await pathExists(absPath);
      if (exists) foundIds.push(entry.id);
      else missingIds.push(entry.id);
    }
    if (foundIds.length > 0) markEntriesFound(foundIds);
    if (missingIds.length > 0) markEntriesMissing(missingIds);
    setActiveProfilePath(newPath);
    invalidateSettingsCache();
    ensureLibraryDirs();
    restartWatcher();
    return { found: foundIds.length, total: entries.length };
  });
  electron.ipcMain.handle("settings:generateTestData", () => generateTestData());
  electron.ipcMain.handle("settings:resetLibrary", async () => {
    closeDb();
    const libPath = getLibraryPath();
    await fs$1.rm(path.join(libPath, "timeline.db"), { force: true });
    await fs$1.rm(path.join(libPath, "timeline.db-wal"), { force: true });
    await fs$1.rm(path.join(libPath, "timeline.db-shm"), { force: true });
    await fs$1.rm(getFilesPath(), { recursive: true, force: true });
    await fs$1.rm(path.join(libPath, "thumbnails"), { recursive: true, force: true });
    ensureLibraryDirs();
    restartWatcher();
    return { success: true };
  });
  electron.ipcMain.handle("settings:migrateLibrary", async (_, newPath) => {
    const current = getSettings();
    const oldPath = current.libraryPath;
    if (oldPath === newPath) return { success: true };
    closeDb();
    try {
      await fs$1.rename(oldPath, newPath);
    } catch (e) {
      if (e.code === "EXDEV") {
        await fs$1.cp(oldPath, newPath, { recursive: true });
        await fs$1.rm(oldPath, { recursive: true, force: true });
      } else {
        throw e;
      }
    }
    setActiveProfilePath(newPath);
    invalidateSettingsCache();
    ensureLibraryDirs();
    return { success: true };
  });
}
function activate() {
  closeDb();
  invalidateSettingsCache();
  ensureLibraryDirs();
  restartWatcher();
}
function registerProfileHandlers() {
  electron.ipcMain.handle("profiles:list", () => listProfiles());
  electron.ipcMain.handle("profiles:createNew", (_, name) => {
    return createProfileNew(name);
  });
  electron.ipcMain.handle("profiles:addExisting", async (_, name) => {
    const win = electron.BrowserWindow.getFocusedWindow() ?? electron.BrowserWindow.getAllWindows()[0];
    const result = await electron.dialog.showOpenDialog(win, {
      title: "Select a Timeline folder",
      properties: ["openDirectory", "createDirectory"]
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return addExistingProfile(name, result.filePaths[0]);
  });
  electron.ipcMain.handle("profiles:switch", (_, id) => {
    if (isCurrentlySyncing()) {
      throw new Error("A library sync is in progress — wait for it to finish before switching.");
    }
    const profile = switchProfile(id);
    activate();
    return profile;
  });
  electron.ipcMain.handle("profiles:rename", (_, id, name) => {
    renameProfile(id, name);
    return listProfiles();
  });
  electron.ipcMain.handle("profiles:remove", (_, id) => {
    removeProfile(id);
    return listProfiles();
  });
}
const MEDIA_MIME = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".wav": "audio/wav",
  ".flac": "audio/flac"
};
function resolveEntryFilePath(entryId) {
  const entry = getEntry(entryId);
  if (!entry) return null;
  return resolveEntryAbsolutePath(entry);
}
let serverPort = 0;
const serverToken = crypto.randomBytes(16).toString("hex");
function getMediaUrl(entryId) {
  if (!serverPort || !resolveEntryFilePath(entryId)) return null;
  return `http://127.0.0.1:${serverPort}/media/${entryId}?token=${serverToken}`;
}
function handleRequest$1(req2, res) {
  const url2 = new URL(req2.url ?? "/", "http://127.0.0.1");
  const match = url2.pathname.match(/^\/media\/(\d+)$/);
  if (req2.method !== "GET" || !match || url2.searchParams.get("token") !== serverToken) {
    res.writeHead(403).end();
    return;
  }
  const abs = resolveEntryFilePath(Number(match[1]));
  let size;
  try {
    size = fs.statSync(abs).size;
  } catch {
    res.writeHead(404).end();
    return;
  }
  const mime = MEDIA_MIME[path.extname(abs).toLowerCase()] ?? "application/octet-stream";
  const range = req2.headers.range?.match(/bytes=(\d+)-(\d*)/);
  let start = 0;
  let end = size - 1;
  if (range) {
    start = Number(range[1]);
    end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
      return;
    }
  }
  res.writeHead(range ? 206 : 200, {
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
    "Content-Length": end - start + 1,
    ...range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}
  });
  const stream = fs.createReadStream(abs, { start, end });
  stream.pipe(res);
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
}
function startMediaServer() {
  const server2 = http.createServer(handleRequest$1);
  server2.unref();
  return new Promise((resolve) => {
    server2.listen(0, "127.0.0.1", () => {
      serverPort = server2.address().port;
      resolve();
    });
  });
}
function registerFileHandlers() {
  electron.ipcMain.handle("files:getMediaUrl", (_, entryId) => getMediaUrl(entryId));
  electron.ipcMain.handle("files:getFileInfo", async (_, entryId) => {
    const abs = resolveEntryFilePath(entryId);
    if (!abs) return null;
    let stat;
    try {
      stat = await fs$1.stat(abs);
    } catch {
      return null;
    }
    let width = null;
    let height = null;
    if (IMAGE_EXTS.has(path.extname(abs).toLowerCase())) {
      try {
        const meta = await sharp(abs).metadata();
        const swap = (meta.orientation ?? 1) >= 5;
        width = (swap ? meta.height : meta.width) ?? null;
        height = (swap ? meta.width : meta.height) ?? null;
      } catch {
      }
    }
    return { absolutePath: abs, sizeBytes: stat.size, modifiedMs: stat.mtimeMs, width, height };
  });
  electron.ipcMain.handle("files:showInFolder", (_, entryId) => {
    const abs = resolveEntryFilePath(entryId);
    if (abs) electron.shell.showItemInFolder(abs);
  });
  electron.ipcMain.handle("files:openDefault", async (_, entryId) => {
    const abs = resolveEntryFilePath(entryId);
    if (!abs) return "No file attached";
    return electron.shell.openPath(abs);
  });
  electron.ipcMain.handle("files:openWith", async (e, entryId) => {
    const abs = resolveEntryFilePath(entryId);
    if (!abs) return "No file attached";
    if (process.platform === "win32") {
      child_process.spawn("rundll32", ["shell32.dll,OpenAs_RunDLL", abs], { detached: true, stdio: "ignore" }).unref();
      return "";
    }
    const win = electron.BrowserWindow.fromWebContents(e.sender);
    const isMac = process.platform === "darwin";
    const result = await electron.dialog.showOpenDialog(win, {
      title: "Choose an application",
      defaultPath: isMac ? "/Applications" : "/usr/bin",
      properties: ["openFile"],
      filters: isMac ? [{ name: "Applications", extensions: ["app"] }] : []
    });
    if (result.canceled || result.filePaths.length === 0) return "";
    const app = result.filePaths[0];
    try {
      const child = isMac ? child_process.spawn("open", ["-a", app, abs], { detached: true, stdio: "ignore" }) : child_process.spawn(app, [abs], { detached: true, stdio: "ignore" });
      child.unref();
      return "";
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  });
}
const FILE_PATTERN = /Streaming_History_(Audio|Video)_.*\.json$/i;
async function expandSpotifyPaths(inputPaths) {
  const files = [];
  for (const p of inputPaths) {
    const st = await fs$1.stat(p);
    if (st.isDirectory()) {
      const entries = await fs$1.readdir(p, { withFileTypes: true });
      for (const e of entries) {
        if (e.isFile() && FILE_PATTERN.test(e.name)) files.push(path.join(p, e.name));
      }
    } else if (/\.json$/i.test(p)) {
      files.push(p);
    }
  }
  return files;
}
async function saveExportToLibrary(sourcePath) {
  const spotifyDir = getSpotifyPath();
  if (isPathUnder(spotifyDir, sourcePath)) return;
  await fs$1.mkdir(spotifyDir, { recursive: true });
  await fs$1.copyFile(sourcePath, path.join(spotifyDir, path.basename(sourcePath)));
}
async function parseSpotifyFile(filePath) {
  const raw = await fs$1.readFile(filePath, "utf-8");
  const data = JSON.parse(raw);
  const plays = [];
  for (const entry of data) {
    if (!entry.ts) continue;
    const timestamp = Date.parse(entry.ts);
    if (Number.isNaN(timestamp)) continue;
    const isEpisode = !!entry.spotify_episode_uri;
    const trackName = isEpisode ? entry.episode_name : entry.master_metadata_track_name;
    if (!trackName) continue;
    plays.push({
      timestamp,
      track_name: trackName,
      artist_name: isEpisode ? entry.episode_show_name : entry.master_metadata_album_artist_name,
      album_name: isEpisode ? null : entry.master_metadata_album_album_name,
      ms_played: entry.ms_played ?? 0,
      media_type: isEpisode ? "episode" : "track",
      spotify_uri: isEpisode ? entry.spotify_episode_uri : entry.spotify_track_uri
    });
  }
  return plays;
}
function registerSpotifyHandlers() {
  electron.ipcMain.handle("spotify:pickExport", async (_event, mode = "files") => {
    const win = electron.BrowserWindow.getFocusedWindow() ?? electron.BrowserWindow.getAllWindows()[0];
    const result = await electron.dialog.showOpenDialog(win, mode === "folder" ? {
      title: 'Select your Spotify "Extended streaming history" export folder',
      properties: ["openDirectory"]
    } : {
      title: "Select your Spotify Streaming_History_*.json files",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "JSON", extensions: ["json"] }]
    });
    if (result.canceled) return [];
    return result.filePaths;
  });
  electron.ipcMain.handle("spotify:import", async (event, paths) => {
    const sender = event.sender;
    const files = await expandSpotifyPaths(paths);
    let imported = 0;
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const plays = await parseSpotifyFile(file);
      imported += insertPlays(plays);
      await saveExportToLibrary(file);
      if (!sender.isDestroyed()) {
        const evt = {
          processedFiles: i + 1,
          totalFiles: files.length,
          current: path.basename(file)
        };
        sender.send("spotify:progress", evt);
      }
    }
    return { imported, totalFiles: files.length };
  });
  electron.ipcMain.handle("spotify:forPeriod", (_, from, to) => getPlaysForPeriod(from, to));
  electron.ipcMain.handle("spotify:topArtists", (_, from, to, limit = 50) => getTopArtists(from, to, limit));
  electron.ipcMain.handle("spotify:histogram", (_, from, to, zoomLevel) => getListeningHistogram(from, to, zoomLevel));
  electron.ipcMain.handle("spotify:yearlySummaries", () => getYearlySummaries());
  electron.ipcMain.handle("spotify:yearDetail", (_, year) => getYearDetail(year));
  electron.ipcMain.handle("spotify:artistMonthlyForYear", (_, year, artistName) => getArtistMonthlyForYear(year, artistName));
}
function registerVolumeHandlers() {
  electron.ipcMain.handle("volumes:list", () => getVolumeStatuses());
  electron.ipcMain.handle("volumes:refresh", async () => {
    await refreshVolumes();
    return getVolumeStatuses();
  });
  electron.ipcMain.handle("volumes:matchPath", (_, p) => findOrCreateVolumeForPath(p));
  electron.ipcMain.handle("volumes:setLabel", (_, id, label) => {
    updateVolumeLabel(id, label);
  });
}
function renderUploadPage(token2) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>Send to Timeline</title>
<style>
  :root { --accent: #4f46e5; --ok: #16a34a; --err: #dc2626; --bg: #f4f4f6; --card: #fff; --text: #18181b; --sub: #71717a; --line: #e4e4e7; }
  @media (prefers-color-scheme: dark) { :root { --bg: #0c0c0f; --card: #17171b; --text: #f4f4f5; --sub: #a1a1aa; --line: #2a2a30; } }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  body { margin: 0; font: 16px/1.4 -apple-system, system-ui, sans-serif; background: var(--bg); color: var(--text);
         padding: max(20px, env(safe-area-inset-top)) 20px calc(40px + env(safe-area-inset-bottom)); }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .sub { color: var(--sub); font-size: 14px; margin: 0 0 24px; }
  label.pick { display: block; text-align: center; background: var(--accent); color: #fff; font-weight: 600;
               padding: 18px; border-radius: 14px; cursor: pointer; font-size: 17px; }
  label.pick:active { opacity: .85; }
  input[type=file] { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
  ul { list-style: none; padding: 0; margin: 20px 0 0; display: flex; flex-direction: column; gap: 10px; }
  li { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 12px 14px; }
  .row { display: flex; align-items: center; gap: 10px; }
  .name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; }
  .status { font-size: 13px; font-weight: 600; flex-shrink: 0; }
  .status.ok { color: var(--ok); }
  .status.err { color: var(--err); }
  .bar { height: 6px; background: var(--line); border-radius: 3px; overflow: hidden; margin-top: 8px; }
  .bar > div { height: 100%; width: 0; background: var(--accent); transition: width .15s; }
  .retry { border: 1px solid var(--line); background: transparent; color: var(--accent); font-weight: 600;
           border-radius: 8px; padding: 6px 12px; font-size: 13px; }
  .done-msg { margin-top: 20px; text-align: center; color: var(--ok); font-weight: 600; }
</style>
</head>
<body>
<h1>Send to Timeline</h1>
<p class="sub">Pick photos and videos to add to your library on this Wi-Fi.</p>
<label class="pick" for="picker">Choose photos &amp; videos</label>
<input id="picker" type="file" multiple accept="image/*,video/*">
<ul id="list"></ul>
<div id="doneMsg" class="done-msg" hidden>All uploaded — pick more or close this tab.</div>
<script>
(function () {
  var TOKEN = ${JSON.stringify(token2)};
  var CONCURRENCY = 2;
  var list = document.getElementById('list');
  var doneMsg = document.getElementById('doneMsg');
  var sentNew = 0, sentDup = 0;
  var picker = document.getElementById('picker');
  var queue = [];
  var active = 0;

  picker.addEventListener('change', function () {
    doneMsg.hidden = true;
    var files = Array.prototype.slice.call(picker.files || []);
    files.forEach(add);
    picker.value = '';
    pump();
  });

  function add(file) {
    var li = document.createElement('li');
    var row = document.createElement('div'); row.className = 'row';
    var name = document.createElement('span'); name.className = 'name'; name.textContent = file.name;
    var status = document.createElement('span'); status.className = 'status'; status.textContent = 'Waiting';
    row.appendChild(name); row.appendChild(status);
    var bar = document.createElement('div'); bar.className = 'bar';
    var fill = document.createElement('div'); bar.appendChild(fill);
    li.appendChild(row); li.appendChild(bar);
    list.appendChild(li);
    queue.push({ file: file, status: status, fill: fill, li: li, row: row });
  }

  function pump() {
    while (active < CONCURRENCY && queue.length) {
      active++;
      upload(queue.shift());
    }
    if (active === 0 && queue.length === 0 && list.children.length && !hasError()) {
      doneMsg.textContent = 'All uploaded: ' + sentNew + ' new' + (sentDup ? ', ' + sentDup + ' already in your library' : '') + '. Pick more or close this tab.';
      doneMsg.hidden = false;
    }
  }

  function hasError() {
    return !!list.querySelector('.status.err');
  }

  function upload(item) {
    item.status.className = 'status';
    item.status.textContent = 'Uploading';
    var fd = new FormData();
    fd.append('file', item.file, item.file.name);
    var xhr = new XMLHttpRequest();
    xhr.open('POST', '/upload?token=' + encodeURIComponent(TOKEN));
    xhr.upload.onprogress = function (e) {
      if (e.lengthComputable) item.fill.style.width = Math.round((e.loaded / e.total) * 100) + '%';
    };
    xhr.onload = function () {
      active--;
      if (xhr.status === 200) {
        item.fill.style.width = '100%';
        var dup = false;
        try { dup = JSON.parse(xhr.responseText).duplicates > 0; } catch (e) {}
        item.status.className = 'status ok';
        item.status.textContent = dup ? 'Already in library' : 'Sent';
        if (dup) { sentDup++; } else { sentNew++; }
      } else {
        fail(item);
      }
      pump();
    };
    xhr.onerror = function () { active--; fail(item); pump(); };
    xhr.send(fd);
  }

  function fail(item) {
    item.status.className = 'status err';
    item.status.textContent = 'Failed';
    if (!item.row.querySelector('.retry')) {
      var btn = document.createElement('button');
      btn.className = 'retry'; btn.textContent = 'Retry';
      btn.onclick = function () {
        item.row.removeChild(btn);
        item.fill.style.width = '0';
        queue.push(item);
        pump();
      };
      item.row.appendChild(btn);
    }
  }
})();
<\/script>
</body>
</html>`;
}
const MAX_FILE_BYTES = 10 * 1024 * 1024 * 1024;
const MAX_FILES = 1e3;
const PROGRESS_STEP = 512 * 1024;
const BASE_PORT = Number(process.env.TIMELINE_PHONE_PORT) || 47820;
const PORT_ATTEMPTS = 10;
let server = null;
let port = 0;
let token = "";
let stagingDir = "";
let progressSender = null;
let ingestChain = Promise.resolve();
const BATCH_QUIET_MS = 1500;
let activeUploads = 0;
let pendingFiles = [];
let pendingDirs = [];
let flushTimer = null;
function scheduleFlush() {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  if (activeUploads > 0) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (activeUploads > 0) return;
    const files = pendingFiles, dirs = pendingDirs;
    pendingFiles = [];
    pendingDirs = [];
    enqueueIngest(files, dirs);
  }, BATCH_QUIET_MS);
}
function send(channel, data) {
  if (progressSender && !progressSender.isDestroyed()) progressSender.send(channel, data);
}
function getLanIps() {
  const candidates = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (!addrs) continue;
    for (const a of addrs) {
      const isV4 = a.family === "IPv4" || a.family === 4;
      if (!isV4 || a.internal || a.address.startsWith("169.254.")) continue;
      let score = 0;
      if (a.address.startsWith("192.168.")) score += 100;
      else if (a.address.startsWith("10.")) score += 80;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) score += 60;
      else score += 20;
      if (/^(veth|docker|br-|vmnet|vboxnet|utun|tun|tap|wg|zt|hyper-v|vEthernet)/i.test(name)) score -= 50;
      candidates.push({ ip: a.address, score });
    }
  }
  candidates.sort((x, y) => y.score - x.score);
  return candidates.map((c) => c.ip);
}
function sanitizeFilename(name) {
  const base = path.basename(name ?? "").replace(/[/\\]/g, "_").trim();
  if (!base || base === "." || base === "..") return `upload-${crypto.randomBytes(4).toString("hex")}`;
  return base;
}
function uniqueName(used, name) {
  if (!used.has(name)) {
    used.add(name);
    return name;
  }
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let i = 2;
  let candidate = `${stem} (${i})${ext}`;
  while (used.has(candidate)) {
    i++;
    candidate = `${stem} (${i})${ext}`;
  }
  used.add(candidate);
  return candidate;
}
function sendMessage(res, code, message) {
  res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><body style="font:16px/1.5 system-ui,sans-serif;padding:40px;text-align:center">${message}</body>`);
}
function handleRequest(req2, res) {
  const url2 = new URL(req2.url ?? "/", "http://localhost");
  if (!token || url2.searchParams.get("token") !== token) {
    sendMessage(res, 403, "This link has expired. On your computer, reopen “Import from phone” and scan the new QR code.");
    return;
  }
  if (req2.method === "GET" && (url2.pathname === "/" || url2.pathname === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(renderUploadPage(token));
    return;
  }
  if (req2.method === "POST" && url2.pathname === "/upload") {
    handleUpload(req2, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
    return;
  }
  sendMessage(res, 404, "Not found.");
}
async function handleUpload(req2, res) {
  const reqDir = path.join(stagingDir, crypto.randomBytes(4).toString("hex"));
  await fs$1.mkdir(reqDir, { recursive: true });
  activeUploads++;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  let finished = false;
  const finish = (files) => {
    if (finished) return;
    finished = true;
    activeUploads = Math.max(0, activeUploads - 1);
    if (files.length) console.log(`[phone] upload finished: ${files.length} file(s), ${activeUploads} still uploading`);
    pendingFiles.push(...files);
    pendingDirs.push(reqDir);
    scheduleFlush();
  };
  res.on("close", () => finish([]));
  const bb = busboy({ headers: req2.headers, limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES } });
  const used = /* @__PURE__ */ new Set();
  const completed = [];
  const writes = [];
  bb.on("file", (_field, stream, info) => {
    const safeName = uniqueName(used, sanitizeFilename(info.filename));
    const dest = path.join(reqDir, safeName);
    writes.push(new Promise((resolve) => {
      const ws = fs.createWriteStream(dest);
      let tooBig = false;
      let received = 0;
      let lastSent = 0;
      stream.on("limit", () => {
        tooBig = true;
      });
      stream.on("data", (chunk) => {
        received += chunk.length;
        if (received - lastSent >= PROGRESS_STEP) {
          lastSent = received;
          send("phone:upload-progress", { file: safeName, receivedBytes: received });
        }
      });
      stream.pipe(ws);
      ws.on("finish", () => {
        if (tooBig) {
          void fs$1.rm(dest, { force: true }).catch(() => {
          });
          resolve();
          return;
        }
        completed.push(dest);
        resolve();
      });
      ws.on("error", () => {
        void fs$1.rm(dest, { force: true }).catch(() => {
        });
        resolve();
      });
    }));
  });
  bb.on("close", async () => {
    await Promise.all(writes);
    let duplicates = 0;
    for (const f of completed) {
      try {
        if (findEntryByHash(await computeFileHash(f))) duplicates++;
      } catch {
      }
    }
    if (!res.headersSent) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, received: completed.length, duplicates }));
    }
    finish(completed);
  });
  bb.on("error", () => {
    if (!res.headersSent) res.writeHead(500).end();
    finish([]);
  });
  req2.pipe(bb);
}
function enqueueIngest(files, reqDirs) {
  ingestChain = ingestChain.then(() => runIngest(files, reqDirs));
}
async function removeDirs(dirs) {
  await Promise.all(dirs.map((d) => fs$1.rm(d, { recursive: true, force: true }).catch(() => {
  })));
}
async function runIngest(files, reqDirs) {
  if (files.length === 0) {
    await removeDirs(reqDirs);
    return;
  }
  console.log(`[phone] importing a batch of ${files.length} file(s)`);
  try {
    const { insertedIds, failures, total, duplicates } = await ingestFiles(files, "copy", null, (p) => send("ingest:progress", p));
    const logPath = failures.length > 0 ? await writeImportErrorLog(failures) : null;
    const imported = insertedIds.length;
    console.log(`[phone] batch done: ${imported} imported, ${duplicates} already in library, ${failures.length} failed`);
    const done = { total, imported, duplicates, failures, logPath };
    send("ingest:done", done);
    send("phone:upload-done", { received: files.length, imported, duplicates });
  } catch (e) {
    const failures = [{ file: files.join(", "), error: e.message ?? String(e) }];
    console.warn(`[phone] batch failed: ${failures[0].error}`);
    const logPath = await writeImportErrorLog(failures);
    send("ingest:done", { total: files.length, imported: 0, duplicates: 0, failures, logPath });
    send("phone:upload-done", { received: files.length, imported: 0, duplicates: 0 });
  } finally {
    await removeDirs(reqDirs);
  }
}
let lifecycleChain = Promise.resolve();
function enqueue(op) {
  const run = lifecycleChain.then(op, op);
  lifecycleChain = run.then(() => {
  }, () => {
  });
  return run;
}
async function listenOnStablePort(srv) {
  for (let p = BASE_PORT; p < BASE_PORT + PORT_ATTEMPTS; p++) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (e) => {
          srv.removeListener("listening", onOk);
          reject(e);
        };
        const onOk = () => {
          srv.removeListener("error", onError);
          resolve();
        };
        srv.once("error", onError);
        srv.once("listening", onOk);
        srv.listen(p, "0.0.0.0");
      });
      return p;
    } catch (e) {
      if (e.code !== "EADDRINUSE") throw e;
    }
  }
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "0.0.0.0", () => resolve());
  });
  return srv.address().port;
}
async function doStart(sender) {
  await doStop();
  token = crypto.randomBytes(16).toString("hex");
  stagingDir = path.join(electron.app.getPath("temp"), "timeline-phone-upload", crypto.randomBytes(6).toString("hex"));
  await fs$1.mkdir(stagingDir, { recursive: true });
  progressSender = sender;
  const srv = http.createServer(handleRequest);
  srv.unref();
  port = await listenOnStablePort(srv);
  server = srv;
  return { port, token, lanIps: getLanIps() };
}
async function doStop() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pendingFiles.length || pendingDirs.length) {
    const files = pendingFiles, dirs = pendingDirs;
    pendingFiles = [];
    pendingDirs = [];
    enqueueIngest(files, dirs);
  }
  activeUploads = 0;
  if (server) {
    const srv = server;
    server = null;
    await new Promise((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }
  port = 0;
  token = "";
  await ingestChain;
  progressSender = null;
  if (stagingDir) {
    const dir = stagingDir;
    stagingDir = "";
    await fs$1.rm(dir, { recursive: true, force: true }).catch(() => {
    });
  }
}
function startPhoneServer(sender) {
  return enqueue(() => doStart(sender));
}
function stopPhoneServer() {
  return enqueue(() => doStop());
}
function registerPhoneHandlers() {
  electron.ipcMain.handle("phone:start", (event) => startPhoneServer(event.sender));
  electron.ipcMain.handle("phone:stop", () => stopPhoneServer());
}
function registerAllHandlers() {
  registerBackupHandlers();
  registerEntryHandlers();
  registerEventHandlers();
  registerFileHandlers();
  registerGroupHandlers();
  registerIngestHandlers();
  registerMapHandlers();
  registerPeopleHandlers();
  registerShelfHandlers();
  registerTagHandlers();
  registerSettingsHandlers();
  registerProfileHandlers();
  registerSpotifyHandlers();
  registerVolumeHandlers();
  registerPhoneHandlers();
}
electron.protocol.registerSchemesAsPrivileged([
  { scheme: "timeline", privileges: { secure: true, supportFetchAPI: true, bypassCSP: true } }
]);
function createWindow() {
  const win = new electron.BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.js"),
      sandbox: false
    }
  });
  win.on("ready-to-show", () => win.show());
  win.webContents.on("did-finish-load", () => win.webContents.setZoomFactor(clampUiScale(getSettings().uiScale)));
  win.webContents.setWindowOpenHandler(({ url: url2 }) => {
    electron.shell.openExternal(url2);
    return { action: "deny" };
  });
  if (process.env["ELECTRON_RENDERER_URL"]) {
    win.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    win.loadFile(path.join(__dirname, "../renderer/index.html"));
  }
}
electron.app.whenReady().then(async () => {
  ensureLibraryDirs();
  registerAllHandlers();
  electron.protocol.handle("timeline", async (request) => {
    const rel = decodeURIComponent(request.url.slice("timeline:///".length));
    const filePath = path.normalize(path.join(getLibraryPath(), rel));
    try {
      return await electron.net.fetch(url.pathToFileURL(filePath).toString());
    } catch {
      return new Response(null, { status: 404 });
    }
  });
  await refreshVolumes();
  backfillWatchedFolderVolumes();
  startMediaServer().then(createWindow);
  startWatcher();
  electron.app.on("activate", () => {
    if (electron.BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
electron.app.on("window-all-closed", () => {
  stopWatcher();
  void stopPhoneServer();
  closeDb();
  if (process.platform !== "darwin") electron.app.quit();
});
electron.app.on("will-quit", () => {
  void endExifTool();
  void stopPhoneServer();
});
