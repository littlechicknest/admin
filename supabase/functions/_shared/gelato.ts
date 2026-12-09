// Gelato API client + order fulfilment. Docs: dashboard.gelato.com/docs
// (Each deployed function bundles only the parts it uses: the catalog part, the stock check, or the order part.)
import type { GelatoProduct, GelatoVariant, Sku } from './catalog.ts'
import { admin, internalSecret } from './util.ts'

export type { Sku }

const STORE = Deno.env.get('GELATO_STORE_ID') ?? 'd75d8ab6-1250-405e-841b-b534d749e283'
const CATALOG = `https://ecommerce.gelatoapis.com/v1/stores/${STORE}/products`
const ORDERS = 'https://order.gelatoapis.com/v4/orders'

async function call<T>(url: string, body?: unknown, tries = 3): Promise<T> {
  const key = Deno.env.get('GELATO_API_KEY') || (await internalSecret('gelato_api_key'))
  if (!key) throw new Error('GELATO_API_KEY is not set')
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, {
        method: body ? 'POST' : 'GET',
        headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(15_000), // Gelato sometimes hangs for 45s+; a retry is faster
      })
      const text = await res.text()
      if (!res.ok) throw Object.assign(new Error(`Gelato ${res.status}: ${text.slice(0, 300)}`), { final: res.status < 500 && res.status !== 429 })
      return JSON.parse(text) as T
    } catch (e) {
      if (i >= tries || (e as { final?: boolean }).final) throw e
      await new Promise((ok) => setTimeout(ok, 800 * i))
    }
  }
}

/* ------------------------------------------------------------ catalog */

export async function listProductIds(): Promise<string[]> {
  const ids: string[] = []
  for (let n = 100; n === 100;) {
    const { products } = await call<{ products: { id: string }[] }>(`${CATALOG}?limit=100&offset=${ids.length}`)
    n = products.length
    ids.push(...products.map((p) => p.id))
  }
  return ids
}

/** The list has no images or prices: images come from the product, costs and retail prices from its variants. */
export async function loadProduct(id: string): Promise<[GelatoProduct, GelatoVariant[]]> {
  const [p, v] = await Promise.all([
    call<GelatoProduct>(`${CATALOG}/${id}`),
    call<{ productVariants: GelatoVariant[] }>(`${CATALOG}/${id}/variants`),
  ])
  return [p, v.productVariants]
}

/** Gelato's own exchange rate: the same item priced in both currencies. */
export async function usdRate(uid: string, currency: string): Promise<number> {
  if (currency === 'USD') return 1
  type Price = { price: number; quantity?: number; pageCount?: number | null }
  const prices = (c: string) => call<Price[]>(`https://product.gelatoapis.com/v3/products/${uid}/prices?country=GB&currency=${c}`)
  const [usd, other] = await Promise.all([prices('USD'), prices(currency)])
  // compare like with like: the same quantity and page count in both currencies
  const pair = usd.map((u) => [u, other.find((o) => o.quantity === u.quantity && (o.pageCount ?? null) === (u.pageCount ?? null))] as const).find(([, o]) => o)
  const rate = pair ? pair[0].price / pair[1]!.price : NaN
  if (!(rate > 0.1 && rate < 10)) throw new Error(`No usable ${currency} to USD rate from Gelato`)
  return rate
}

/* ------------------------------------------------------------ orders */

