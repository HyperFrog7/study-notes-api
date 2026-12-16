# keepalive

A Cloudflare Worker cron that pings the bridge's `/health` every ten minutes,
so Render's free tier does not sleep it. Render sleeps at fifteen, so a late tick
still lands inside the window. It replaces the GitHub Actions
keepalive, whose schedule is delayed or dropped under load and is disabled
after 60 days without a commit.

```bash
npx wrangler deploy --config keepalive/wrangler.toml
```

`GET /` on the worker pings immediately and reports the result.
