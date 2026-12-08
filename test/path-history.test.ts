import { describe, expect, it } from 'vitest'
import { changeText, lastTimes, pathHistoryContent } from '../src/contents/history.js'
import type { PathHistoryData } from '../src/contents/data.js'
import type { HistoryApiLike } from '../src/engine/types.js'
import { fakeCtx } from './fake.js'

const MIN = 60_000

/**
 * A history provider that answers each query with the value of `at` for the
 * query's end time, in two buckets the way questdb splits a span: an empty
 * one and one with the value.
 */
function historyAt(at: (end: Date) => Array<number | null>) {
  const asked: Array<{ from: string; to: string; resolution: number; paths: string[] }> = []
  const api: HistoryApiLike = {
    async getValues(query) {
      const q = query as { from: object; to: object; resolution: number; pathSpecs: Array<{ path: string; aggregate: string }> }
      const end = new Date(String(q.to))
      asked.push({ from: String(q.from), to: String(q.to), resolution: q.resolution, paths: q.pathSpecs.map((p) => p.path) })
      const vals = at(end)
      return {
        data: [
          [new Date(end.getTime() - 30 * MIN).toISOString(), ...vals.map(() => null)],
          [new Date(end.getTime() - 15 * MIN).toISOString(), ...vals]
        ]
      }
    }
  }
  return { api, asked }
}

const base = { mode: 'at' as const, time: '23:59', weekday: 'any' as const, days: 7, lookbackMinutes: 30, push: 'summary' as const }

describe('times of day', () => {
  // Mon 7 Dec 2026, 07:00 ship time at UTC+12.
  const now = new Date('2026-12-06T19:00:00Z')

  it('takes the last time the clock showed it, today or yesterday', () => {
    // 23:59 has not come today, so yesterday's.
    expect(lastTimes(now, 720, 23 * 60 + 59, 1).map((d) => d.toISOString())).toEqual(['2026-12-06T11:59:00.000Z'])
    // 06:00 has: today's.
    expect(lastTimes(now, 720, 6 * 60, 1).map((d) => d.toISOString())).toEqual(['2026-12-06T18:00:00.000Z'])
  })

  it('finds the last given weekday', () => {
    // Today is Monday; the last Sunday 18:00 was yesterday, the last Monday 18:00 a week ago.
    expect(lastTimes(now, 720, 18 * 60, 1, 'sun')[0]!.toISOString()).toBe('2026-12-06T06:00:00.000Z')
    expect(lastTimes(now, 720, 18 * 60, 1, 'mon')[0]!.toISOString()).toBe('2026-11-30T06:00:00.000Z')
  })

  it('lists the last days oldest first', () => {
    const days = lastTimes(now, 720, 23 * 60 + 59, 7)
    expect(days).toHaveLength(7)
    expect(days[0]!.toISOString()).toBe('2026-11-30T11:59:00.000Z')
    expect(days[6]!.toISOString()).toBe('2026-12-06T11:59:00.000Z')
  })
})

describe('changes in display units', () => {
  it('converts both ends before subtracting, so offsets do not count', () => {
    const ctx = fakeCtx()
    expect(changeText(ctx, 'environment.water.temperature', 298.15, 300.15)).toBe('+2.0 °C')
    expect(changeText(ctx, 'tanks.fuel.0.currentVolume', 0.12, 0.1)).toBe('−20 L')
    expect(changeText(ctx, 'tanks.fuel.0.currentVolume', 0.1, 0.1)).toBe('±0 L')
  })
})

describe('Signal K history block', () => {
  const now = '2026-12-06T19:00:00Z'

  it('reads the value at a time, looking back for the last one recorded', async () => {
    const h = historyAt(() => [0.11])
    const ctx = fakeCtx({}, { now, history: h.api })
    const b = await pathHistoryContent.fetch(ctx, { ...base, paths: [{ path: 'vessels.self.tanks.fuel.0.currentVolume', label: 'Diesel' }] })
    expect(h.asked).toEqual([
      { from: '2026-12-06T11:29:00.000Z', to: '2026-12-06T11:59:00.000Z', resolution: 1800, paths: ['tanks.fuel.0.currentVolume'] }
    ])
    expect(b.summary).toBe('Diesel at Sun 6 Dec 23:59: 110 L')
    expect(b.items).toBeUndefined()
  })

  it('lists several paths as lines and names missing ones', async () => {
    const h = historyAt(() => [0.11, null])
    const ctx = fakeCtx({}, { now, history: h.api })
    const b = await pathHistoryContent.fetch(ctx, {
      ...base,
      time: '18:00',
      weekday: 'sun',
      paths: [{ path: 'tanks.fuel.0.currentVolume' }, { path: 'environment.water.temperature', label: 'Water' }]
    })
    expect(b.summary).toBe('At Sun 6 Dec 18:00')
    expect(b.items).toEqual(['Current volume 110 L', 'Water no data'])
  })

  it('sums up the last days per path, or lists every day', async () => {
    // One litre less each day, from 120 L on the first.
    const first = new Date('2026-11-30T11:59:00Z').getTime()
    const h = historyAt((end) => [0.12 - Math.round((end.getTime() - first) / 86_400_000) * 0.001])
    const ctx = fakeCtx({}, { now, history: h.api })
    const cfg = { ...base, mode: 'daily' as const, paths: [{ path: 'tanks.fuel.0.currentVolume', label: 'Diesel' }] }
    const b = await pathHistoryContent.fetch(ctx, cfg)
    expect(h.asked).toHaveLength(7)
    expect(b.summary).toBe('Last 7 days at 23:59')
    expect(b.items).toEqual(['Diesel: 120 L → 114 L (−6 L) · 114 L … 120 L'])
    const d = b.data as PathHistoryData
    expect(d.rows.map((r) => r.dateText)).toEqual(['Mon 30 Nov', 'Tue 1 Dec', 'Wed 2 Dec', 'Thu 3 Dec', 'Fri 4 Dec', 'Sat 5 Dec', 'Sun 6 Dec'])

    const all = await pathHistoryContent.fetch(ctx, { ...cfg, push: 'all' })
    expect(all.items).toHaveLength(7)
    expect(all.items![0]).toBe('Mon 30 Nov: 120 L')
    expect(all.items![6]).toBe('Sun 6 Dec: 114 L')
  })

  it('fails when the history has nothing or there is no provider', async () => {
    const empty = fakeCtx({}, { now, history: historyAt(() => [null]).api })
    await expect(pathHistoryContent.fetch(empty, { ...base, paths: [{ path: 'a.b' }] })).rejects.toThrow('no history for a.b')
    await expect(pathHistoryContent.fetch(fakeCtx({}, { now }), { ...base, paths: [{ path: 'a.b' }] })).rejects.toThrow('no history provider')
    await expect(pathHistoryContent.fetch(empty, { ...base, time: '25:00', paths: [{ path: 'a.b' }] })).rejects.toThrow('invalid time 25:00')
  })
})
