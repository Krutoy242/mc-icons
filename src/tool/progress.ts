/**
 * Dependency-free progress renderer built on top of the existing
 * `category()` / `log()` closure from {@link ./log.ts}. It reuses the same
 * `chalk` + `boxen` + `log-update` stack already in the project — no new deps.
 *
 * A progress line is a single boxed log region showing:
 *   - a right-aligned percentage (` 42%`)
 *   - a fixed-width block bar (filled vs empty)
 *   - a "running light" (бегущий огонёк): one brighter cell that advances on
 *     every real paint, so the user sees motion even when progress stalls
 *   - live numeric metadata rendered as colored `key=value` pairs
 *
 * Rendering is throttled: paints happen at most every {@link THROTTLE_MS} so a
 * tight insert loop cannot spam the terminal. `done()` always forces a final
 * paint and prints an elapsed-ms + rate/sec speed report.
 */
import { performance } from 'node:perf_hooks'
import chalk from 'chalk'
import logUpdate from 'log-update'

export type Meta = Record<string, string | number>

const BAR_WIDTH = 24
const THROTTLE_MS = 70

const FILLED = '█'
const EMPTY = '░'

const C_LABEL = '#1d728f'
const C_PCT = '#0f5066'
const C_FILL = '#0e7182'
const C_EMPTY = '#062838'
const C_LIGHT = '#0e7486' // base fill +~3% brightness: an almost-imperceptible running light
const C_VALUE = '#0e8257'

function renderMeta(meta: Meta): string {
  return Object.entries(meta)
    .map(([k, v]) => `${chalk.gray(k)}=${chalk.hex(C_VALUE)(String(v))}`)
    .join(' ')
}

/** Human-readable byte size, e.g. `33.4 MB`. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0)
    return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / 1024 ** exp
  return `${exp === 0 ? value : value.toFixed(1)} ${units[exp]}`
}

export interface ProgressBar {
  /** Advance by `n` (default 1) and optionally merge new live metadata. */
  tick: (n?: number, meta?: Meta) => void
  /** Jump to an absolute `current` value. */
  set: (current: number, meta?: Meta) => void
  /** Finalize: force a 100% paint, then print elapsed ms + processed + rate/sec. */
  done: (meta?: Meta) => void
}

export function progress(
  log: (...args: any[]) => void,
  total: number,
  opts: { label?: string } = {},
): ProgressBar {
  const label = opts.label ?? ''
  const start = performance.now()
  const head = label ? `${chalk.hex(C_LABEL)(label)} ` : ''

  let current = 0
  let lastPaint = 0
  let light = 0
  let meta: Meta = {}

  function paint(force: boolean): void {
    const now = performance.now()
    if (!force && now - lastPaint < THROTTLE_MS)
      return
    lastPaint = now

    // Advance the running light on every real paint (independent of progress).
    light = (light + 1) % BAR_WIDTH

    const ratio = total > 0 ? Math.min(1, current / total) : 1
    const filled = Math.round(ratio * BAR_WIDTH)

    let bar = ''
    for (let i = 0; i < BAR_WIDTH; i++) {
      const isFilled = i < filled
      if (i === light)
        bar += chalk.hex(C_LIGHT)(isFilled ? FILLED : '▒')
      else
        bar += isFilled ? chalk.hex(C_FILL)(FILLED) : chalk.hex(C_EMPTY)(EMPTY)
    }

    const pct = `${String(Math.floor(ratio * 100)).padStart(3)}%`
    const metaStr = renderMeta(meta)
    log(`${head}${chalk.hex(C_PCT)(pct)} ${bar}${metaStr ? ` ${metaStr}` : ''}`)
  }

  return {
    tick(n = 1, extra) {
      current += n
      if (extra)
        meta = { ...meta, ...extra }
      paint(false)
    },
    set(value, extra) {
      current = value
      if (extra)
        meta = { ...meta, ...extra }
      paint(false)
    },
    done(extra) {
      current = total
      if (extra)
        meta = { ...meta, ...extra }
      const elapsed = performance.now() - start
      const rate = current > 0 && elapsed > 0 ? Math.round(current / (elapsed / 1000)) : 0
      const metaStr = renderMeta(meta)
      log(
        `${head}${chalk.green('100%')} `
        + `${chalk.gray('done')} ${chalk.hex(C_VALUE)(String(current))} `
        + `${chalk.gray('in')} ${chalk.hex(C_FILL)(`${Math.round(elapsed)}ms`)} `
        + `${chalk.gray('(')}${chalk.hex(C_VALUE)(`${rate}/s`)}${chalk.gray(')')}`
        + `${metaStr ? ` ${metaStr}` : ''}`,
      )
      // Freeze this summary so following log regions render below it.
      logUpdate.done()
    },
  }
}

/** Per-stage speed report: `label took 1234ms key=value …` on the boxed logger. */
export function reportSpan(
  log: (...args: any[]) => void,
  label: string,
  ms: number,
  meta: Meta = {},
): void {
  const metaStr = renderMeta(meta)
  log(
    `${chalk.hex(C_LABEL)(label)} ${chalk.gray('took')} `
    + `${chalk.hex(C_FILL)(`${Math.round(ms)}ms`)}${metaStr ? ` ${metaStr}` : ''}`,
  )
}

/** Convenience wrapper around {@link reportSpan} taking a `performance.now()` start. */
export function reportStage(
  log: (...args: any[]) => void,
  label: string,
  startMs: number,
  meta: Meta = {},
): void {
  reportSpan(log, label, performance.now() - startMs, meta)
}