// Orders go through the Gelato-connected WooCommerce store: Gelato only attaches the saved print designs to
// orders it imports from there (API orders with storeProductVariantId arrive "not_connected").
const WOO_REF = 'woo:'
async function woo<T>(path: string, body?: unknown): Promise<T> {
  const base = (Deno.env.get('WOO_URL') ?? '').replace(/\/$/, '')
  const auth = Deno.env.get('WOO_AUTH')
  if (!base || !auth) throw new Error('WOO_URL / WOO_AUTH are not set')
  const res = await fetch(`${base}/wp-json/wc/v3/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`WooCommerce ${res.status}: ${text.slice(0, 300)}`)
  return JSON.parse(text) as T
}
type WooOrder = { id: number; meta_data?: { key: string; value: unknown }[] }

type GelatoOrder = {
  id: string
  fulfillmentStatus?: string
  shipment?: { packages?: { trackingCode?: string | null }[] } | null
  items?: { fulfillments?: { trackingCode?: string | null }[] }[]
}

const STEP = ['paid', 'processing', 'printing', 'shipped', 'delivered']
const TERMINAL = ['cancelled', 'refunded']

/** Maps a Gelato order onto our status. Never moves an order backwards. */
export function mapStatus(current: string, g: GelatoOrder): { status: string; tracking: string | null; error: string | null } {
  const tracking = [...(g.items ?? []).flatMap((i) => i.fulfillments ?? []), ...(g.shipment?.packages ?? [])]
    .map((x) => x.trackingCode?.trim()).find(Boolean) ?? null
  const s = (g.fulfillmentStatus ?? '').toLowerCase()
  let next = 'processing'
  if (s === 'canceled') next = 'cancelled'
  else if (s === 'delivered') next = 'delivered'
  else if (['shipped', 'in_transit'].includes(s)) next = 'shipped'
  else if (['in_production', 'printed'].includes(s)) next = 'printing'
  if (TERMINAL.includes(current)) next = current
  else if (!TERMINAL.includes(next) && STEP.indexOf(next) < STEP.indexOf(current)) next = current
  const error = s === 'not_connected' ? 'Gelato has not linked these items to a print design. Open the order in Gelato, or add print files to the product here.'
    : ['failed', 'on_hold', 'returned'].includes(s) ? `Gelato status: ${s}. Open the order in Gelato.` : null
  return { status: next, tracking, error }
}

type TrackedOrder = { id: string; status: string; gelato_order_id: string; tracking_number: string | null }

/** Re-reads an order from Gelato and stores its status and tracking. */
export async function refreshOrder(o: TrackedOrder): Promise<string> {
  if (o.gelato_order_id.startsWith(WOO_REF)) {
    // sent via WooCommerce: find the order Gelato imported from it (its reference is the WooCommerce order number)
    const wooId = o.gelato_order_id.slice(WOO_REF.length)
    const found = await call<{ orders: (GelatoOrder & { orderReferenceId?: string })[] }>(`${ORDERS}:search`, { search: wooId, limit: 20 })
    // the reference is the WooCommerce order number, possibly with a prefix ("#5688", "LCN-5688")
    const isRef = (ref: string) => {
      const r = ref.trim()
      return r === wooId || (r.endsWith(wooId) && !/[0-9]/.test(r.charAt(r.length - wooId.length - 1)))
    }
    const hit = found.orders.find((x) => isRef(x.orderReferenceId ?? ''))
    if (!hit) {
      // flag it (instead of waiting quietly) when Gelato still hasn't picked it up after 3 hours
      const w = await woo<{ date_created_gmt?: string }>(`orders/${wooId}`).catch(() => null)
      const age = w?.date_created_gmt ? Date.now() - Date.parse(`${w.date_created_gmt}Z`) : 0
      if (age > 3 * 3600_000) {
        await admin.from('orders').update({
          fulfillment_error: `Gelato has not picked up WooCommerce order #${wooId} after 3 hours. Check it in Gelato and WooCommerce > Orders.`,
        }).eq('id', o.id)
      }
      return `Waiting for Gelato to import WooCommerce order #${wooId}`
    }
    const { error: linkErr } = await admin.from('orders').update({ gelato_order_id: hit.id }).eq('id', o.id).eq('gelato_order_id', o.gelato_order_id)
    if (linkErr) throw linkErr
    o = { ...o, gelato_order_id: hit.id }
  }
  const g = await call<GelatoOrder>(`${ORDERS}/${encodeURIComponent(o.gelato_order_id)}`)
  const { status, tracking, error } = mapStatus(o.status, g)
  // only if the order still has the status this was worked out from: a newer change (a refund, another sync) wins
  const { data: saved, error: dbError } = await admin.from('orders').update({
    fulfillment_status: g.fulfillmentStatus ?? null, fulfillment_error: error,
    ...(status !== o.status && { status }),
    ...(tracking && tracking !== o.tracking_number && { tracking_number: tracking }),
  }).eq('id', o.id).eq('status', o.status).select('id')
  if (dbError) throw dbError
  if (!saved?.length) return 'Changed meanwhile: will sync next time'
  return status !== o.status ? `Status: ${status}` : 'No change'
}

