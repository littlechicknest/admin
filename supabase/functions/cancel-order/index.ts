// A customer cancels their own paid order while its cancel window is open, and is refunded in full.
//
// Order of events (this is money, so each step is safe on its own):
//  1. claim_cancel() flips the order to 'cancelled' in ONE database UPDATE that also checks, with the database clock, that it
//     belongs to the caller, is still 'paid', was not sent to Gelato and `place_at` is in the future. The sender claims orders
//     with the same kind of UPDATE, so exactly one of "cancelled" and "sent" can ever happen.
//  2. Stripe refunds the whole payment (items and delivery).
//  3. If the refund fails, the order is put back to 'paid' so it still goes ahead and nobody is left with a cancelled order
//     and no refund. If even that fails, the order is flagged for the admin.
// Ops check (cron secret or admin): POST {"probe": true} reports whether the Stripe key may create refunds, without refunding anything.
import Stripe from 'npm:stripe@17.7.0'
import { stripe, STRIPE_KEY } from '../_shared/stripe.ts'
import { admin, cors, fail, getUser, isCronOrAdmin, json } from '../_shared/util.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function probe(req: Request) {
  try {
    await stripe.refunds.create({ payment_intent: 'pi_probe_does_not_exist' })
    return json(req, { refunds: 'unexpected success' })
  } catch (e) {
    const err = e as { type?: string; code?: string; message?: string }
    // a key without the permission is turned away before Stripe even looks for the payment
    const allowed = err.code === 'resource_missing'
    return json(req, { refunds: allowed ? 'allowed' : 'blocked', type: err.type, code: err.code, message: err.message?.slice(0, 300) })
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(req) })
  if (req.method !== 'POST') return fail(req, 405, 'Method not allowed')
  if (!STRIPE_KEY) return fail(req, 503, 'Refunds are not set up yet. Please contact us.')

  const body = (await req.json().catch(() => ({}))) as { order_id?: unknown; probe?: unknown }
  if (body.probe === true) return (await isCronOrAdmin(req)) ? probe(req) : fail(req, 403, 'Forbidden')

  const user = await getUser(req)
  if (!user) return fail(req, 401, 'Please sign in to cancel your order.')
  const id = body.order_id
  if (typeof id !== 'string' || !UUID.test(id)) return fail(req, 400, 'Bad order id.')

  const { data: claimed, error } = await admin.rpc('claim_cancel', { p_id: id, p_user: user.id })
  if (error) {
    console.error('claim_cancel', error.message)
    return fail(req, 500, 'Could not cancel your order. Please try again.')
  }
  const order = (claimed as { id: string; stripe_payment_intent_id: string | null; total_amount: number; currency: string }[] | null)?.[0]

  if (!order) {
    // say why: someone else's order, already cancelled (double click), or too late
    const { data: o } = await admin.from('orders').select('user_id,status,place_at,gelato_order_id').eq('id', id).maybeSingle()
    if (!o || o.user_id !== user.id) return fail(req, 404, 'We could not find that order.')
    if (o.status === 'cancelled' || o.status === 'refunded') return json(req, { ok: true, already: true })
    return fail(req, 409, o.gelato_order_id || o.status !== 'paid'
      ? 'This order is already with Gelato for printing, so it can no longer be cancelled. Please contact us if you need help.'
      : 'The cancel window for this order has ended, so it can no longer be cancelled. Please contact us if you need help.')
  }

  const refunded = async (refundId: string | null) => {
    const { error: e } = await admin.from('orders').update({ fulfillment_status: 'cancelled and refunded', stripe_refund_id: refundId }).eq('id', order.id)
    // the order is already cancelled and the money is back: the refund webhook fills this in if this write fails
    if (e) console.error('save refund', order.id, e.message)
    return json(req, { ok: true, refunded: true })
  }

  try {
    if (!order.stripe_payment_intent_id) throw new Error('This order has no payment on record.')
    // a fixed key: if an earlier attempt did reach Stripe, a retry gets that same refund back instead of a second one
    const refund = await stripe.refunds.create({
      payment_intent: order.stripe_payment_intent_id, reason: 'requested_by_customer', metadata: { order_id: order.id, cancelled_by: 'customer' },
    }, { idempotencyKey: `cancel-${order.id}` })
    return await refunded(refund.id)
  } catch (e) {
    // already refunded elsewhere (e.g. in the Stripe dashboard): the customer has their money, so the cancel stands
    if (e instanceof Stripe.errors.StripeError && e.code === 'charge_already_refunded') return await refunded(null)

    const message = e instanceof Error ? e.message : String(e)
    console.error('refund failed', order.id, message)
    const status = (e as { statusCode?: number }).statusCode
    if (typeof status !== 'number' || status >= 500) {
      // timeout or Stripe-side error: the refund may or may not have been made. Putting the order back could print an order
      // that was refunded, so the cancel stands and the admin is told to check. The refund webhook clears the flag if it did happen.
      await admin.from('orders').update({ fulfillment_error: `CANCELLED, REFUND NOT CONFIRMED: check this payment in Stripe and refund it if needed (${message.slice(0, 200)}).` }).eq('id', order.id)
      return json(req, { ok: true, refunded: false })
    }
    // Stripe turned the request down (nothing was refunded): put the order back so it still goes to Gelato
    const { data: back } = await admin.from('orders')
      .update({ status: 'paid', cancelled_at: null, fulfillment_status: null, fulfillment_error: `The customer tried to cancel but the refund failed (${message.slice(0, 200)}). Refund them in Stripe if they still want to cancel.` })
      .eq('id', order.id).eq('status', 'cancelled').is('stripe_refund_id', null).select('id')
    if (!back?.length) {
      await admin.from('orders').update({ fulfillment_error: `CANCELLED BUT NOT REFUNDED: refund this order in Stripe (${message.slice(0, 200)}).` }).eq('id', order.id)
    }
    return fail(req, 502, 'We could not refund your card, so your order has NOT been cancelled and is still going ahead. Please try again in a moment, or contact us.')
  }
})
