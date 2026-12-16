# keepalive

A Cloudflare Worker cron that pings the bridge's `/health` every five minutes,
so Render's free tier does not sleep it. It replaces the GitHub Actions
keepalive, whose schedule is delayed or dropped under load and is disabled
after 60 days without a commit.

```bash
npx wrangler deploy --config keepalive/wrangler.toml
```

`GET /` on the worker pings immediately and reports the result.
