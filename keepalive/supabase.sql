-- Keep the Render bridge awake from the Supabase project Drift already uses.
-- No new account: pg_cron runs the schedule inside the database and pg_net
-- makes the HTTP call. Run this once in the SQL editor of the project.
--
-- Every five minutes the health endpoint is requested, which is inside Render's
-- fifteen minute idle window. A minted request counts as activity for the
-- database.

create extension if not exists pg_cron with schema extensions;
create extension if not exists pg_net with schema extensions;

select cron.schedule(
  'render-keepalive',
  '*/5 * * * *',
  $job$
  select net.http_get(
    url := 'https://study-notes-api-l2jv.onrender.com/health',
    timeout_milliseconds := 90000
  )
  $job$
);

-- Check it:
--   select jobid, jobname, schedule, active from cron.job;
--   select id, status_code, created from net._http_response order by id desc limit 5;
--
-- Remove it:
--   select cron.unschedule('render-keepalive');
