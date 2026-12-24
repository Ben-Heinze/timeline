#!/usr/bin/env node
// Summarize one or more Playwright JSON runs plus the metrics/findings the
// assessment specs write to test-results/metrics/. Prints Markdown and writes
// a machine-readable summary.json next to the first run file.
//
//   node scripts/suite-summary.mjs <run1.json> [run2.json …] [--metrics <dir>]…
import fs from 'fs'
import path from 'path'

const args = process.argv.slice(2)
const runs = []
const metricDirs = []
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--metrics') metricDirs.push(args[++i])
  else runs.push(args[i])
}
if (!runs.length) { console.error('usage: suite-summary.mjs <run.json>… [--metrics dir]…'); process.exit(1) }
if (!metricDirs.length) metricDirs.push('test-results/metrics')

// ── Test outcomes ────────────────────────────────────────────────────────────
function flatten(suite, file, out) {
  for (const s of suite.suites ?? []) flatten(s, s.file ?? file, out)
  for (const spec of suite.specs ?? []) {
    for (const t of spec.tests ?? []) {
      const results = t.results ?? []
      const statuses = results.map(r => r.status)
      out.push({
        file: spec.file ?? file, title: [...(suite.title && suite.title !== spec.file ? [suite.title] : []), spec.title].join(' › '),
        outcome: t.status,            // expected | unexpected | flaky | skipped
        statuses, ms: results.reduce((s, r) => s + (r.duration ?? 0), 0),
        error: results.flatMap(r => r.errors ?? []).map(e => (e.message ?? '').split('\n')[0]).filter(Boolean)[0] ?? null,
      })
    }
  }
  return out
}
const runData = runs.map(p => {
  const j = JSON.parse(fs.readFileSync(p, 'utf8'))
  const tests = []
  for (const s of j.suites ?? []) flatten(s, s.file, tests)
  return { path: p, tests, stats: j.stats }
})

const key = t => `${t.file} › ${t.title}`
const byKey = new Map()
runData.forEach((r, i) => r.tests.forEach(t => {
  const k = key(t)
  if (!byKey.has(k)) byKey.set(k, { file: t.file, title: t.title, outcomes: [], ms: [], error: null })
  const e = byKey.get(k)
  e.outcomes[i] = t.outcome
  e.ms.push(t.ms)
  e.error ??= t.error
}))
const all = [...byKey.values()]
const passedEvery = all.filter(t => t.outcomes.every(o => o === 'expected'))
const failedEvery = all.filter(t => t.outcomes.every(o => o === 'unexpected'))
const skipped = all.filter(t => t.outcomes.every(o => o === 'skipped'))
// Flaky: retried-then-passed within a run, or different outcomes across runs
const flaky = all.filter(t => t.outcomes.includes('flaky') || (new Set(t.outcomes.filter(Boolean)).size > 1))

// ── Metrics & findings ───────────────────────────────────────────────────────
const metrics = {}
const findings = new Map()
for (const dir of metricDirs) {
  if (!fs.existsSync(dir)) continue
  for (const f of fs.readdirSync(dir)) {
    const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
    if (f.startsWith('findings-')) for (const x of data) findings.set(x.id, x)
    else (metrics[f.replace(/\.json$/, '')] ??= []).push(...data)
  }
}
const acc = metrics.accuracy?.filter(m => m.name === 'exact-match checks') ?? []
const accChecks = acc.reduce((s, m) => s + m.value, 0), accFail = acc.reduce((s, m) => s + (m.failures ?? 0), 0)

// ── Output ───────────────────────────────────────────────────────────────────
const pct = (a, b) => b ? `${((a / b) * 100).toFixed(1)}%` : 'n/a'
const fmt = m => m.stat ? `p50 ${m.stat.p50.toFixed(1)} · p95 ${m.stat.p95.toFixed(1)} · max ${m.stat.max.toFixed(1)}` : (m.value ?? 0).toFixed(m.unit === '%' ? 1 : m.value < 10 ? 2 : 0)
const status = m => m.budget == null ? '' : ((m.stat ? m.stat.p95 : m.value) < m.budget ? '✅' : '❌')
const L = []
L.push(`# Test suite summary`, '')
L.push(`Runs: ${runData.length} · tests: ${all.length} · passed every run: ${passedEvery.length} (${pct(passedEvery.length, all.length - skipped.length)}) · failed every run: ${failedEvery.length} · flaky: ${flaky.length} · skipped: ${skipped.length}`)
runData.forEach((r, i) => L.push(`- run ${i + 1}: ${r.stats.expected} passed, ${r.stats.unexpected} failed, ${r.stats.flaky} flaky, ${r.stats.skipped} skipped in ${(r.stats.duration / 1000).toFixed(0)}s`))
if (accChecks) L.push('', `Accuracy: ${accChecks - accFail}/${accChecks} exact-match checks (${pct(accChecks - accFail, accChecks)})`)
L.push('', '## Failures', '')
for (const t of all.filter(t => t.outcomes.includes('unexpected'))) L.push(`- **${t.file}** › ${t.title} — ${t.outcomes.join('/')}${t.error ? ` — \`${t.error.slice(0, 160)}\`` : ''}`)
if (flaky.length) { L.push('', '## Flaky', ''); for (const t of flaky) L.push(`- ${t.file} › ${t.title} — ${t.outcomes.join(' / ')}`) }
for (const [file, ms] of Object.entries(metrics)) {
  L.push('', `## Metrics: ${file}`, '', '| metric | value | unit | budget | |', '|---|---|---|---|---|')
  const seen = new Set()
  for (const m of ms) { if (seen.has(m.name)) continue; seen.add(m.name); L.push(`| ${m.name} | ${fmt(m)} | ${m.unit} | ${m.budget ?? ''} | ${status(m)} |`) }
}
L.push('', '## Findings', '')
const order = { high: 0, medium: 1, low: 2, info: 3 }
for (const f of [...findings.values()].sort((a, b) => order[a.severity] - order[b.severity])) L.push(`- **[${f.severity}] ${f.title}** — ${f.detail}`)
console.log(L.join('\n'))

fs.writeFileSync(path.join(path.dirname(runs[0]), 'summary.json'), JSON.stringify({
  runs: runData.map(r => ({ path: r.path, stats: r.stats })),
  tests: all, flaky, accuracy: { checks: accChecks, failures: accFail },
  metrics, findings: [...findings.values()],
}, null, 2))
