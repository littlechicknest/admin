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
