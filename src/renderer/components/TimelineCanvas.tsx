import React, { useEffect, useRef, useCallback, useState, useMemo } from 'react'
import { timeYear, timeMonth, timeDay } from 'd3-time'
import { useStore } from '../store/useStore'
import type { LifeEvent, ListeningBucket, ZoomLevel } from '../../shared/types'

const MS_DAY = 86_400_000
const AXIS_H = 38
const BAND_H = 14   // height reserved below bars for date-range group bands
const EVENT_LANE_H = 14   // height of one life-event lane below the bars
const MAX_EVENT_LANES = 6 // overflow events are omitted from the canvas (still in the panel)
const BAR_FILL = 0.55
const YAXIS_W = 40  // left margin reserved for Y axis labels

const cv = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

// Nice Y-axis tick step (shared by the draw code and the hover hit test)
const niceStep = (n: number) => {
  if (n <= 1) return 1
  const rough = n / 4
  const p = Math.pow(10, Math.floor(Math.log10(rough)))
  const norm = rough / p
  return (norm < 1.5 ? 1 : norm < 3.5 ? 2 : norm < 7.5 ? 5 : 10) * p
}

// Count → plotted-height transform for the histogram bars. Log mode uses log1p
// so an empty bucket still maps to 0 while tall bars get compressed — the same
// scale the calendar heatmap exposes via the "Logarithmic scale" setting.
const barTransform = (scale: 'log' | 'linear') =>
  scale === 'log' ? (v: number) => Math.log1p(v) : (v: number) => v

// 1/2/5-per-decade tick ladder up to the first value >= maxCount (log axis).
const logTicks = (maxCount: number): number[] => {
  const ticks: number[] = []
  const top = Math.max(1, maxCount)
  for (let p = 0; p < 12; p++) {
    for (const m of [1, 2, 5]) {
      const v = m * Math.pow(10, p)
      ticks.push(v)
      if (v >= top) return ticks
    }
  }
  return ticks
}

// Shared y-axis geometry for the bar chart so the draw pass and the hover hit
// test stay pixel-identical. `barsH` is the pixel height of the bar area.
function barAxis(maxCount: number, scale: 'log' | 'linear', barsH: number) {
  const tf = barTransform(scale)
  let niceMax: number
  let ticks: number[]
  if (scale === 'log') {
    ticks = logTicks(maxCount)
    niceMax = ticks[ticks.length - 1]
  } else {
    const yStep = niceStep(maxCount)
    niceMax = Math.ceil(maxCount / yStep) * yStep
    ticks = []
    for (let v = yStep; v <= niceMax; v += yStep) ticks.push(v)
  }
  const barScale = (barsH * 0.92) / tf(niceMax)
  return { tf, ticks, barScale }
}

// Fixed bucket size per zoom level
export const BUCKET_MS: Record<ZoomLevel, number> = {
  year:  365.25 * MS_DAY,
  month: 30.44  * MS_DAY,
  day:   MS_DAY,
}

// Year view always spans whole calendar years, with a minimum number of years
// so a single year of data doesn't stretch one bar across the full canvas
const MIN_YEAR_VIEW_YEARS = 5
export const yearViewRange = (extent: [number, number]): [number, number] => {
  const startYear = new Date(extent[0]).getFullYear()
  const endYear   = new Date(extent[1]).getFullYear()
  const extra = Math.max(0, MIN_YEAR_VIEW_YEARS - (endYear - startYear + 1))
  const from = new Date(startYear - Math.ceil(extra / 2), 0, 1).getTime()
  const to   = new Date(endYear + 1 + Math.floor(extra / 2), 0, 1).getTime()
  const pad = (to - from) * 0.02
  return [from - pad, to + pad]
}

// Default visible window when entering a zoom level
const WINDOW_MS: Record<ZoomLevel, number> = {
  year:  20 * 365.25 * MS_DAY,
  month: 24 * 30.44  * MS_DAY,
  day:   60 * MS_DAY,
}

const NEXT_LEVEL: Record<ZoomLevel, ZoomLevel> = {
  year: 'month', month: 'day', day: 'day',
}

const monthStartMs = (ts: number) => {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime()
}
const addMonths = (monthStart: number, n: number) => {
  const d = new Date(monthStart)
  return new Date(d.getFullYear(), d.getMonth() + n, 1).getTime()
}

// Exclusive end of the calendar period a bucket covers
const bucketEndMs = (bs: number, level: ZoomLevel): number => {
  if (level === 'year')  return new Date(new Date(bs).getFullYear() + 1, 0, 1).getTime()
  if (level === 'month') { const d = new Date(bs); return new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() }
  return bs + MS_DAY
}

const TYPE_LABELS: Record<string, [string, string]> = {
  photo:    ['photo', 'photos'],
  video:    ['video', 'videos'],
  audio:    ['audio file', 'audio files'],
  document: ['document', 'documents'],
  journal:  ['journal entry', 'journal entries'],
}

const HOVER_DATE_FMT: Record<ZoomLevel, (bs: number) => string> = {
  year:  bs => `${new Date(bs).getFullYear()}`,
  month: bs => new Date(bs).toLocaleString('en-US', { month: 'long', year: 'numeric' }),
  day:   bs => new Date(bs).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }),
}

type TickConfig = { iv: { range: (a: Date, b: Date) => Date[] }; fmt: (d: Date) => string }
const TICK_CONFIG: Record<ZoomLevel, TickConfig> = {
  year:  { iv: timeYear,  fmt: d => `${d.getFullYear()}` },
  month: { iv: timeMonth, fmt: d => d.toLocaleString('en-US', { month: 'short' }) },
  day:   { iv: timeDay,   fmt: d => d.getDate() === 1 ? d.toLocaleString('en-US', { month: 'short', day: 'numeric' }) : `${d.getDate()}` },
}

const LEVEL_LABELS: Record<ZoomLevel, string> = {
  year: 'Year', month: 'Month', day: 'Day',
}

// ─── Scrollbar ───────────────────────────────────────────────────────────────

function Scrollbar({ dataExtent, visibleRange, onPan }: {
  dataExtent: [number, number]
  visibleRange: [number, number]
  onPan: (range: [number, number]) => void
}) {
  const trackRef = useRef<HTMLDivElement>(null)
  const dragRef  = useRef<{ startX: number; startFrom: number } | null>(null)

  const [dFrom, dTo] = dataExtent
  const dataRange = dTo - dFrom
  const [vFrom, vTo] = visibleRange
  const vRange = vTo - vFrom

  const thumbLeft  = Math.max(0, Math.min(1 - vRange / dataRange, (vFrom - dFrom) / dataRange))
  const thumbWidth = Math.max(0.04, Math.min(1, vRange / dataRange))

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current
      if (!d || !trackRef.current || vRange >= dataRange) return
      const trackW = trackRef.current.getBoundingClientRect().width
      const dMs = ((e.clientX - d.startX) / trackW) * dataRange
      const newFrom = Math.max(dFrom, Math.min(dTo - vRange, d.startFrom + dMs))
      onPan([newFrom, newFrom + vRange])
    }
    const onUp = () => { dragRef.current = null }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [dFrom, dTo, dataRange, vRange, onPan])

  return (
    <div
      ref={trackRef}
      onClick={e => {
        if (!trackRef.current || dragRef.current || vRange >= dataRange) return
        const rect = trackRef.current.getBoundingClientRect()
        const frac = (e.clientX - rect.left) / rect.width
        const clickTs = dFrom + frac * dataRange
        const newFrom = Math.max(dFrom, Math.min(dTo - vRange, clickTs - vRange / 2))
        onPan([newFrom, newFrom + vRange])
      }}
      style={{ height: 20, position: 'relative', background: 'var(--bg-subtle)', borderTop: '1px solid var(--border)', cursor: 'pointer', flexShrink: 0 }}
    >
      <div
        onPointerDown={e => { dragRef.current = { startX: e.clientX, startFrom: vFrom }; e.stopPropagation(); e.preventDefault() }}
        onClick={e => e.stopPropagation()}
        style={{
          position: 'absolute',
          left: `${thumbLeft * 100}%`,
          width: `${thumbWidth * 100}%`,
          top: 4, bottom: 4,
          background: 'var(--scrollbar-thumb)', borderRadius: 4, cursor: 'grab', minWidth: 24,
          touchAction: 'none',
        }}
      />
    </div>
  )
}