type Address = { name?: string; line1?: string; line2?: string; city?: string; state?: string; postal_code?: string; country?: string; phone?: string }
type Item = { product_id: string; title: string; color: string | null; size: string | null; quantity: number }

/** Stores the Gelato order on ours. The link is always saved; the move to 'processing' only happens from 'paid',
 *  so a refund or cancellation that landed meanwhile is never overwritten. */
async function saveSent(orderId: string, g: GelatoOrder, note: string): Promise<string> {
  const { error } = await admin.from('orders').update({
    gelato_order_id: g.id, fulfillment_error: mapStatus('paid', g).error, fulfillment_status: (g.fulfillmentStatus ?? 'created') + note,
  }).eq('id', orderId)
  if (error) throw error
  const { error: sErr } = await admin.from('orders').update({ status: 'processing' }).eq('id', orderId).eq('status', 'paid')
  if (sErr) throw sErr
  return `Sent to Gelato (${g.id})`
}

/** Stores the WooCommerce order on ours (as "woo:<id>" until the sync swaps in the Gelato order id). */
async function saveWoo(orderId: string, wooId: number): Promise<string> {
  const { error } = await admin.from('orders').update({
    gelato_order_id: `${WOO_REF}${wooId}`, fulfillment_error: null, fulfillment_status: `sent via WooCommerce #${wooId}`,
  }).eq('id', orderId)
  if (error) throw error
  const { error: sErr } = await admin.from('orders').update({ status: 'processing' }).eq('id', orderId).eq('status', 'paid')
  if (sErr) throw sErr
  return `Sent via WooCommerce (#${wooId})`
}

/**
 * Sends a paid order's Gelato items for printing and stores the result. Safe to retry.
 * The order is only claimed once its cancel window is over (decided by the database clock, see public.claim_order);
 * `force` is for an admin who sends it early on purpose.
 */
