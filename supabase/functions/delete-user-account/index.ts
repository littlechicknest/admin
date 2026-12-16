// Self-service account deletion. Deleting the auth user cascades to profiles and reviews;
// orders keep their accounting record with user_id set to null.
import Stripe from 'npm:stripe@17.7.0'
import { stripe } from '../_shared/stripe.ts'
import { admin, cors, fail, getUser, json } from '../_shared/util.ts'

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(req) })
  if (req.method !== 'POST') return fail(req, 405, 'Method not allowed')

  const user = await getUser(req)
  if (!user) return fail(req, 401, 'Please sign in again.')

  const { data: profile, error: roleErr } = await admin.from('profiles').select('role').eq('id', user.id).maybeSingle()
  if (roleErr) {
    console.error('delete user: role lookup', roleErr.message)
    return fail(req, 500, 'Could not delete your account right now. Please try again.')
  }
  if (profile?.role === 'admin') return fail(req, 403, 'Admin accounts must be removed by another admin in Supabase.')

  // Premium (bought on the website; its table comes from the `main` repository) must never be charged again after this.
  // "Do not renew" is set first because it can be undone: if the deletion fails, the member keeps what they paid for.
  const { data: member, error: memberErr } = await admin.from('web_memberships').select('stripe_subscription').eq('user_id', user.id).maybeSingle()
  if (memberErr) {
    console.error('delete user: membership', memberErr.message)
    return fail(req, 500, 'Could not delete your account. Please try again.')
  }
  let sub: Stripe.Subscription | null = null
  if (member?.stripe_subscription) {
    try {
      sub = await stripe.subscriptions.retrieve(member.stripe_subscription)
      if (['canceled', 'incomplete_expired'].includes(sub.status)) sub = null // already over
      else if (!sub.cancel_at_period_end) await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true })
    } catch (e) { // also when Stripe does not know it: that means a wrong Stripe key, not that the payments stopped
      console.error('stop subscription', user.id, e instanceof Error ? e.message : e)
      return fail(req, 502, 'We could not stop your Premium payments just now, so your account has NOT been deleted. Please try again in a moment, or contact us.')
    }
  }

  const { error } = await admin.auth.admin.deleteUser(user.id)
  if (error) {
    console.error('delete user', error.message)
    if (sub && !sub.cancel_at_period_end) {
      await stripe.subscriptions.update(sub.id, { cancel_at_period_end: false }).catch((e) => console.error('undo stop subscription', sub!.id, e.message))
    }
    return fail(req, 500, 'Could not delete your account, so nothing was changed. Please try again, or contact us.')
  }

  // the account is gone; what follows can only be logged
  if (sub) {
    await stripe.subscriptions.cancel(sub.id).catch((e) => console.error('end subscription (it will not renew)', sub!.id, e.message))
    const { error: noteErr } = await admin.from('web_subscription_events').insert({
      id: `account-deleted-${sub.id}`, email: user.email ?? '', kind: 'ended', detail: 'Deleted their account', stripe_subscription: sub.id,
    })
    if (noteErr) console.error('delete user: history', noteErr.message)
  }
  if (user.email) {
    const { error: subErr } = await admin.from('newsletter_subscribers').delete().eq('email', user.email.toLowerCase())
    if (subErr) console.error('delete user: newsletter', subErr.message)
  }
  return json(req, { ok: true })
})