// ─── Main canvas ──────────────────────────────────────────────────────────────

export default function TimelineCanvas() {
  const canvasRef    = useRef<HTMLCanvasElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })

  const {
    visibleRange, setVisibleRange,
    histogramBuckets, setHistogramBuckets,
    groups,
    selectedPeriod, setSelectedPeriod,
    fileBrowserOpen, setFileBrowserOpen,
    selectedGroupId,
    dataExtent,
    refreshKey,
    zoomLevel, setZoomLevel,
    rangeSelectMode, setRangeSelectMode,
    dateRangeSelection, setDateRangeSelection,
    setPendingDateRange,
    settings,
    events,
    eventsPanelOpen, setEventsPanelOpen,
    spotifyPanelOpen, setSpotifyPanelOpen,
    groupSidebarOpen, setGroupSidebarOpen,
    setFocusedEventId,
  } = useStore()

  const theme = settings?.theme ?? 'light'
  const curveTension = settings?.curveTension ?? 1
  const barScaleMode = settings?.heatmapScale ?? 'log'

  // CSS custom properties only change when `theme` changes, but the draw effect below
  // re-runs far more often than that (e.g. every debounced pan). Reading them via
  // getComputedStyle ~9x per draw is wasted work, so cache them keyed by theme instead.
  const themeVars = useMemo(() => ({
    canvasBg:    cv('--canvas-bg'),
    canvasGrid:  cv('--canvas-grid'),
    accent:      cv('--accent'),
    canvasAxis:  cv('--canvas-axis'),
    canvasTick:  cv('--canvas-tick'),
    canvasLabel: cv('--canvas-label'),
    text4:       cv('--text-4'),
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [theme])

  const [selectedYear, setSelectedYear] = useState<number>(new Date().getFullYear())
  const [selectedMonthStart, setSelectedMonthStart] = useState<number>(() => {
    const now = new Date()
    return new Date(now.getFullYear(), now.getMonth(), 1).getTime()
  })
  const [curveMode, setCurveMode] = useState(false)
  const [listeningBuckets, setListeningBuckets] = useState<ListeningBucket[]>([])

  const rangeRef      = useRef(visibleRange)
  const extentRef     = useRef(dataExtent)
  const zoomRef       = useRef(zoomLevel)
  const selAnchorRef  = useRef<number | null>(null)
  const dateRangeSelRef = useRef(dateRangeSelection)

  useEffect(() => { rangeRef.current  = visibleRange },        [visibleRange])
  useEffect(() => { extentRef.current = dataExtent   },        [dataExtent])
  useEffect(() => { zoomRef.current   = zoomLevel    },        [zoomLevel])
  useEffect(() => { dateRangeSelRef.current = dateRangeSelection }, [dateRangeSelection])

  // Rows arrive split by (group, type); merge to one segment per group per
  // bucket. Shared by the draw pass and the hover hit test so the stacking
  // geometry stays identical. Ungrouped entries stack first (bottom).
  const bucketSegments = useMemo(() => {
    const byStart = new Map<number, { group_id: number | null; count: number }[]>()
    for (const b of histogramBuckets) {
      let segs = byStart.get(b.bucket_start)
      if (!segs) { segs = []; byStart.set(b.bucket_start, segs) }
      const seg = segs.find(s => s.group_id === b.group_id)
      if (seg) seg.count += b.count
      else segs.push({ group_id: b.group_id, count: b.count })
    }
    for (const segs of byStart.values()) {
      segs.sort((a, b) => (a.group_id ?? -1) - (b.group_id ?? -1))
    }
    return byStart
  }, [histogramBuckets])

  // Greedy interval packing: assign each life event visible in the current
  // range to the first lane whose previous event has already ended. Shared by
  // the draw pass and the mouse hit tests so geometry stays identical.
  const eventLanes = useMemo(() => {
    const [from, to] = visibleRange
    const visible = events
      .filter(e => e.date_from < to && (e.date_to ?? Infinity) > from)
      .sort((a, b) => a.date_from - b.date_from || (a.date_to ?? Infinity) - (b.date_to ?? Infinity))
    const laneEnds: number[] = []
    const placed: { ev: LifeEvent; lane: number }[] = []
    for (const ev of visible) {
      const end = ev.date_to ?? Infinity
      let lane = laneEnds.findIndex(le => le <= ev.date_from)
      if (lane === -1) {
        if (laneEnds.length >= MAX_EVENT_LANES) continue
        lane = laneEnds.length
        laneEnds.push(end)
      } else {
        laneEnds[lane] = end
      }
      placed.push({ ev, lane })
    }
    return { placed, laneCount: laneEnds.length }
  }, [events, visibleRange])

  const eventBandH = eventLanes.laneCount * EVENT_LANE_H

  // Event band under the cursor, using the same lane geometry as the draw pass
  const eventAt = useCallback((cx: number, cy: number, rect: DOMRect): LifeEvent | null => {
    if (eventBandH === 0 || cx < YAXIS_W) return null
    const barsBottom = rect.height - AXIS_H - BAND_H - eventBandH
    if (cy <= barsBottom || cy > barsBottom + eventBandH) return null
    const lane = Math.min(eventLanes.laneCount - 1, Math.floor((cy - barsBottom) / EVENT_LANE_H))
    const [from, to] = rangeRef.current
    const tsToX = (ts: number) => YAXIS_W + ((ts - from) / (to - from)) * (rect.width - YAXIS_W)
    for (const p of eventLanes.placed) {
      if (p.lane !== lane) continue
      if (cx >= tsToX(p.ev.date_from) && cx <= tsToX(p.ev.date_to ?? Date.now())) return p.ev
    }
    return null
  }, [eventLanes, eventBandH])

  // Fetch histogram with fixed bucket for this zoom level. Debounced: panning fires
  // setVisibleRange every mouse-move, and Year view queries the full data extent, so
  // we wait for the view to settle before issuing the (potentially expensive) query —
  // same reasoning as the listening-ribbon fetch below.
  useEffect(() => {
    const [from, to] = visibleRange
    let cancelled = false
    const t = setTimeout(() => {
      window.api.entries.histogram(from, to, zoomLevel, selectedGroupId ?? undefined).then(buckets => {
        if (cancelled) return
        setHistogramBuckets(buckets)
        // Only auto-fit to full extent from year view — never yank the user out of day/month
        if (buckets.length === 0 && selectedGroupId == null && zoomLevel === 'year') {
          const ext = extentRef.current
          if (ext) {
            setVisibleRange(yearViewRange(ext))
            setZoomLevel('year')
          }
        }
      })
    }, 180)
    return () => { cancelled = true; clearTimeout(t) }
  }, [visibleRange, zoomLevel, selectedGroupId, refreshKey, setHistogramBuckets, setVisibleRange, setZoomLevel])

  // Listening-density ribbon data — only needed while the Spotify panel is open.
  // Debounced: panning fires setVisibleRange every mouse-move, and this aggregation
  // re-scans the whole listening table, so we wait for the view to settle first.
  useEffect(() => {
    if (!spotifyPanelOpen) { setListeningBuckets([]); return }
    const [from, to] = visibleRange
    let cancelled = false
    const t = setTimeout(() => {
      window.api.spotify.histogram(from, to, zoomLevel).then(buckets => {
        if (!cancelled) setListeningBuckets(buckets)
      })
    }, 180)
    return () => { cancelled = true; clearTimeout(t) }
  }, [spotifyPanelOpen, visibleRange, zoomLevel, refreshKey])

  // ResizeObserver
  useEffect(() => {
    const container = containerRef.current
    const canvas    = canvasRef.current
    if (!container || !canvas) return
    const dpr = window.devicePixelRatio || 1
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      canvas.width  = Math.round(width  * dpr)
      canvas.height = Math.round(height * dpr)
      setSize({ w: width, h: height })
    })
    ro.observe(container)
    return () => ro.disconnect()
  }, [])

  // Draw
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || size.w === 0) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = window.devicePixelRatio || 1
    const { w, h } = size
    const chartH = h - AXIS_H                       // axis line position
    const barsH  = chartH - BAND_H - eventBandH     // bar area height

    const [from, to] = visibleRange
    const rangeMs = to - from

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = themeVars.canvasBg
    ctx.fillRect(0, 0, w, h)

    const chartW = w - YAXIS_W
    const tsToX = (ts: number) => YAXIS_W + ((ts - from) / rangeMs) * chartW

    // Active range selection overlay (drawn under bars)
    const sel = dateRangeSelection
    if (sel) {
      const sx = tsToX(sel[0])
      const sw = tsToX(sel[1]) - sx
      ctx.fillStyle = 'rgba(99,102,241,0.12)'
      ctx.fillRect(Math.max(YAXIS_W, Math.floor(sx)), 0, Math.ceil(sw), chartH)
      ctx.strokeStyle = 'rgba(99,102,241,0.5)'
      ctx.lineWidth = 1.5
      ctx.strokeRect(Math.max(YAXIS_W, Math.floor(sx)) + 0.5, 0.5, Math.max(1, Math.ceil(sw) - 1), chartH - 1)
    }

    const byStart = bucketSegments

    let maxCount = 1
    for (const segs of byStart.values()) {
      const total = segs.reduce((s, sg) => s + sg.count, 0)
      if (total > maxCount) maxCount = total
    }

    const { tf, ticks: yTicks, barScale } = barAxis(maxCount, barScaleMode, barsH)

    // Y axis grid lines (drawn before bars)
    ctx.strokeStyle = themeVars.canvasGrid
    ctx.lineWidth = 1
    for (const v of yTicks) {
      const y = Math.round(barsH - tf(v) * barScale) + 0.5
      if (y < 4) continue
      ctx.beginPath()
      ctx.moveTo(YAXIS_W, y)
      ctx.lineTo(w, y)
      ctx.stroke()
    }

    const groupColors = new Map(groups.map(g => [g.id, g.color]))
    const defaultBarColor = themeVars.accent

    if (!curveMode) {
      for (const [bucketStart, segs] of byStart) {
        // bucket_start is calendar-aligned from SQL; compute actual period width for each bar
        const slotX = tsToX(bucketStart)
        const effectiveSlotW = tsToX(bucketEndMs(bucketStart, zoomLevel)) - slotX
        const barW  = Math.max(2, effectiveSlotW * BAR_FILL)
        const barOX = (effectiveSlotW - barW) / 2

        if (slotX + effectiveSlotW < YAXIS_W || slotX > w) continue
        const x = slotX + barOX

        const total     = segs.reduce((s, sg) => s + sg.count, 0)
        const totalBarH = Math.max(2, tf(total) * barScale)

        if (selectedPeriod && bucketStart >= selectedPeriod[0] && bucketStart < selectedPeriod[1]) {
          ctx.fillStyle = 'rgba(245,158,11,0.10)'
          ctx.fillRect(Math.floor(slotX), 0, Math.ceil(effectiveSlotW), chartH)
        }

        let yBase = barsH
        for (const seg of segs) {
          const color = seg.group_id !== null ? (groupColors.get(seg.group_id) ?? defaultBarColor) : defaultBarColor
          const segH  = (seg.count / total) * totalBarH
          ctx.fillStyle = color
          ctx.fillRect(Math.floor(x), Math.floor(yBase - segH), Math.ceil(barW), Math.ceil(segH) + 1)
          yBase -= segH
        }
      }
    } else {
      // Smooth curve mode — quadratic-bezier midpoint spline through bucket centroids
      const sorted = [...byStart.entries()].sort(([a], [b]) => a - b)
      const pts = sorted.map(([bs, segs]) => {
        const total = segs.reduce((s, sg) => s + sg.count, 0)
        const cx = tsToX((bs + bucketEndMs(bs, zoomLevel)) / 2)
        return { x: cx, y: barsH - Math.max(2, tf(total) * barScale) }
      })

      if (pts.length > 0) {
        const color = defaultBarColor

        const drawSpline = (close: boolean) => {
          ctx.moveTo(pts[0].x, close ? barsH : pts[0].y)
          if (close) ctx.lineTo(pts[0].x, pts[0].y)
          for (let i = 1; i < pts.length - 1; i++) {
            const mx = (pts[i].x + pts[i + 1].x) / 2
            const my = (pts[i].y + pts[i + 1].y) / 2
            // tension=1: control pt at data point (max curve); tension=0: control pt at landing (straight line)
            const cpx = mx + curveTension * (pts[i].x - mx)
            const cpy = my + curveTension * (pts[i].y - my)
            ctx.quadraticCurveTo(cpx, cpy, mx, my)
          }
          ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y)
          if (close) {
            ctx.lineTo(pts[pts.length - 1].x, barsH)
            ctx.closePath()
          }
        }

        // Filled area
        ctx.beginPath()
        drawSpline(true)
        ctx.globalAlpha = 0.18
        ctx.fillStyle = color
        ctx.fill()
        ctx.globalAlpha = 1

        // Stroke
        ctx.beginPath()
        drawSpline(false)
        ctx.strokeStyle = color
        ctx.lineWidth = 2
        ctx.lineJoin = 'round'
        ctx.lineCap = 'round'
        ctx.stroke()
      }
    }

    // Listening-density ribbon — translucent overlay, independently scaled to its own max
    // so it stays legible whether the entry bars for that period are tall or short.
    if (spotifyPanelOpen && listeningBuckets.length > 0) {
      let maxMs = 1
      for (const b of listeningBuckets) if (b.ms_played > maxMs) maxMs = b.ms_played
      const sorted = [...listeningBuckets].sort((a, b) => a.bucket_start - b.bucket_start)
      const ribbonPts = sorted.map(b => ({
        x: tsToX((b.bucket_start + bucketEndMs(b.bucket_start, zoomLevel)) / 2),
        y: barsH - (b.ms_played / maxMs) * barsH * 0.9,
      }))

      if (ribbonPts.length > 0) {
        const drawRibbonSpline = (close: boolean) => {
          ctx.moveTo(ribbonPts[0].x, close ? barsH : ribbonPts[0].y)
          if (close) ctx.lineTo(ribbonPts[0].x, ribbonPts[0].y)
          for (let i = 1; i < ribbonPts.length - 1; i++) {
            const mx = (ribbonPts[i].x + ribbonPts[i + 1].x) / 2
            const my = (ribbonPts[i].y + ribbonPts[i + 1].y) / 2
            ctx.quadraticCurveTo(ribbonPts[i].x, ribbonPts[i].y, mx, my)
          }
          const last = ribbonPts[ribbonPts.length - 1]
          ctx.lineTo(last.x, last.y)
          if (close) {
            ctx.lineTo(last.x, barsH)
            ctx.closePath()
          }
        }

        ctx.beginPath()
        drawRibbonSpline(true)
        ctx.globalAlpha = 0.18
        ctx.fillStyle = '#1DB954'
        ctx.fill()
        ctx.globalAlpha = 1

        ctx.beginPath()
        drawRibbonSpline(false)
        ctx.strokeStyle = '#1DB954'
        ctx.lineWidth = 1.5
        ctx.lineJoin = 'round'
        ctx.lineCap = 'round'
        ctx.globalAlpha = 0.75
        ctx.stroke()
        ctx.globalAlpha = 1
      }
    }

    // Life-event lanes (between the bars and the group band)
    for (const { ev, lane } of eventLanes.placed) {
      const x1 = tsToX(ev.date_from)
      const x2 = tsToX(ev.date_to ?? Date.now())
      const bx = Math.max(YAXIS_W, Math.floor(x1))
      const bw = Math.min(w, Math.ceil(x2)) - bx
      if (bw <= 0) continue
      const by = barsH + 1 + lane * EVENT_LANE_H
      ctx.fillStyle = ev.color
      ctx.fillRect(bx, by, bw, EVENT_LANE_H - 2)
      if (bw > 36) {
        ctx.save()
        ctx.beginPath()
        ctx.rect(bx + 1, by, bw - 2, EVENT_LANE_H - 2)
        ctx.clip()
        ctx.fillStyle = '#fff'
        ctx.font = 'bold 9px system-ui, sans-serif'
        ctx.textBaseline = 'middle'
        ctx.textAlign = 'left'
        ctx.fillText(ev.title, bx + 4, by + (EVENT_LANE_H - 2) / 2)
        ctx.restore()
      }
    }

    // Date-range group bands (bottom row, just above the axis)
    const groupBandY = chartH - BAND_H
    const dateRangeGroups = groups.filter(g => g.date_from != null && g.date_to != null)
    for (const g of dateRangeGroups) {
      const x1 = tsToX(g.date_from!)
      const x2 = tsToX(g.date_to!)
      const bx = Math.max(YAXIS_W, Math.floor(x1))
      const bw = Math.min(w, Math.ceil(x2)) - bx
      if (bw <= 0) continue
      ctx.fillStyle = g.color
      ctx.fillRect(bx, groupBandY + 1, bw, BAND_H - 2)
      if (bw > 36) {
        ctx.save()
        ctx.beginPath()
        ctx.rect(bx + 1, groupBandY + 1, bw - 2, BAND_H - 2)
        ctx.clip()
        ctx.fillStyle = '#fff'
        ctx.font = 'bold 9px system-ui, sans-serif'
        ctx.textBaseline = 'middle'
        ctx.textAlign = 'left'
        ctx.fillText(g.name, bx + 4, groupBandY + BAND_H / 2)
        ctx.restore()
      }
    }

    if (byStart.size === 0) {
      ctx.fillStyle = themeVars.text4
      ctx.font = '13px system-ui, sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      const msg = dataExtent
        ? 'No entries in this time window'
        : 'No entries yet — import files or add a journal entry to get started'
      ctx.fillText(msg, YAXIS_W + chartW / 2, barsH / 2)
    }

    ctx.strokeStyle = themeVars.canvasAxis
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(YAXIS_W, chartH + 0.5)
    ctx.lineTo(w, chartH + 0.5)
    ctx.stroke()

    const { iv, fmt } = TICK_CONFIG[zoomLevel]
    const ticks = iv.range(new Date(from), new Date(to))
    ctx.font = '11px system-ui, -apple-system, sans-serif'
    ctx.textBaseline = 'bottom'
    for (const tick of ticks) {
      // Center the tick label under its bar (midpoint of the calendar period)
      let tickMs: number
      if (zoomLevel === 'year') {
        tickMs = (tick.getTime() + new Date(tick.getFullYear() + 1, 0, 1).getTime()) / 2
      } else if (zoomLevel === 'month') {
        tickMs = (tick.getTime() + new Date(tick.getFullYear(), tick.getMonth() + 1, 1).getTime()) / 2
      } else {
        // Center the day label under its bar
        tickMs = tick.getTime() + MS_DAY / 2
      }
      const x = tsToX(tickMs)
      if (x < YAXIS_W + 2 || x > w - 2) continue
      ctx.fillStyle = themeVars.canvasTick
      ctx.fillRect(Math.round(x), chartH + 1, 1, 5)
      ctx.fillStyle = themeVars.canvasLabel
      ctx.textAlign = x < YAXIS_W + 30 ? 'left' : x > w - 30 ? 'right' : 'center'
      ctx.fillText(fmt(tick), x, h - 3)
    }

    // Y axis: paint over left margin, draw labels and border
    ctx.fillStyle = themeVars.canvasBg
    ctx.fillRect(0, 0, YAXIS_W - 1, h)
    ctx.fillStyle = themeVars.canvasLabel
    ctx.font = '10px system-ui, sans-serif'
    ctx.textAlign = 'right'
    ctx.textBaseline = 'middle'
    for (const v of yTicks) {
      const y = barsH - tf(v) * barScale
      if (y < 4) continue
      ctx.fillText(String(v), YAXIS_W - 5, y)
    }
    ctx.strokeStyle = themeVars.canvasAxis
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(YAXIS_W - 0.5, 0)
    ctx.lineTo(YAXIS_W - 0.5, chartH)
    ctx.stroke()
  }, [visibleRange, bucketSegments, groups, selectedPeriod, size, zoomLevel, dateRangeSelection, dataExtent, themeVars, curveMode, curveTension, barScaleMode, eventLanes, eventBandH, spotifyPanelOpen, listeningBuckets])

  // Month/day levels show a fixed window: step it one year/month (wheel, swipe)
  const stepPeriod = useCallback((dir: 1 | -1) => {
    if (zoomRef.current === 'month') {
      const [from, to] = rangeRef.current
      const newYear = new Date((from + to) / 2).getFullYear() + dir
      setSelectedYear(newYear)
      setVisibleRange([new Date(newYear, 0, 1).getTime(), new Date(newYear + 1, 0, 1).getTime()])
    } else if (zoomRef.current === 'day') {
      const [from] = rangeRef.current
      const newMonthStart = addMonths(monthStartMs(from), dir)
      setSelectedMonthStart(newMonthStart)
      setVisibleRange([newMonthStart, addMonths(newMonthStart, 1)])
    }
  }, [setVisibleRange, setSelectedYear, setSelectedMonthStart])

  // Wheel → pan
  const handleWheel = useCallback((e: WheelEvent) => {
    e.preventDefault()
    if (zoomRef.current === 'month' || zoomRef.current === 'day') {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) stepPeriod(e.deltaY > 0 ? 1 : -1)
      return
    }
    const [from, to] = rangeRef.current
    const width = to - from
    const shift = (e.deltaY > 0 ? 1 : -1) * width * 0.2
    let newFrom = from + shift
    let newTo   = newFrom + width
    const ext = extentRef.current
    if (ext) {
      const [lo, hi] = yearViewRange(ext)
      if (width >= hi - lo) return  // whole extent already visible; nothing to pan
      if (newFrom < lo) { newFrom = lo; newTo = newFrom + width }
      if (newTo   > hi) { newTo = hi;   newFrom = newTo - width }
    }
    setVisibleRange([newFrom, newTo])
  }, [setVisibleRange, stepPeriod])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    canvas.addEventListener('wheel', handleWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', handleWheel)
  }, [handleWheel])

  // Global pointerup for range select finalization
  useEffect(() => {
    if (!rangeSelectMode) return
    const onUp = () => {
      if (selAnchorRef.current === null) return
      const sel = dateRangeSelRef.current
      if (sel && sel[1] - sel[0] > 60_000) {
        setPendingDateRange(sel)
      }
      selAnchorRef.current = null
      setDateRangeSelection(null)
    }
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => { window.removeEventListener('pointerup', onUp); window.removeEventListener('pointercancel', onUp) }
  }, [rangeSelectMode, setPendingDateRange, setDateRangeSelection])

  // Escape: exit range select mode
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && rangeSelectMode) {
        setRangeSelectMode(false)
        setDateRangeSelection(null)
        selAnchorRef.current = null
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [rangeSelectMode, setRangeSelectMode, setDateRangeSelection])

  const setYearRange = useCallback((year: number) => {
    const from = new Date(year, 0, 1).getTime()
    const to   = new Date(year + 1, 0, 1).getTime()
    setSelectedYear(year)
    setVisibleRange([from, to])
    setSelectedPeriod(null)  // scope changed — unpin any clicked day so the file browser follows
  }, [setVisibleRange, setSelectedPeriod])

  const setMonthRange = useCallback((ts: number) => {
    const monthStart = monthStartMs(ts)
    setSelectedMonthStart(monthStart)
    setVisibleRange([monthStart, addMonths(monthStart, 1)])
    setSelectedPeriod(null)  // scope changed — unpin any clicked day so the file browser follows
  }, [setVisibleRange, setSelectedPeriod])

  // ── Pointer input (mouse, touch, pen share one path) ──────────────────────
  // Year level: drag pans freely. Month/day levels have fixed windows, so a
  // horizontal swipe steps to the previous/next year/month instead (the same
  // thing the wheel does). Two-finger pinch moves between zoom levels.
  // A press that never travels past TAP_SLOP is a tap/click: drill down.
  const drag = useRef<{ startX: number; fromMs: number; toMs: number; moved: boolean } | null>(null)
  const [grabbing, setGrabbing] = useState(false)
  const pointers = useRef<Map<number, { x: number; y: number }>>(new Map())
  const pinch = useRef<{ startDist: number; fired: boolean } | null>(null)
  // Set once a pinch starts; swallows the tap/swipe of the finger(s) still down
  // until every pointer is lifted.
  const gestureConsumed = useRef(false)
  // handleLevelChange is declared further down; read it through a ref.
  const levelChangeRef = useRef<(level: ZoomLevel) => void>(() => {})

  // Hovered bucket or event band for the tooltip (cursor position is relative
  // to the canvas container); groupId is set when the cursor is over a group's
  // stacked segment, eventId when it's over a life-event lane
  const [hover, setHover] = useState<{ x: number; y: number; bucketStart?: number; groupId?: number; eventId?: number } | null>(null)

  const tsAtClientX = useCallback((clientX: number): number | null => {
    const canvas = canvasRef.current
    if (!canvas) return null
    const rect = canvas.getBoundingClientRect()
    const [from, to] = rangeRef.current
    return from + ((clientX - rect.left - YAXIS_W) / (rect.width - YAXIS_W)) * (to - from)
  }, [])

  const rangeSelectTs = useCallback((clientX: number): number | null => {
    const canvas = canvasRef.current
    if (!canvas) return null
    const rect = canvas.getBoundingClientRect()
    const [from, to] = rangeRef.current
    return from + ((clientX - rect.left) / rect.width) * (to - from)
  }, [])

  // Hover: find the bucket whose bar contains the cursor (same geometry as the draw code)
  const updateHover = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const cx = clientX - rect.left
    const cy = clientY - rect.top

    const hitEvent = eventAt(cx, cy, rect)
    if (hitEvent) {
      setHover({ x: cx, y: cy, eventId: hitEvent.id })
      return
    }

    const chartW = rect.width - YAXIS_W
    const barsBottom = rect.height - AXIS_H - BAND_H - eventBandH
    let found: { bucketStart: number; groupId?: number } | null = null
    if (cx >= YAXIS_W && cy <= barsBottom) {
      const [from, to] = rangeRef.current
      const tsToX = (ts: number) => YAXIS_W + ((ts - from) / (to - from)) * chartW

      let maxCount = 1
      for (const segs of bucketSegments.values()) {
        const t = segs.reduce((s, sg) => s + sg.count, 0)
        if (t > maxCount) maxCount = t
      }
      const { tf, barScale } = barAxis(maxCount, barScaleMode, barsBottom)

      for (const [bucketStart, segs] of bucketSegments) {
        const total = segs.reduce((s, sg) => s + sg.count, 0)
        const slotX = tsToX(bucketStart)
        const slotW = tsToX(bucketEndMs(bucketStart, zoomLevel)) - slotX
        const barW  = curveMode ? slotW : Math.max(2, slotW * BAR_FILL)
        const barX  = curveMode ? slotX : slotX + (slotW - barW) / 2
        const barH  = Math.max(2, tf(total) * barScale)
        if (cx >= barX && cx < barX + barW && cy >= barsBottom - barH) {
          found = { bucketStart }
          if (!curveMode) {
            // Walk the stack bottom-up to find which segment the cursor is in
            let yBase = barsBottom
            for (const seg of segs) {
              const segH = (seg.count / total) * barH
              if (cy >= yBase - segH) {
                if (seg.group_id !== null) found.groupId = seg.group_id
                break
              }
              yBase -= segH
            }
          }
          break
        }
      }
    }
    setHover(found !== null ? { x: cx, y: cy, ...found } : null)
  }, [bucketSegments, zoomLevel, curveMode, barScaleMode, eventAt, eventBandH])

  // Tap / click: drill down, open an event, or pin a day
  const handleTap = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const cx   = clientX - rect.left
    if (cx < YAXIS_W) return

    // Tapping an event band opens the panel with that event expanded
    const hitEvent = eventAt(cx, clientY - rect.top, rect)
    if (hitEvent) {
      setEventsPanelOpen(true)
      setFocusedEventId(hitEvent.id)
      return
    }

    const ts    = tsAtClientX(clientX)!
    const level = zoomRef.current

    // Only drill into periods that actually have a bar (bucket_start is calendar-aligned from SQL)
    const cd = new Date(ts)
    const bucketStart =
      level === 'year'  ? new Date(cd.getFullYear(), 0, 1).getTime() :
      level === 'month' ? new Date(cd.getFullYear(), cd.getMonth(), 1).getTime() :
                          new Date(cd.getFullYear(), cd.getMonth(), cd.getDate()).getTime()
    if (!histogramBuckets.some(b => b.bucket_start === bucketStart && b.count > 0)) {
      setSelectedPeriod(null)  // tapping empty graph space unpins the highlighted day
      return
    }

    if (level === 'day') {
      // Snap to the local calendar day (SQL buckets by local date)
      const dayStart = new Date(cd.getFullYear(), cd.getMonth(), cd.getDate()).getTime()
      const dayEnd   = new Date(cd.getFullYear(), cd.getMonth(), cd.getDate() + 1).getTime()
      setSelectedPeriod([dayStart, dayEnd])
      return
    }

    const next = NEXT_LEVEL[level]
    if (next === 'month') {
      // year → show the 12 months of the tapped year
      setYearRange(cd.getFullYear())
      setZoomLevel('month')
      return
    }
    if (next === 'day') {
      // month → show every day of the tapped month
      setMonthRange(ts)
      setZoomLevel('day')
    }
  }, [eventAt, tsAtClientX, histogramBuckets, setSelectedPeriod, setYearRange, setMonthRange, setZoomLevel, setEventsPanelOpen, setFocusedEventId])

  // Pinch: spread fingers → zoom into the period under the pinch centre;
  // squeeze → back out one level. One step per pinch.
  const pinchZoom = useCallback((direction: 'in' | 'out', centerClientX: number) => {
    const level = zoomRef.current
    if (direction === 'out') {
      if (level === 'day') levelChangeRef.current('month')
      else if (level === 'month') levelChangeRef.current('year')
      return
    }
    const ts = tsAtClientX(centerClientX)
    if (ts == null) return
    if (level === 'year') {
      setYearRange(new Date(ts).getFullYear())
      setZoomLevel('month')
    } else if (level === 'month') {
      setMonthRange(ts)
      setZoomLevel('day')
    }
  }, [tsAtClientX, setYearRange, setMonthRange, setZoomLevel])

  const TAP_SLOP = 6       // px a press may wander and still count as a tap
  const SWIPE_MIN = 50     // px of horizontal travel to step year/month
  const PINCH_STEP = 1.35  // distance ratio (or its inverse) that triggers a level change

  const pinchDistance = () => {
    const [a, b] = [...pointers.current.values()]
    return Math.hypot(a.x - b.x, a.y - b.y)
  }

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    // Keep receiving moves/up even if the finger or cursor leaves the canvas
    e.currentTarget.setPointerCapture(e.pointerId)
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })

    if (pointers.current.size === 2 && !rangeSelectMode) {
      // Second finger down: this is a pinch, not a pan/tap. Put the view back
      // where the first finger's drag started so the pinch centre is stable.
      const d = drag.current
      if (d?.moved && zoomRef.current === 'year') setVisibleRange([d.fromMs, d.toMs])
      drag.current = null
      setGrabbing(false)
      setHover(null)
      pinch.current = { startDist: pinchDistance(), fired: false }
      gestureConsumed.current = true
      return
    }
    if (pointers.current.size > 1) return

    gestureConsumed.current = false
    if (rangeSelectMode) {
      const ts = rangeSelectTs(e.clientX)
      if (ts == null) return
      selAnchorRef.current = ts
      setDateRangeSelection([ts, ts])
    } else {
      const [from, to] = rangeRef.current
      drag.current = { startX: e.clientX, fromMs: from, toMs: to, moved: false }
    }
  }, [rangeSelectMode, rangeSelectTs, setDateRangeSelection, setVisibleRange])

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })

    if (rangeSelectMode) {
      setHover(null)
      if (selAnchorRef.current === null || pointers.current.size > 1) return
      const ts = rangeSelectTs(e.clientX)
      if (ts == null) return
      const anchor = selAnchorRef.current
      setDateRangeSelection([Math.min(anchor, ts), Math.max(anchor, ts)])
      return
    }

    const p = pinch.current
    if (p && pointers.current.size === 2) {
      if (p.fired || p.startDist <= 0) return
      const ratio = pinchDistance() / p.startDist
      if (ratio >= PINCH_STEP || ratio <= 1 / PINCH_STEP) {
        p.fired = true
        const [a, b] = [...pointers.current.values()]
        pinchZoom(ratio > 1 ? 'in' : 'out', (a.x + b.x) / 2)
      }
      return
    }

    const d = drag.current
    if (d) {
      const dx = e.clientX - d.startX
      if (Math.abs(dx) > TAP_SLOP) { d.moved = true; setGrabbing(true) }
      if (d.moved) {
        setHover(null)
        // Month/day windows are fixed; the swipe is resolved on release
        if (zoomRef.current === 'year') {
          const canvas = canvasRef.current
          if (!canvas) return
          const shift = -(dx / canvas.getBoundingClientRect().width) * (d.toMs - d.fromMs)
          setVisibleRange([d.fromMs + shift, d.toMs + shift])
        }
        return
      }
    }

    // Tooltips follow a hovering cursor/pen only; a finger has no hover, and a
    // tap drills straight in.
    if (e.pointerType !== 'touch') updateHover(e.clientX, e.clientY)
  }, [rangeSelectMode, rangeSelectTs, setDateRangeSelection, setVisibleRange, pinchZoom, updateHover])

  const endPointer = useCallback((e: React.PointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
    if (!pointers.current.delete(e.pointerId)) return
    if (pointers.current.size < 2) pinch.current = null
    if (rangeSelectMode) return  // finalized by the window-level pointerup effect

    const d = drag.current
    drag.current = null
    setGrabbing(false)
    if (cancelled || !d || gestureConsumed.current) return

    if (!d.moved) {
      handleTap(e.clientX, e.clientY)
      return
    }
    const level = zoomRef.current
    const dx = e.clientX - d.startX
    if ((level === 'month' || level === 'day') && Math.abs(dx) >= SWIPE_MIN) {
      // Swiping left drags later time into view → next period
      stepPeriod(dx < 0 ? 1 : -1)
    }
  }, [rangeSelectMode, handleTap, stepPeriod])

  const onPointerUp = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => endPointer(e, false), [endPointer])
  const onPointerCancel = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => endPointer(e, true), [endPointer])

  const onPointerLeave = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    // With pointer capture, leave only fires for a free-hovering cursor (or on release)
    if (pointers.current.size === 0 || e.pointerType !== 'touch') setHover(null)
  }, [])

  // Zoom level tab click
  const handleLevelChange = useCallback((level: ZoomLevel) => {
    const ext = extentRef.current
    if (level === 'year') {
      // Always re-fit to full data extent when clicking Year
      if (ext) setVisibleRange(yearViewRange(ext))
      setZoomLevel('year')
      setSelectedPeriod(null)
      return
    }
    if (level === 'month') {
      const [from, to] = rangeRef.current
      const year = new Date((from + to) / 2).getFullYear()
      setYearRange(year)
      setZoomLevel('month')
      return
    }
    if (level === 'day') {
      const [from, to] = rangeRef.current
      setMonthRange((from + to) / 2)
      setZoomLevel('day')
      return
    }
    if (level === zoomRef.current) return
    const [from, to] = rangeRef.current
    const center = (from + to) / 2
    let newFrom = center - WINDOW_MS[level] / 2
    let newTo   = newFrom + WINDOW_MS[level]
    if (ext) {
      const pad = (ext[1] - ext[0]) * 0.04
      if (newFrom < ext[0] - pad) { newFrom = ext[0] - pad; newTo = newFrom + WINDOW_MS[level] }
      if (newTo   > ext[1] + pad) { newTo = ext[1] + pad;   newFrom = newTo - WINDOW_MS[level] }
    }
    setVisibleRange([newFrom, newTo])
    setZoomLevel(level)
  }, [setVisibleRange, setZoomLevel, setYearRange, setMonthRange, setSelectedPeriod])
  levelChangeRef.current = handleLevelChange

  const panLeft = useCallback(() => {
    if (zoomRef.current === 'month') {
      const [from, to] = rangeRef.current
      setYearRange(new Date((from + to) / 2).getFullYear() - 1)
      return
    }
    if (zoomRef.current === 'day') {
      const [from] = rangeRef.current
      setMonthRange(addMonths(monthStartMs(from), -1))
      return
    }
    const [from, to] = rangeRef.current
    const w = to - from
    const shift = w * 0.5
    const ext = extentRef.current
    let newFrom = from - shift
    if (ext) {
      const [lo, hi] = yearViewRange(ext)
      if (w >= hi - lo) return
      newFrom = Math.max(newFrom, lo)
    }
    setVisibleRange([newFrom, newFrom + w])
  }, [setVisibleRange, setYearRange, setMonthRange])

  const panRight = useCallback(() => {
    if (zoomRef.current === 'month') {
      const [from, to] = rangeRef.current
      setYearRange(new Date((from + to) / 2).getFullYear() + 1)
      return
    }
    if (zoomRef.current === 'day') {
      const [from] = rangeRef.current
      setMonthRange(addMonths(monthStartMs(from), 1))
      return
    }
    const [from, to] = rangeRef.current
    const w = to - from
    const shift = w * 0.5
    const ext = extentRef.current
    let newTo = to + shift
    if (ext) {
      const [lo, hi] = yearViewRange(ext)
      if (w >= hi - lo) return
      newTo = Math.min(newTo, hi)
    }
    setVisibleRange([newTo - w, newTo])
  }, [setVisibleRange, setYearRange, setMonthRange])

  // Total and per-type counts for the hovered bucket, plus details of the
  // group whose stacked segment is under the cursor (if any)
  const hoverEvent = useMemo(
    () => hover?.eventId != null ? events.find(e => e.id === hover.eventId) ?? null : null,
    [hover, events]
  )

  const hoverInfo = useMemo(() => {
    if (!hover || hover.bucketStart === undefined) return null
    let total = 0
    let groupCount = 0
    const typeCounts = new Map<string, number>()
    for (const b of histogramBuckets) {
      if (b.bucket_start !== hover.bucketStart) continue
      total += b.count
      typeCounts.set(b.type, (typeCounts.get(b.type) ?? 0) + b.count)
      if (hover.groupId !== undefined && b.group_id === hover.groupId) groupCount += b.count
    }
    if (total === 0) return null
    const group = hover.groupId !== undefined
      ? groups.find(g => g.id === hover.groupId) ?? null
      : null
    return { total, types: [...typeCounts.entries()].sort((a, b) => b[1] - a[1]), group, groupCount }
  }, [hover, histogramBuckets, groups])

  const btnStyle = (active: boolean): React.CSSProperties => ({
    background: active ? 'var(--text)' : 'none',
    color: active ? 'var(--bg-app)' : 'var(--text-2)',
    border: active ? 'none' : '1px solid var(--border)',
    borderRadius: 5, padding: '3px 11px',
    fontSize: 12, cursor: 'pointer',
    fontWeight: active ? 600 : 400,
  })

  const navBtnStyle: React.CSSProperties = {
    background: 'none', border: '1px solid var(--border)',
    borderRadius: 5, padding: '3px 10px',
    fontSize: 13, cursor: 'pointer', color: 'var(--text-2)',
  }

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* Zoom level strip */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 3,
        flexWrap: 'wrap', rowGap: 4,
        padding: '5px 12px', borderBottom: '1px solid var(--border-light)',
        background: 'var(--bg-muted)', flexShrink: 0,
      }}>
        {(['year', 'month', 'day'] as ZoomLevel[]).map(level => (
          <button key={level} onClick={() => handleLevelChange(level)} style={btnStyle(zoomLevel === level)}>
            {LEVEL_LABELS[level]}
          </button>
        ))}
        <div style={{ width: 1, height: 18, background: 'var(--border)', margin: '0 6px', flexShrink: 0 }} />
        <button onClick={() => setCurveMode(false)} style={btnStyle(!curveMode)} title="Bar chart">▬ Bars</button>
        <button onClick={() => setCurveMode(true)}  style={btnStyle(curveMode)}  title="Smooth curve">∿ Curve</button>
        <span style={{ fontSize: 11, color: 'var(--text-4)', marginLeft: 6 }}>
          {rangeSelectMode
            ? 'drag to select a date range'
            : zoomLevel === 'day' ? 'click bar to view entries' : 'click bar to zoom in'}
        </span>
        <div style={{ flex: 1 }} />
        <button
          onClick={() => {
            if (fileBrowserOpen || selectedPeriod !== null) {
              setFileBrowserOpen(false)
              setSelectedPeriod(null)
            } else {
              setFileBrowserOpen(true)
            }
          }}
          style={{ ...btnStyle(fileBrowserOpen || selectedPeriod !== null), marginRight: 6 }}
          title="Show the files within the current view"
        >
          ☰ Files
        </button>
        <button
          onClick={() => {
            setSpotifyPanelOpen(!spotifyPanelOpen)
            if (!spotifyPanelOpen) setEventsPanelOpen(false)
          }}
          style={{ ...btnStyle(spotifyPanelOpen), marginRight: 6 }}
          title="Show top artists for the current view"
        >
          ♫ Spotify
        </button>
        <button
          onClick={() => setGroupSidebarOpen(!groupSidebarOpen)}
          style={{ ...btnStyle(groupSidebarOpen), marginRight: 6 }}
          title="Show the groups sidebar"
        >
          ◧ Groups
        </button>
        <button
          onClick={() => {
            setEventsPanelOpen(!eventsPanelOpen)
            if (!eventsPanelOpen) setSpotifyPanelOpen(false)
          }}
          style={{ ...btnStyle(eventsPanelOpen), marginRight: 6 }}
          title="Show life events for the current view"
        >
          ◨ Events
        </button>
        <button
          onClick={() => {
            if (rangeSelectMode) {
              setRangeSelectMode(false)
              setDateRangeSelection(null)
              selAnchorRef.current = null
            } else {
              setRangeSelectMode(true)
            }
          }}
          style={{
            background: rangeSelectMode ? '#6366f1' : 'none',
            color: rangeSelectMode ? '#fff' : '#6366f1',
            border: '1px solid #6366f1',
            borderRadius: 5, padding: '3px 11px',
            fontSize: 12, cursor: 'pointer', fontWeight: 600,
            marginRight: 6,
          }}
        >
          {rangeSelectMode ? '✕ Cancel' : '⊞ Select Range'}
        </button>
        <button onClick={panLeft}  style={navBtnStyle} title="Pan earlier" aria-label="Pan earlier">←</button>
        <button onClick={panRight} style={{ ...navBtnStyle, marginLeft: 3 }} title="Pan later" aria-label="Pan later">→</button>
      </div>

      {/* Month navigator (day view only) */}
      {zoomLevel === 'day' && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12,
          padding: '4px 12px', borderBottom: '1px solid var(--border-light)',
          background: 'var(--bg-muted)', flexShrink: 0,
        }}>
          <button
            onClick={() => setMonthRange(addMonths(selectedMonthStart, -1))}
            style={{ background: 'none', border: '1px solid var(--border)', borderRadius: 5, padding: '2px 10px', fontSize: 13, cursor: 'pointer', color: 'var(--text-2)' }}
            title="Previous month" aria-label="Previous month"
          >←</button>
          <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)', minWidth: 160, textAlign: 'center' }}>
            {new Date(selectedMonthStart).toLocaleString('en-US', { month: 'long', year: 'numeric' })}
          </span>
          <button
            onClick={() => setMonthRange(addMonths(selectedMonthStart, 1))}
            style={{ background: 'none', border: '1px solid var(--border)', borderRadius: 5, padding: '2px 10px', fontSize: 13, cursor: 'pointer', color: 'var(--text-2)' }}
            title="Next month" aria-label="Next month"
          >→</button>
        </div>
      )}

      {/* Year navigator (month view only) */}
      {zoomLevel === 'month' && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12,
          padding: '4px 12px', borderBottom: '1px solid var(--border-light)',
          background: 'var(--bg-muted)', flexShrink: 0,
        }}>
          <button
            onClick={() => setYearRange(selectedYear - 1)}
            style={{ background: 'none', border: '1px solid var(--border)', borderRadius: 5, padding: '2px 10px', fontSize: 13, cursor: 'pointer', color: 'var(--text-2)' }}
            title="Previous year" aria-label="Previous year"
          >←</button>
          <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)', minWidth: 48, textAlign: 'center' }}>
            {selectedYear}
          </span>
          <button
            onClick={() => setYearRange(selectedYear + 1)}
            style={{ background: 'none', border: '1px solid var(--border)', borderRadius: 5, padding: '2px 10px', fontSize: 13, cursor: 'pointer', color: 'var(--text-2)' }}
            title="Next year" aria-label="Next year"
          >→</button>
        </div>
      )}

      {/* Canvas */}
      <div ref={containerRef} style={{ flex: 1, position: 'relative', overflow: 'hidden' }}>
        <canvas
          ref={canvasRef}
          style={{
            display: 'block', width: '100%', height: '100%',
            cursor: rangeSelectMode ? 'crosshair' : (grabbing ? 'grabbing' : 'default'),
            // Gestures are ours: stop the browser panning/zooming the page instead
            touchAction: 'none',
          }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onPointerLeave={onPointerLeave}
        />
        {hover && (hoverInfo || hoverEvent) && (
          <div style={{
            position: 'absolute',
            left: hover.x > size.w - 200 ? hover.x - 12 : hover.x + 12,
            top:  hover.y > size.h - 150 ? hover.y - 10 : hover.y + 14,
            transform: `${hover.x > size.w - 200 ? 'translateX(-100%)' : ''} ${hover.y > size.h - 150 ? 'translateY(-100%)' : ''}`,
            pointerEvents: 'none',
            background: 'var(--bg-app)',
            border: '1px solid var(--border)',
            borderRadius: 6,
            boxShadow: '0 2px 8px rgba(0,0,0,0.15)',
            padding: '6px 10px',
            fontSize: 12,
            lineHeight: 1.5,
            whiteSpace: 'nowrap',
            zIndex: 10,
          }}>
            {hoverEvent && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, color: 'var(--text)' }}>
                  <span style={{ width: 9, height: 9, borderRadius: 2, background: hoverEvent.color, flexShrink: 0 }} />
                  {hoverEvent.title}
                </div>
                <div style={{ color: 'var(--text-3)' }}>
                  {new Date(hoverEvent.date_from).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                  {' – '}
                  {hoverEvent.date_to != null
                    ? new Date(hoverEvent.date_to - MS_DAY / 2).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
                    : 'present'}
                </div>
                {hoverEvent.description && (
                  <div style={{ color: 'var(--text-3)', maxWidth: 240, whiteSpace: 'normal' }}>
                    {hoverEvent.description}
                  </div>
                )}
                <div style={{ color: 'var(--text-4)', marginTop: 2 }}>click for details</div>
              </>
            )}
            {hoverInfo && <div style={{ fontWeight: 600, color: 'var(--text)' }}>
              {HOVER_DATE_FMT[zoomLevel](hover.bucketStart!)}
            </div>}
            {hoverInfo && <div style={{ fontWeight: 600, color: 'var(--text)' }}>
              {hoverInfo.total} {hoverInfo.total === 1 ? 'file' : 'files'} total
            </div>}
            {hoverInfo?.types.map(([type, count]) => (
              <div key={type} style={{ color: 'var(--text-2)' }}>
                {count} {(TYPE_LABELS[type] ?? [type, type])[count === 1 ? 0 : 1]}
              </div>
            ))}
            {hoverInfo?.group && (
              <div style={{ borderTop: '1px solid var(--border-light)', marginTop: 5, paddingTop: 5 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, color: 'var(--text)' }}>
                  <span style={{ width: 9, height: 9, borderRadius: 2, background: hoverInfo.group.color, flexShrink: 0 }} />
                  {hoverInfo.group.name}
                </div>
                <div style={{ color: 'var(--text-2)' }}>
                  {hoverInfo.groupCount} of {hoverInfo.total} {hoverInfo.total === 1 ? 'file' : 'files'} in this group
                </div>
                {hoverInfo.group.date_from != null && hoverInfo.group.date_to != null && (
                  <div style={{ color: 'var(--text-3)' }}>
                    {new Date(hoverInfo.group.date_from).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                    {' – '}
                    {new Date(hoverInfo.group.date_to).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                  </div>
                )}
                {hoverInfo.group.description && (
                  <div style={{ color: 'var(--text-3)', maxWidth: 240, whiteSpace: 'normal' }}>
                    {hoverInfo.group.description}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {dataExtent && zoomLevel !== 'month' && zoomLevel !== 'day' && (
        <Scrollbar dataExtent={dataExtent} visibleRange={visibleRange} onPan={setVisibleRange} />
      )}
    </div>
  )
}
