-- 2-hour cancel window + charging in the shopper's own currency.
--
-- A paid order is held for `cancel_window_minutes` (default 120) before it goes to Gelato. The customer can cancel
-- (and is refunded in full) until `place_at`; a per-minute cron then places due orders. Every "is it still in time?"
-- decision is made here, by the database clock, in a single UPDATE, so cancelling and placing can never both win.

alter table public.orders
  add column if not exists paid_at          timestamptz,
  add column if not exists place_at         timestamptz,
  add column if not exists cancelled_at     timestamptz,
  add column if not exists stripe_refund_id text,
  add column if not exists fx_rate          numeric not null default 1 check (fx_rate > 0);

comment on column public.orders.paid_at is 'When the payment was confirmed (database clock)';
comment on column public.orders.place_at is 'Earliest moment the order is sent to Gelato; until then the customer may cancel. NULL = no hold (orders paid before the cancel window existed, test orders)';
comment on column public.orders.cancelled_at is 'When the customer cancelled inside the cancel window';
comment on column public.orders.stripe_refund_id is 'Stripe refund made when the customer cancelled';
comment on column public.orders.fx_rate is 'USD per 1 unit of `currency` when the order was priced (1 for USD); total_amount * fx_rate = value in USD';

alter table public.store_settings
  add column if not exists cancel_window_minutes integer not null default 120 check (cancel_window_minutes between 0 and 1440);
comment on column public.store_settings.cancel_window_minutes is 'How long a paid order can be cancelled before it is sent to Gelato (0 = send straight away)';

create index if not exists orders_due_idx on public.orders (place_at) where status = 'paid' and gelato_order_id is null;

-- the window starts the moment an order becomes paid, whichever code path marks it so
create or replace function private.start_cancel_window() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  becoming_paid boolean;
begin
  -- OLD does not exist on INSERT, so it is only read in the UPDATE branch
  if tg_op = 'INSERT' then
    becoming_paid := new.status = 'paid';
  else
    becoming_paid := new.status = 'paid' and old.status is distinct from 'paid';
  end if;
  if becoming_paid and new.paid_at is null then
    new.paid_at := now();
    if not new.is_test and new.place_at is null then
      new.place_at := now() + make_interval(mins => (select cancel_window_minutes from public.store_settings where id = 1));
    end if;
  end if;
  return new;
end $$;

drop trigger if exists orders_cancel_window on public.orders;
create trigger orders_cancel_window before insert or update on public.orders
  for each row execute function private.start_cancel_window();

-- the sender claims an order for Gelato: only paid, real, unsent orders whose hold is over (or that an admin forces)
create or replace function public.claim_order(p_id uuid, p_force boolean default false)
returns setof public.orders language sql security definer set search_path = '' as $$
  update public.orders set fulfillment_status = 'sending'
  where id = p_id and status = 'paid' and not is_test and gelato_order_id is null
    and (p_force or place_at is null or place_at <= now())
    and (fulfillment_status is distinct from 'sending' or updated_at < now() - interval '10 minutes')
  returning *;
$$;

-- the customer's cancel: only their own paid order, not yet sent, while the hold lasts
create or replace function public.claim_cancel(p_id uuid, p_user uuid)
returns setof public.orders language sql security definer set search_path = '' as $$
  update public.orders
     set status = 'cancelled', cancelled_at = now(), fulfillment_status = 'refund pending', fulfillment_error = null
  where id = p_id and user_id = p_user and status = 'paid' and not is_test and gelato_order_id is null
    and place_at > now()
    and fulfillment_status is distinct from 'sending'
  returning *;
$$;

revoke execute on function public.claim_order(uuid, boolean), public.claim_cancel(uuid, uuid) from public, anon, authenticated;
grant execute on function public.claim_order(uuid, boolean), public.claim_cancel(uuid, uuid) to service_role;

-- the browser compares its countdown with the server clock, not its own (a wrong device clock must not change anything)
create or replace function public.server_time() returns timestamptz
language sql stable set search_path = '' as $$ select now() $$;
grant execute on function public.server_time() to anon, authenticated;

-- orders are in different currencies now: revenue is reported in USD value
create or replace function public.admin_daily_sales(p_days integer default 30)
returns table(day date, revenue numeric, orders integer)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_admin() then raise exception 'forbidden' using errcode = '42501'; end if;
  return query
    select d::date, coalesce(sum(o.total_amount * o.fx_rate), 0), count(o.id)::int
    from generate_series(current_date - (least(greatest(p_days, 1), 365) - 1), current_date, interval '1 day') d
    left join public.orders o
      on o.created_at::date = d::date
     and o.status in ('paid','processing','printing','shipped','delivered')
    group by d order by d;
end $$;
