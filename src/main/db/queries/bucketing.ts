// All expressions bucket by LOCAL calendar date and return the LOCAL midnight as a UTC ms
// timestamp (using the 'utc' modifier so the result matches new Date(y,m,d).getTime() in JS).
// Shared by any query that buckets a `timestamp` column to the same year/month/day grid the
// timeline histogram uses, so bars from different tables line up on the same x-axis.
export function bucketExprSql(zoomLevel: string, column = 'timestamp'): string {
  if (zoomLevel === 'year') {
    return `CAST(strftime('%s', strftime('%Y', datetime(${column}/1000, 'unixepoch', 'localtime')) || '-01-01', 'utc') AS INTEGER) * 1000`
  }
  if (zoomLevel === 'month') {
    return `CAST(strftime('%s', strftime('%Y-%m', datetime(${column}/1000, 'unixepoch', 'localtime')) || '-01', 'utc') AS INTEGER) * 1000`
  }
  return `CAST(strftime('%s', date(datetime(${column}/1000, 'unixepoch', 'localtime')), 'utc') AS INTEGER) * 1000`
}

// The expressions above convert every row to local time, which SQLite does slowly
// (~140ms for a 50k-entry year view). For the timeline and the Files headers we
// instead work out the local bucket boundaries here — JS and SQLite's 'localtime'
// both use the process time zone, DST included — and sort each row into them
// with a binary search over one indexed scan. Same buckets, same starts.
const MAX_RANGE_BUCKETS = 20_000

/** Consecutive [start, end) local-calendar buckets covering [from, to), or null if
 *  there would be too many (callers fall back to bucketExprSql). */
export function localBucketRanges(zoomLevel: string, from: number, to: number): [number, number][] | null {
  if (!(to > from)) return []
  const d = new Date(from)
  const first = zoomLevel === 'year' ? new Date(d.getFullYear(), 0, 1)
    : zoomLevel === 'month' ? new Date(d.getFullYear(), d.getMonth(), 1)
    : new Date(d.getFullYear(), d.getMonth(), d.getDate())
  const next = (x: Date) => zoomLevel === 'year' ? new Date(x.getFullYear() + 1, 0, 1)
    : zoomLevel === 'month' ? new Date(x.getFullYear(), x.getMonth() + 1, 1)
    : new Date(x.getFullYear(), x.getMonth(), x.getDate() + 1)
  const out: [number, number][] = []
  for (let cur = first; cur.getTime() < to; ) {
    const n = next(cur)
    out.push([cur.getTime(), n.getTime()])
    if (out.length > MAX_RANGE_BUCKETS) return null
    cur = n
  }
  return out
}

/** Index of the [start, end) range holding ts, or -1. Ranges are sorted and contiguous. */
export function rangeIndex(ranges: [number, number][], ts: number): number {
  let lo = 0, hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (ts < ranges[mid][0]) hi = mid - 1
    else if (ts >= ranges[mid][1]) lo = mid + 1
    else return mid
  }
  return -1
}
