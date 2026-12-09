// Public product feed (CSV) for the Meta catalogue. Meta fetches it on a schedule.
// One row per product; id = product id, the same id the Meta Pixel sends as content_ids.
const SHOP = 'https://littlechicknest.com/shop/#/product/'

type Variant = { color: string; images?: string[] }
type Row = { id: string; title: string; description: string | null; category: string; price: number; variants: Variant[] }

const cell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`
// Meta wants JPG/PNG; our photos are WebP, so wsrv.nl (already used by the shop) converts them
const jpg = (u: string) => `https://wsrv.nl/?url=${encodeURIComponent(u)}&output=jpg&w=1080&q=85`

export function toCsv(rows: Row[]): string {
  const head = ['id', 'title', 'description', 'availability', 'condition', 'price', 'link', 'image_link', 'additional_image_link', 'brand', 'product_type']
  const lines = rows.filter((r) => r.price > 0).flatMap((r) => {
    const imgs = r.variants.flatMap((v) => v.images ?? []).filter((u) => /^https:\/\//.test(u))
    if (!imgs.length) return []
    return [[
      r.id, r.title.slice(0, 200), (r.description || r.title).replace(/\s*\n+\s*/g, ' · ').slice(0, 9999), 'in stock', 'new',
      `${r.price.toFixed(2)} USD`, SHOP + r.id, jpg(imgs[0]), imgs.slice(1, 6).map(jpg).join(','), 'Little Chick Nest', r.category,
    ].map(cell).join(',')]
  })
  return [head.join(','), ...lines].join('\n') + '\n'
}

Deno.serve(async (req) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405 })
  const url = Deno.env.get('SUPABASE_URL')!, key = Deno.env.get('SUPABASE_ANON_KEY')!
  const res = await fetch(`${url}/rest/v1/rpc/shop_products`, { method: 'POST', headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: '{}' })
  if (!res.ok) return new Response('Feed unavailable', { status: 502 })
  return new Response(toCsv(await res.json()), {
    headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
  })
})
