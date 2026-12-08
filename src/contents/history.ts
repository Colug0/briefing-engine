import Type, { type Static } from 'typebox'
import { historyValues, lastOf } from '../engine/history.js'
import { localParts, parseClock, WEEKDAYS, type Weekday } from '../engine/time.js'
import type { ContentType, Ctx, DisplayValue } from '../engine/types.js'
import type { PathHistoryData, PathHistoryRow } from './data.js'
import { label as keyLabel } from './helpers.js'

/*
 * `enumNames` names the choices in the editor; `showWhen` shows a field only
 * for the given value of another field. Both are only read by the editor.
 */
const Schema = Type.Object({
  mode: Type.Enum(['at', 'daily'], {
    title: 'What to show',
    enumNames: ['At a time of day', 'One value per day'],
    default: 'at'
  }),
  paths: Type.Array(
    Type.Object({
      path: Type.String({ title: 'Signal K path', description: 'Below vessels.self, e.g. electrical.solar.dailyYield', minLength: 1 }),
      label: Type.Optional(Type.String({ title: 'Name in the briefing', description: 'e.g. House battery; empty: from the path' }))
    }),
    { title: 'Paths', description: 'Read from the History API, so the history provider must record them.', minItems: 1, default: [] }
  ),
  time: Type.String({ title: 'Time (ship time, HH:MM)', default: '23:59', pattern: '^\\d{1,2}:\\d{2}$' }),
  weekday: Type.Enum(['any', ...WEEKDAYS], {
    title: 'Weekday',
    description: 'The last time on this weekday; any: the last time on any day.',
    enumNames: ['any day', 'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
    showWhen: { mode: 'at' },
    default: 'any'
  }),
  days: Type.Integer({
    title: 'Days',
    description: 'How many days back, e.g. 7 or 31.',
    showWhen: { mode: 'daily' },
    default: 7,
    minimum: 2,
    maximum: 62
  }),
  lookbackMinutes: Type.Integer({
    title: 'Look back (minutes)',
    description: 'The value is the last one recorded in this span before the time.',
    default: 30,
    minimum: 1,
    maximum: 1440
  }),
  push: Type.Enum(['summary', 'all'], {
    title: 'Lines in push messages',
    enumNames: ['Summary: first, last, change, lowest and highest per path', 'One line per day'],
    showWhen: { mode: 'daily' },
    default: 'summary'
  })
})
type Config = Static<typeof Schema>

/**
 * The last `count` times the ship's clock showed `clock` (minutes since
 * midnight) up to `now`, oldest first. With a weekday, only times on that day.
 */
export function lastTimes(now: Date, offsetMin: number, clock: number, count: number, weekday: Weekday | 'any' = 'any'): Date[] {
  const l = localParts(now, offsetMin)
  let t = Date.UTC(l.year, l.month, l.day) + (clock - offsetMin) * 60_000
  const out: number[] = []
  // Step back a day at a time; a weekday is found within a week.
  for (let i = 0; out.length < count && i < count * 7 + 7; i++, t -= 86_400_000) {
    if (t > now.getTime()) continue
    if (weekday !== 'any' && localParts(new Date(t), offsetMin).weekday !== weekday) continue
    out.push(t)
  }
  return out.reverse().map((ms) => new Date(ms))
}

/** The decimals of a display text's number, so a change is shown as precisely as the values. */
const decimals = (d: DisplayValue): number => /\.(\d+)/.exec(d.text)?.[1]?.length ?? 0

/**
 * A change in display units. Converting the difference itself would go wrong
 * for units with an offset (a change of 2 K is not 2 − 273 °C), so both ends
 * are converted and then subtracted.
 */
export function changeText(ctx: Pick<Ctx, 'display'>, path: string, from: number, to: number): string | undefined {
  const a = ctx.display(path, from)
  const b = ctx.display(path, to)
  if (!a || !b) return undefined
  const n = decimals(b)
  const diff = Number((b.value - a.value).toFixed(n))
  const number = `${diff > 0 ? '+' : diff < 0 ? '−' : '±'}${Math.abs(diff).toFixed(n)}`
  return b.symbol === '' ? number : b.symbol === '%' || b.symbol === '°' ? `${number}${b.symbol}` : `${number} ${b.symbol}`
}

/** The last recorded value of each path in the span before `at`. */
async function valuesAt(ctx: Ctx, paths: string[], at: Date, lookbackS: number): Promise<Array<number | null>> {
  const s = await historyValues(
    ctx,
    paths.map((path) => ({ path, aggregate: 'last' as const })),
    new Date(at.getTime() - lookbackS * 1000),
    at,
    lookbackS
  )
  return paths.map((_, i) => lastOf(s.columns[i] ?? []) ?? null)
}

const pathLabel = (p: { path: string; label?: string }): string => p.label?.trim() || keyLabel(p.path.split('.').pop() ?? p.path)

export const pathHistoryContent: ContentType<Config> = {
  id: 'pathHistory',
  emoji: '📈',
  title: 'Signal K history',
  description: 'Values of Signal K paths at a time of day (or weekday), or one value per day over the last days, from the History API.',
  schema: Schema,
  async fetch(ctx, config) {
    const paths = config.paths.map((p) => ({ path: p.path.trim().replace(/^vessels\.self\./, ''), label: pathLabel(p) }))
    if (!paths.length) throw new Error('no paths configured')
    const clock = parseClock(config.time)
    if (clock === undefined) throw new Error(`invalid time ${config.time} (HH:MM, 00:00 to 23:59)`)
    const offset = ctx.utcOffsetMinutes()
    const now = ctx.now()
    const daily = config.mode === 'daily'
    const times = lastTimes(now, offset, clock, daily ? config.days : 1, daily ? 'any' : config.weekday)
    if (!times.length) throw new Error('no such time yet')
    const lookbackS = config.lookbackMinutes * 60
    const values = await Promise.all(times.map((t) => valuesAt(ctx, paths.map((p) => p.path), t, lookbackS)))
    if (values.every((row) => row.every((v) => v === null))) throw new Error(`no history for ${paths.map((p) => p.path).join(', ')}`)

    const text = (i: number, v: number | null) => (v === null ? undefined : (ctx.display(paths[i]!.path, v)?.text ?? String(v)))
    const rows: PathHistoryRow[] = times.map((t, r) => ({
      dateText: ctx.date(t),
      timeText: ctx.time(t),
      values: values[r]!,
      texts: values[r]!.map((v, i) => text(i, v))
    }))
    const timeText = ctx.time(times[0]!)

    if (!daily) {
      const row = rows[0]!
      const when = `${row.dateText} ${timeText}`
      const parts = paths.map((p, i) => `${p.label} ${row.texts[i] ?? 'no data'}`)
      const data: PathHistoryData = { mode: 'at', paths, rows, heading: `At ${when}` }
      if (paths.length === 1) {
        const line = `${paths[0]!.label} at ${when}: ${row.texts[0] ?? 'no data'}`
        return { title: 'Signal K history', text: `${line}.`, summary: line, data }
      }
      return { title: 'Signal K history', text: `At ${when}: ${parts.join(', ')}.`, summary: `At ${when}`, items: parts, data }
    }

    // Per path: first and last day with a value, their change, lowest and highest.
    const summaries = paths.map((p, i) => {
      const known = rows.map((r) => r.values[i]).filter((v): v is number => v !== null && v !== undefined)
      if (!known.length) return `${p.label}: no data`
      const first = known[0]!
      const last = known[known.length - 1]!
      const change = known.length > 1 ? changeText(ctx, p.path, first, last) : undefined
      const lo = text(i, Math.min(...known))
      const hi = text(i, Math.max(...known))
      return [
        `${p.label}: ${text(i, first)} → ${text(i, last)}${change ? ` (${change})` : ''}`,
        known.length > 1 && lo !== hi ? `${lo} … ${hi}` : undefined
      ]
        .filter(Boolean)
        .join(' · ')
    })
    const dayLines = rows.map((r) => `${r.dateText}: ${r.texts.map((t, i) => (paths.length > 1 ? `${paths[i]!.label} ${t ?? '–'}` : (t ?? '–'))).join(' · ')}`)
    const heading = `Last ${times.length} days at ${timeText}`
    const data: PathHistoryData = { mode: 'daily', paths, rows, heading, summaries }
    return {
      title: 'Signal K history',
      text: `${heading}: ${summaries.join('. ')}.`,
      summary: heading,
      items: config.push === 'all' ? dayLines : summaries,
      data
    }
  }
}
