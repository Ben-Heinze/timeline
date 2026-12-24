/// <reference types="vite/client" />

import type {
  IngestProgressEvent, IngestDoneEvent, SyncProgressEvent, Bucket, Group, GroupStats, Entry, NewGroup,
  EntryType, Tag, SearchFilters, AppSettings, Profile, ProfileList, DuplicateGroup, FileInfo,
  LifeEvent, NewLifeEvent,
  BackupExportType, BackupExportResult, BackupImportResult, BackupProgressEvent, MergePreview, MergeResult,
  MapHiresLayer, MapDownloadProgressEvent,
  SpotifyPlay, SpotifyImportProgressEvent, SpotifyImportResult, ArtistPlaytime,
  ListeningBucket, YearlySpotifySummary, YearDetail, VolumeStatus,
  SetDateParams, SetDateResult, SetLocationParams, SetLocationResult, GeocodeResult, RescanProgressEvent, RescanResult, ImportPreview,
  PageParams, MonthBucket, RenameEntryResult, Person, PersonListItem, NewPerson,
  ShelfKind, ShelfCategory, ShelfItemInfo, ShelfMoveResult, ShelfImportResult,
  PhoneStartResult, PhoneUploadProgressEvent, PhoneUploadDoneEvent,
} from '../shared/types'

