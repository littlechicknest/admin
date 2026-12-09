// Stripe -> marks orders paid (the database then starts their cancel window; sync-order-status sends them to Gelato once it is over),
// handles expiry and refunds.
import Stripe from 'npm:stripe@17.7.0'
import { stripe, STRIPE_KEY, webhookSecret } from '../_shared/stripe.ts'
import { admin } from '../_shared/util.ts'

const cryptoProvider = Stripe.createSubtleCryptoProvider()

const reply = (status: number, body: string) => new Response(body, { status })
// the Stripe account is shared with another shop, whose events also arrive here: only our orders have uuid ids
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ourOrder = (s: Stripe.Checkout.Session) => (UUID.test(s.metadata?.order_id ?? '') ? s.metadata!.order_id : null)

async function markPaid(session: Stripe.Checkout.Session) {
  const orderId = ourOrder(session)
  if (!orderId || session.payment_status !== 'paid') return
  // newer API versions use collected_information.shipping_details, older ones shipping_details
  type Ship = { name?: string; address?: Stripe.Address }
  const loose = session as unknown as { collected_information?: { shipping_details?: Ship }; shipping_details?: Ship }
  const ship = loose.collected_information?.shipping_details ?? loose.shipping_details
  const addr = ship?.address
  // the status guard makes this idempotent: Stripe may deliver the same event more than once.
  // Becoming 'paid' is what starts the cancel window (trigger orders_cancel_window): nothing is sent to Gelato from here
  const { error } = await admin.from('orders').update({
    status: 'paid',
    stripe_payment_intent_id: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null,
    email: session.customer_details?.email ?? undefined,
    // the shop's own checkout page collects the address; only take Stripe's if it collected one
    ...(addr && { shipping_address: {
      name: ship?.name ?? session.customer_details?.name ?? '', line1: addr.line1, line2: addr.line2, city: addr.city,
      state: addr.state, postal_code: addr.postal_code, country: addr.country, phone: session.customer_details?.phone ?? '',
    } }),
    shipping_amount: (session.total_details?.amount_shipping ?? 0) / 100,
    total_amount: (session.amount_total ?? 0) / 100,
  }).eq('id', orderId).eq('stripe_session_id', session.id).eq('status', 'pending')
  if (error) throw error
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return reply(405, 'Method not allowed')
  const secret = STRIPE_KEY ? await webhookSecret() : null
  if (!secret) return reply(503, 'Stripe not configured')
  const signature = req.headers.get('Stripe-Signature')
  if (!signature) return reply(400, 'Missing signature')

  let event: Stripe.Event
  try {
    event = await stripe.webhooks.constructEventAsync(await req.text(), signature, secret, undefined, cryptoProvider)
  } catch {
    return reply(400, 'Invalid signature')
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
        await markPaid(event.data.object)
        break
      case 'checkout.session.expired': {
        const id = ourOrder(event.data.object)
        if (id) await admin.from('orders').delete().eq('id', id).eq('status', 'pending')
        break
      }
      case 'charge.refunded': {
        const c = event.data.object
        const pi = typeof c.payment_intent === 'string' ? c.payment_intent : c.payment_intent?.id
        if (!pi || !c.refunded) break // partial refunds leave the order as it is
        const { data: mine, error } = await admin.from('orders').select('id,status').eq('stripe_payment_intent_id', pi)
        if (error) throw error
        if (mine?.length) {
          for (const o of mine) {
            if (o.status === 'cancelled') {
              // the customer cancelled inside the cancel window: it stays "cancelled"; this confirms the money went back
              const { error: e } = await admin.from('orders').update({ fulfillment_status: 'cancelled and refunded', fulfillment_error: null }).eq('id', o.id).eq('status', 'cancelled')
              if (e) throw e
            } else if (o.status !== 'refunded') {
              const { error: e } = await admin.from('orders').update({ status: 'refunded' }).eq('id', o.id).eq('status', o.status)
              if (e) throw e
            }
          }
          break
        }
        // the refund can arrive before checkout.session.completed: find our order from the payment's own metadata.
        // markPaid only moves 'pending' orders, so a refunded one is never marked paid or sent to Gelato afterwards
        const orderId = (await stripe.paymentIntents.retrieve(pi)).metadata?.order_id ?? ''
        if (!UUID.test(orderId)) break // another shop's payment on the shared Stripe account
        const { error: e2 } = await admin.from('orders').update({ status: 'refunded', stripe_payment_intent_id: pi })
          .eq('id', orderId).in('status', ['pending', 'paid'])
        if (e2) throw e2
        break
      }
    }
  } catch (e) {
    console.error('webhook handler', event.type, e instanceof Error ? e.message : e)
    return reply(500, 'Handler error') // Stripe retries
  }
  return reply(200, 'ok')
})
