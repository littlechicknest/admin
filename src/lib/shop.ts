import type { Json } from './database.types'

const ON_DOMAIN = typeof location !== 'undefined' && /(^|\.)littlechicknest\.com$/.test(location.hostname)
/** On littlechicknest.com the links stay on the domain; until the move, the GitHub copy links to the GitHub copies. */
export const SHOP_URL = ON_DOMAIN ? 'https://littlechicknest.com/shop/' : 'https://littlechicknest.github.io/littlechicknest/'
export const WEBSITE_ADMIN = ON_DOMAIN ? '/panel-admin/' : 'https://littlechicknest.github.io/main-admin/'

export const CATEGORIES = ['Men', 'Women', 'Kids', 'Accessories'] as const
/** Every category a product can be in (the database allows exactly these). Unisex shows under both Men and Women. */
export const ALL_CATEGORIES = ['Men', 'Women', 'Unisex', 'Kids', 'Accessories'] as const
/** `option` names what `sizes` holds when it isn't sizes (e.g. a design choice). */
export type Variant = { color: string; hex?: string; option?: string; sizes: string[]; images: string[] }

export type OrderItem = {
  product_id: string
  title: string
  color: string | null
  size: string | null
  quantity: number
  unit_price: number
  image: string | null
}

const FORMATS: Record<string, Intl.NumberFormat> = {
  USD: new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }),
  GBP: new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }),
  EUR: new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }),
}
/** US dollars: catalog prices and the revenue totals are always in USD. */
export const formatMoney = (n: number | string | null | undefined) => FORMATS.USD.format(Number(n ?? 0))
/** An amount stored on an order, in the currency that order was paid in (the database keeps it as "gbp"). */
export const orderMoney = (n: number | string | null | undefined, currency: string | null | undefined) =>
  (FORMATS[String(currency ?? 'usd').toUpperCase()] ?? FORMATS.USD).format(Number(n ?? 0))

/** PostgreSQL sends microseconds ("…:11.123456+00:00", or "+00" with a space) and some browsers only read ISO with milliseconds. NaN if unreadable. */
export const parseTime = (iso: string) => Date.parse(iso.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1').replace(/([+-]\d{2})$/, '$1:00'))

/** 6125000 -> "1h 42m 05s", 125000 -> "2m 05s", 9000 -> "9s" (never shows 0s while there is still time) */
export function formatLeft(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60
  const two = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}h ${two(m)}m ${two(r)}s` : m > 0 ? `${m}m ${two(r)}s` : `${r}s`
}

/** "Wed 9 Dec, 4:35 PM GMT": a moment in the viewer's own time zone, with the zone named so nobody has to guess. */
export const formatMoment = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })

/** A paid order still waiting to go to Gelato: it has a send time and has not been sent. Returns that time (ms). */
export const heldUntil = (o: { status: string; is_test: boolean; gelato_order_id: string | null; place_at: string | null }) => {
  const at = o.status === 'paid' && !o.is_test && !o.gelato_order_id && o.place_at ? parseTime(o.place_at) : NaN
  return Number.isFinite(at) ? at : null
}

/** Same formula as public.product_price() in SQL; used only for the admin live preview. */
export const marginPrice = (base: number, marginPercent: number) =>
  Math.round(Math.round(base * 100) * (100 + marginPercent) / 100) / 100

/** Lowest shop price of a product: the Gelato retail price per colour/size, else cost + margin; own products have one price. */
export function fromPrice(p: { source: string; manual_price: number | null; base_price: number | null; skus: Json }, margin: number) {
  if (p.source === 'manual') return Number(p.manual_price ?? 0)
  const skus = Array.isArray(p.skus) ? (p.skus as { cost?: number; price?: number }[]) : []
  const prices = skus.map((s) => (Number(s.price) > 0 ? Number(s.price) : marginPrice(Number(s.cost ?? 0), margin))).filter((n) => n > 0)
  return prices.length ? Math.min(...prices) : marginPrice(Number(p.base_price ?? 0), margin)
}

export const asVariants = (v: Json): Variant[] =>
  Array.isArray(v)
    ? v.flatMap((x) => {
        if (!x || typeof x !== 'object' || Array.isArray(x)) return []
        const o = x as Record<string, Json | undefined>
        if (typeof o.color !== 'string' || !o.color) return []
        return [{
          color: o.color,
          hex: typeof o.hex === 'string' ? o.hex : undefined,
          option: typeof o.option === 'string' ? o.option : undefined,
          sizes: Array.isArray(o.sizes) ? o.sizes.filter((s): s is string => typeof s === 'string') : [],
          images: Array.isArray(o.images) ? o.images.filter((s): s is string => typeof s === 'string') : [],
        }]
      })
    : []

export const asItems = (v: Json): OrderItem[] => (Array.isArray(v) ? (v as unknown as OrderItem[]) : [])

export const STATUS_LABEL: Record<string, string> = {
  pending: 'Awaiting payment',
  paid: 'Paid',
  processing: 'Processing',
  printing: 'Printing',
  shipped: 'Shipped',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
  refunded: 'Refunded',
}
export const ALL_STATUSES = Object.keys(STATUS_LABEL)

export const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })

/** Only allow http(s) URLs into src/href attributes. */
export const safeUrl = (u: string | null | undefined) => (u && /^https?:\/\//i.test(u) ? u : null)

/** Image source: full http(s) URLs, or a path to a file shipped with the shop (e.g. "products/cap.webp"). */
export const imgSrc = (u: string | null | undefined) =>
  safeUrl(u) ?? (u && /^[a-z0-9][\w\-/]*\.(webp|png|jpe?g|avif)$/i.test(u) ? SHOP_URL + u : null)
