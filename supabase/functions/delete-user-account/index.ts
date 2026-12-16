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

  // a website Premium subscription must stop first: without an account nobody could cancel it, and Stripe would keep charging
  const { data: member, error: memberErr } = await admin.from('web_memberships').select('status,stripe_subscription').eq('user_id', user.id).maybeSingle()
  if (memberErr) return fail(req, 500, 'Could not delete your account. Please try again.')
  if (member?.stripe_subscription && !['canceled', 'incomplete_expired'].includes(member.status)) {
    try {
      await stripe.subscriptions.cancel(member.stripe_subscription)
    } catch (e) {
      if (!(e instanceof Stripe.errors.StripeError && e.code === 'resource_missing')) { // missing = already over
        console.error('cancel subscription', user.id, e instanceof Error ? e.message : e)
        return fail(req, 502, 'We could not stop your Premium payments just now, so your account has NOT been deleted. Please try again in a moment, or contact us.')
      }
    }
    // for the admin's member history; the payments have stopped, so a failed note must not block the deletion
    const { error: noteErr } = await admin.from('web_subscription_events').upsert({
      id: `account-deleted-${member.stripe_subscription}`, user_id: user.id, email: user.email ?? '', kind: 'cancel_requested', detail: 'Deleted their account', stripe_subscription: member.stripe_subscription,
    })
    if (noteErr) console.error('delete user: history', noteErr.message)
  }

  if (user.email) {
    const { error: subErr } = await admin.from('newsletter_subscribers').delete().eq('email', user.email.toLowerCase())
    if (subErr) {
      console.error('delete user: newsletter', subErr.message)
      return fail(req, 500, 'Could not delete your account. Please contact us.')
    }
  }
  const { error } = await admin.auth.admin.deleteUser(user.id)
  if (error) {
    console.error('delete user', error.message)
    return fail(req, 500, 'Could not delete your account. Please contact us.')
  }
  return json(req, { ok: true })
})
