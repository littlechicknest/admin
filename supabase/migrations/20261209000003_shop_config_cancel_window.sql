-- The shop shows how long an order can be cancelled for ("2 hours"), so it reads the setting instead of hard-coding it.
-- A function's result columns cannot change in place: drop and recreate (one transaction, same grants as before).
drop function if exists public.shop_config();

create function public.shop_config()
returns table(shipping_zones jsonb, checkout_mode text, site_images jsonb, show_unisex boolean, cancel_window_minutes integer)
language sql stable security definer set search_path = ''
as $$ select shipping_zones, checkout_mode, site_images, show_unisex, cancel_window_minutes from public.store_settings where id = 1 $$;

grant execute on function public.shop_config() to anon, authenticated, service_role;
