// Pulls order status/tracking from Gelato and sends orders to Gelato once their cancel window is over.
// Called by pg_cron (Bearer cron_secret) every minute with {"release": true} (only places the orders that are due)
// and every 15 minutes with {} (full status sync, also retries paid orders that never reached Gelato),
// or by an admin from the dashboard (user JWT; {"order_id", "force"} sends one order early).
import { refreshOrder, submitOrder } from '../_shared/gelato.ts'
import { connectStripe } from '../_shared/stripe.ts'
import { admin, cors, fail, isCronOrAdmin, json } from '../_shared/util.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Row = { id: string; status: string; gelato_order_id: string | null; tracking_number: string | null }
const syncOne = async (o: Row, force = false) =>
  o.gelato_order_id ? refreshOrder({ ...o, gelato_order_id: o.gelato_order_id })
    : o.status === 'paid' ? submitOrder(o.id, force) : 'Not a Gelato order'

/** Remembers why an order could not be processed, and moves it to the back of the queue. */
const recordFailure = (id: string, e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e)
  console.error('sync', id, msg)
  return admin.from('orders').update({ fulfillment_error: msg.slice(0, 500) }).eq('id', id)
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(req) })
  if (req.method !== 'POST') return fail(req, 405, 'Method not allowed')

  if (!(await isCronOrAdmin(req))) return fail(req, 403, 'Forbidden')

  const body = (await req.json().catch(() => ({}))) as { order_id?: unknown; release?: unknown; force?: unknown }
  const cols = 'id,status,gelato_order_id,tracking_number'

  // every minute: send the orders whose cancel window just ended. The database re-checks the time when it claims each one.
  // An order that failed is retried at most every 15 minutes (a failure bumps its updated_at), not every minute.
  if (body.release === true) {
    const now = Date.now()
    const { data: due, error } = await admin.from('orders').select('id').eq('status', 'paid').eq('is_test', false)
      .is('gelato_order_id', null).lte('place_at', new Date(now).toISOString())
      .or(`fulfillment_error.is.null,updated_at.lt.${new Date(now - 15 * 60_000).toISOString()}`)
      .order('place_at').limit(20)
    if (error) return fail(req, 500, error.message)
    let placed = 0
    for (const { id } of due ?? []) {
      try {
        const result = await submitOrder(id)
        console.log(id, result)
        if (/^Sent|^No Gelato items/.test(result)) placed++
      } catch (e) { await recordFailure(id, e) }
    }
    return json(req, { message: `Placed ${placed} of ${due?.length ?? 0} due order${due?.length === 1 ? '' : 's'}.` })
  }

  await connectStripe().catch((e) => console.error('stripe setup', e instanceof Error ? e.message : e))

  if (body.order_id !== undefined) {
    if (typeof body.order_id !== 'string' || !UUID.test(body.order_id)) return fail(req, 400, 'Bad order id')
    const { data: o } = await admin.from('orders').select(cols).eq('id', body.order_id).maybeSingle()
    if (!o) return fail(req, 404, 'Order not found')
    try {
      return json(req, { message: await syncOne(o, body.force === true) })
    } catch (e) {
      return fail(req, 502, e instanceof Error ? e.message : 'Sync failed')
    }
  }

  // shortcut: 200 orders per run, oldest-updated first; page through if volume grows beyond that per run
  const { data: orders, error } = await admin.from('orders').select(cols)
    .in('status', ['paid', 'processing', 'printing', 'shipped'])
    .or('gelato_order_id.not.is.null,status.eq.paid') // manual-fulfilment orders have nothing to sync
    .eq('is_test', false) // test-mode orders are moved along by hand in the admin
    .order('updated_at').limit(200)
  if (error) return fail(req, 500, error.message)

  // 4 at a time, and no new work after ~100s so the run ends well inside the function time limit. Orders not reached
  // keep their old updated_at, so the next run (oldest first) starts with them
  const queue = [...(orders ?? [])]
  const deadline = Date.now() + 100_000
  let ok = 0, failed = 0
  const worker = async () => {
    for (let o = queue.shift(); o; o = Date.now() < deadline ? queue.shift() : undefined) {
      try { await syncOne(o); ok++ } catch (e) {
        failed++
        // this also moves the order to the back of the queue, so a few orders that keep
        // failing can't block newer ones from being sent to Gelato
        await recordFailure(o.id, e)
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  const left = queue.length

  // abandoned checkouts never paid: clear them out after 2 days
  await admin.from('orders').delete().eq('status', 'pending').lt('created_at', new Date(Date.now() - 2 * 864e5).toISOString())
  // "last synced" only once everything due was handled
  if (!left) await admin.from('store_settings').update({ last_api_sync: new Date().toISOString() }).eq('id', 1)

  return json(req, { message: `Synced ${ok} order${ok === 1 ? '' : 's'}${failed ? `, ${failed} failed (see order page)` : ''}${left ? `, ${left} left for the next run` : ''}.` })
})
