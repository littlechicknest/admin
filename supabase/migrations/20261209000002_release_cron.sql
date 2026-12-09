-- Every minute: place the orders whose cancel window is over (the 15-minute sync still catches anything missed).
-- Applied only after the sync-order-status function that understands {"release": true} was deployed:
-- an older version would run a full Gelato sync on every call.
select cron.schedule('release-held-orders', '* * * * *', $$
  select net.http_post(
    url := 'https://groyltayfbxzsalzvsai.supabase.co/functions/v1/sync-order-status',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')),
    body := '{"release": true}'::jsonb,
    timeout_milliseconds := 55000)
$$);
