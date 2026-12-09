// Money rules shared by the checkout function (and copied, with the same test vectors, into the shop's src/lib/currency.ts).
// Prices are stored in USD. Shoppers see and pay in USD, GBP or EUR: the shop converts each unit price and the delivery
// price ONCE, to whole cents, and everything else is a sum of those cents. Browser and server must do exactly the same.

export type Currency = 'USD' | 'GBP' | 'EUR'
export const CURRENCIES: Currency[] = ['USD', 'GBP', 'EUR']

export const round2 = (n: number) => Math.round(n * 100) / 100

/** A USD amount in another currency, to the cent. `rate` = USD per 1 unit of that currency (e.g. GBP 1.396). */
export const convert = (usd: number, rate: number) => round2(usd / rate)

/** Usable rates only: Gelato's rate between two major currencies is always in this band. */
export const goodRate = (r: unknown): r is number => typeof r === 'number' && r > 0.1 && r < 10

export const isCurrency = (c: unknown): c is Currency => typeof c === 'string' && (CURRENCIES as string[]).includes(c)

/** Whole cents: the unit Stripe takes. */
export const cents = (amount: number) => Math.round(amount * 100)
