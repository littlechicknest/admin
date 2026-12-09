import { useEffect, useState } from 'react'
import { parseTime } from './shop'
import { supabase } from './supabase'

// The cancel window is decided by the server's clock, so the dashboard's countdown must follow it too (an admin laptop with a
// wrong clock would otherwise show the wrong time). `offset` = server time minus device time.
let offset = 0
let synced: Promise<void> | null = null

/** Asks the server what time it is (once per page load) and remembers how far this device's clock is off. */
export function syncServerTime(): Promise<void> {
  synced ??= (async () => {
    const t0 = Date.now()
    const { data, error } = await supabase.rpc('server_time')
    const t1 = Date.now()
    const at = typeof data === 'string' ? parseTime(data) : NaN
    if (!error && Number.isFinite(at)) offset = at - (t0 + t1) / 2 // the reply was made about half-way through the round trip
    else synced = null // try again next time
  })()
  return synced
}

export const serverNow = () => Date.now() + offset

/** The server's current time (ms), re-read every `everyMs`; null until the server time is known. */
export function useServerNow(everyMs = 1000): number | null {
  const [now, setNow] = useState<number | null>(null)
  useEffect(() => {
    let active = true
    const tick = () => { if (active) setNow(serverNow()) }
    syncServerTime().then(tick)
    const t = setInterval(tick, everyMs)
    return () => { active = false; clearInterval(t) }
  }, [everyMs])
  return now
}

/** 6125000 -> "1h 42m 05s", 125000 -> "2m 05s", 9000 -> "9s" */
export function formatLeft(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60
  const two = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}h ${two(m)}m ${two(r)}s` : m > 0 ? `${m}m ${two(r)}s` : `${r}s`
}