export async function submitOrder(orderId: string, force = false): Promise<string> {
  // claim the order so the timed release, the 15-minute sync and an admin's button can't send it twice
  const { data: claimed, error } = await admin.rpc('claim_order', { p_id: orderId, p_force: force })
  if (error) throw error
  const order = (claimed as Record<string, any>[] | null)?.[0] // deno-lint-ignore no-explicit-any
  if (!order) {
    const { data: o } = await admin.from('orders').select('status,place_at,gelato_order_id').eq('id', orderId).maybeSingle()
    if (o?.status === 'paid' && !o.gelato_order_id && o.place_at && Date.parse(o.place_at) > Date.now()) {
      return `Held: the customer can still cancel until ${new Date(o.place_at).toISOString()}. It is sent automatically after that.`
    }
    return 'Nothing to send (already sent, being sent, not paid, or a test order)'
  }

  try {
    const items = order.items as Item[]
    // an earlier attempt may have reached Gelato even though its reply never arrived: link that order first,
    // even if the products have changed since
    const found = await call<{ orders: GelatoOrder[] }>(`${ORDERS}:search`, { orderReferenceId: order.id })
    if (found.orders[0]) return await saveSent(orderId, found.orders[0], '')
    // already in WooCommerce from an earlier attempt whose reply never arrived? link it instead of sending again
    if (order.email) {
      const prev = await woo<WooOrder[]>(`orders?search=${encodeURIComponent(order.email)}&per_page=50`)
      const dup = prev.find((w) => (w.meta_data ?? []).some((m) => m.key === '_lcn_order_id' && m.value === order.id))
      if (dup) return await saveWoo(orderId, dup.id)
    }
    const { data: products, error: pErr } = await admin.from('products').select('id,source,skus').in('id', items.map((i) => i.product_id))
    if (pErr) throw pErr
    const byId = new Map((products ?? []).map((p) => [p.id, p]))
    const lines: { product_id: number; variation_id?: number; quantity: number }[] = []
    for (const it of items) {
      const p = byId.get(it.product_id)
      const what = `${it.title}${[it.color, it.size].some(Boolean) ? ` (${[it.color, it.size].filter(Boolean).join(' / ')})` : ''}`
      if (!p) throw new Error(`"${it.title}" was deleted from the shop: place this order in Gelato by hand`)
      if (p.source !== 'gelato') continue
      const sku = (p.skus as Sku[]).find((s) => s.color === it.color && s.size === it.size)
      if (!sku) throw new Error(`Gelato no longer offers ${what}`)
      // the WooCommerce variation's SKU is the Gelato store variant id
      const [v] = await woo<{ id: number; parent_id: number }[]>(`products?sku=${encodeURIComponent(sku.variant_id)}`)
      if (!v) throw new Error(`${what} is not in the WooCommerce store, so Gelato can't print it: place this order in Gelato by hand`)
      lines.push(v.parent_id ? { product_id: v.parent_id, variation_id: v.id, quantity: it.quantity } : { product_id: v.id, quantity: it.quantity })
    }
    if (!lines.length) {
      // only from 'paid': a refund that landed meanwhile stays refunded
      const { error: mErr } = await admin.from('orders').update({ status: 'processing', fulfillment_status: 'manual fulfilment', fulfillment_error: null })
        .eq('id', orderId).eq('status', 'paid')
      if (mErr) throw mErr
      return 'No Gelato items: marked for manual fulfilment'
    }

    const a = (order.shipping_address ?? {}) as Address
    const [first, ...rest] = (a.name ?? '').trim().split(/\s+/)
    const addr = {
      first_name: first || 'Customer', last_name: rest.join(' ') || first || '-', address_1: a.line1 ?? '', address_2: a.line2 ?? '',
      city: a.city ?? '', state: a.state ?? '', postcode: a.postal_code ?? '', country: a.country ?? '', phone: a.phone ?? '',
    }
    // paid on our shop (Stripe); "processing" + set_paid makes Gelato import it straight away
    const w = await woo<WooOrder>('orders', {
      status: 'processing', set_paid: true, payment_method: 'stripe', payment_method_title: 'Card (Little Chick Nest shop)',
      transaction_id: order.stripe_payment_intent_id ?? '', customer_note: `Little Chick Nest shop order ${order.id}`,
      billing: { ...addr, email: order.email ?? '' }, shipping: addr, line_items: lines,
      shipping_lines: [{ method_id: 'flat_rate', method_title: order.shipping_method === 'express' ? 'Express' : 'Standard', total: '0' }],
      meta_data: [{ key: '_lcn_order_id', value: order.id }],
    })
    return await saveWoo(orderId, w.id)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    await admin.from('orders').update({ fulfillment_status: null, fulfillment_error: message.slice(0, 500) }).eq('id', orderId)
    throw e
  }
}

/* ------------------------------------------------------------ stock */

/**
 * Is this colour/size out of stock for delivery to this address? Stock differs per region, so Gelato is asked with the real address.
 * If Gelato doesn't answer, the sale goes ahead: the order is sent later and any problem shows on the admin order page.
 */
export async function isOutOfStock(sku: Sku, quantity: number, a: { line1?: string; city?: string; state?: string; postal_code?: string; country?: string }, email: string): Promise<boolean> {
  try {
    const { quotes } = await call<{ quotes: { shipmentMethods: { shipmentMethodUid: string }[] }[] }>(`${ORDERS}:quote`, {
      orderReferenceId: 'stock-check', customerReferenceId: 'stock-check', currency: 'USD', allowMultipleQuotes: true,
      recipient: { firstName: 'Stock', lastName: 'Check', addressLine1: a.line1, city: a.city, state: a.state, postCode: a.postal_code, country: a.country, email },
      products: [{ itemReferenceId: '1', storeProductVariantId: sku.variant_id, productUid: sku.uid, quantity }],
    }, 1)
    return quotes.some((q) => q.shipmentMethods.some((m) => m.shipmentMethodUid === 'api_out_of_stock'))
  } catch (e) {
    console.error('stock check', e instanceof Error ? e.message : e)
    return false
  }
}