interface Api {
  ingest: {
    pickFiles: (mode?: 'files' | 'folder') => Promise<string[]>
    countFiles: (paths: string[]) => Promise<ImportPreview>
    start: (filePaths: string[], tagNames?: string[]) => Promise<void>
    getPathForFile: (file: File) => string
    onProgress: (cb: (event: IngestProgressEvent) => void) => () => void
    onDone: (cb: (event: IngestDoneEvent) => void) => () => void
  }
  sync: {
    run: () => Promise<void>
    isSyncing: () => Promise<boolean>
    scanDuplicates: (mode: 'hash' | 'name_size') => Promise<DuplicateGroup[]>
    onProgress: (cb: (event: SyncProgressEvent) => void) => () => void
    onWatcherIngest: (cb: () => void) => () => void
  }
  entries: {
    histogram: (from: number, to: number, zoomLevel: string, groupId?: number) => Promise<Bucket[]>
    forDay: (dateMs: number) => Promise<Entry[]>
    forPeriod: (from: number, to: number, groupId?: number) => Promise<Entry[]>
    extent: () => Promise<{ min: number; max: number } | null>
    locations: () => Promise<Entry[]>
    search: (filters: SearchFilters, page: PageParams) => Promise<Entry[]>
    searchCount: (filters: SearchFilters) => Promise<number>
    listAll: (opts: { groupId?: number; filters?: SearchFilters | null; sortBy: 'date' | 'title' | 'type' | 'tag'; sortDir: 'asc' | 'desc' } & Partial<PageParams>) => Promise<Entry[]>
    listAllCount: (opts: { groupId?: number; filters?: SearchFilters | null }) => Promise<number>
    listAllIds: (opts: { groupId?: number; filters?: SearchFilters | null }) => Promise<number[]>
    monthBuckets: (opts: { groupId?: number; filters?: SearchFilters | null; sortDir: 'asc' | 'desc' }) => Promise<MonthBucket[]>
    recentlyAdded: (opts: { groupId?: number; limit: number }) => Promise<Entry[]>
    recentlyAddedCount: (opts: { groupId?: number }) => Promise<number>
    references: (entryId: number) => Promise<Entry[]>
    setReferences: (entryId: number, refEntryIds: number[]) => Promise<Entry[]>
    existingIds: (ids: number[]) => Promise<number[]>
    referencedBy: (entryId: number) => Promise<Entry[]>
    get: (id: number) => Promise<Entry | null>
    update: (id: number, patch: Record<string, unknown>) => Promise<void>
    rename: (id: number, title: string, renameFile: boolean) => Promise<RenameEntryResult>
    setDate: (params: SetDateParams) => Promise<SetDateResult>
    setLocation: (params: SetLocationParams) => Promise<SetLocationResult>
    delete: (ids: number[]) => Promise<void>
    create: (data: { type: EntryType; timestamp: number; title: string | null; rich_text_json: string | null; group_id: number | null }) => Promise<number>
  }
  map: {
    hiresStatus: () => Promise<{ downloaded: boolean; downloading: boolean }>
    getLayer: (layer: MapHiresLayer) => Promise<string | null>
    downloadHires: () => Promise<void>
    geocode: (query: string) => Promise<GeocodeResult[]>
    onDownloadProgress: (cb: (event: MapDownloadProgressEvent) => void) => () => void
  }
  groups: {
    list: () => Promise<Group[]>
    statsForPeriod: (from: number, to: number) => Promise<GroupStats[]>
    dateRange: (groupId: number) => Promise<{ from: number; to: number } | null>
    create: (data: NewGroup) => Promise<Group>
    update: (id: number, patch: Partial<Omit<Group, 'id'>>) => Promise<Group>
    delete: (id: number) => Promise<void>
    assignEntries: (groupId: number | null, entryIds: number[]) => Promise<void>
    removeEntries: (entryIds: number[]) => Promise<void>
    assignEntriesForPeriod: (groupId: number, from: number, to: number) => Promise<number>
  }
  events: {
    list: () => Promise<LifeEvent[]>
    create: (data: NewLifeEvent) => Promise<LifeEvent>
    update: (id: number, patch: Partial<Omit<LifeEvent, 'id'>>) => Promise<LifeEvent>
    delete: (id: number) => Promise<void>
  }
  tags: {
    list: () => Promise<Tag[]>
    create: (name: string) => Promise<Tag>
    delete: (id: number) => Promise<void>
    forEntry: (entryId: number) => Promise<Tag[]>
    setForEntry: (entryId: number, names: string[]) => Promise<Tag[]>
    addToEntries: (entryIds: number[], names: string[]) => Promise<void>
    forGroup: (groupId: number) => Promise<Tag[]>
    setForGroup: (groupId: number, names: string[]) => Promise<Tag[]>
  }
  people: {
    list: () => Promise<PersonListItem[]>
    get: (id: number) => Promise<Person | null>
    create: (data: NewPerson) => Promise<Person>
    update: (id: number, patch: Partial<Omit<Person, 'id'>>) => Promise<Person>
    delete: (id: number) => Promise<void>
    forEntry: (entryId: number) => Promise<Person[]>
    setForEntry: (entryId: number, personIds: number[]) => Promise<Person[]>
    addToEntries: (entryIds: number[], personIds: number[]) => Promise<void>
    entries: (personId: number) => Promise<Entry[]>
  }
  shelf: {
    listCategories: (kind: ShelfKind) => Promise<ShelfCategory[]>
    createCategory: (kind: ShelfKind, name: string) => Promise<ShelfCategory>
    renameCategory: (id: number, name: string) => Promise<ShelfCategory>
    deleteCategory: (id: number) => Promise<ShelfMoveResult>
    listEntries: (kind: ShelfKind, filter: number | 'all' | 'uncategorized') => Promise<(Entry & { category_id: number | null })[]>
    markEntries: (entryIds: number[], kind: ShelfKind, categoryId: number | null) => Promise<ShelfMoveResult>
    unmarkEntries: (entryIds: number[]) => Promise<void>
    forEntries: (entryIds: number[]) => Promise<ShelfItemInfo[]>
    importBooksFolder: () => Promise<ShelfImportResult>
  }
  files: {
    getMediaUrl: (entryId: number) => Promise<string | null>
    getFileInfo: (entryId: number) => Promise<FileInfo | null>
    showInFolder: (entryId: number) => Promise<void>
    openDefault: (entryId: number) => Promise<string>
    openWith: (entryId: number) => Promise<string>
  }
  settings: {
    get: () => Promise<AppSettings>
    set: (patch: Partial<Omit<AppSettings, 'libraryPath'>>) => Promise<void>
    pickFolder: () => Promise<string | null>
    getLibraryFileCount: () => Promise<number>
    migrateLibrary: (newPath: string) => Promise<{ success: boolean }>
    checkPaths: () => Promise<{ libraryExists: boolean; watchedFolders: { path: string; exists: boolean }[] }>
    resolveWatchedFolder: (oldPath: string, newPath: string) => Promise<{ found: number; total: number }>
    relocateLibrary: (newPath: string) => Promise<{ found: number; total: number }>
    resetLibrary: () => Promise<{ success: boolean }>
    generateTestData: () => Promise<{ entries: number; tags: number; denseDays: number; located: number; groups: number }>
  }
  profiles: {
    list: () => Promise<ProfileList>
    createNew: (name: string) => Promise<Profile>
    addExisting: (name: string) => Promise<Profile | null>
    switch: (id: string) => Promise<Profile>
    rename: (id: string, name: string) => Promise<ProfileList>
    remove: (id: string) => Promise<ProfileList>
  }
  backup: {
    export: (type: BackupExportType) => Promise<BackupExportResult>
    pickArchive: () => Promise<string | null>
    import: (zipPath: string, destDir: string) => Promise<BackupImportResult>
    prepareMerge: (zipPath: string) => Promise<MergePreview>
    executeMerge: () => Promise<MergeResult>
    cancelMerge: () => Promise<void>
    onProgress: (cb: (event: BackupProgressEvent) => void) => () => void
  }
  library: {
    rescan: () => Promise<RescanResult>
    onRescanProgress: (cb: (event: RescanProgressEvent) => void) => () => void
  }
  spotify: {
    pickExport: (mode?: 'files' | 'folder') => Promise<string[]>
    import: (paths: string[]) => Promise<SpotifyImportResult>
    forPeriod: (from: number, to: number) => Promise<SpotifyPlay[]>
    topArtists: (from: number, to: number, limit?: number) => Promise<ArtistPlaytime[]>
    histogram: (from: number, to: number, zoomLevel: string) => Promise<ListeningBucket[]>
    yearlySummaries: () => Promise<YearlySpotifySummary[]>
    yearDetail: (year: number) => Promise<YearDetail | null>
    artistMonthlyForYear: (year: number, artistName: string) => Promise<number[]>
    onProgress: (cb: (event: SpotifyImportProgressEvent) => void) => () => void
  }
  volumes: {
    list: () => Promise<VolumeStatus[]>
    refresh: () => Promise<VolumeStatus[]>
    matchPath: (path: string) => Promise<{ volumeId: number | null; osLabel: string | null }>
    setLabel: (id: number, label: string) => Promise<void>
  }
  phone: {
    start: () => Promise<PhoneStartResult>
    stop: () => Promise<void>
    onUploadProgress: (cb: (event: PhoneUploadProgressEvent) => void) => () => void
    onUploadDone: (cb: (event: PhoneUploadDoneEvent) => void) => () => void
  }
}

declare global {
  interface Window {
    api: Api
  }
}
