// A Cloudflare Worker cron that keeps the Render bridge awake.
//
// Render's free tier sleeps a service after 15 quiet minutes, so the cron is
// every ten: two windows of headroom instead of one, and a late tick still lands
// inside. GitHub's
// scheduled Actions are delayed, dropped under load, and disabled after 60
// days without a commit, so this runs on a cron trigger instead: free plan,
// one request every ten minutes, no card.
//
//   wrangler deploy keepalive/worker.js --name duckai-keepalive
//
// `GET /` also answers on demand, so an external monitor can call it too.

const HEALTH = "https://study-notes-api-l2jv.onrender.com/health";
const TIMEOUT_MS = 90_000;

async function ping() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(HEALTH, { signal: controller.signal });
    return { ok: response.ok, status: response.status };
  } catch (error) {
    return { ok: false, status: 0, detail: String(error) };
  } finally {
    clearTimeout(timer);
  }
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(ping().then((result) => console.log("keepalive", JSON.stringify(result))));
  },
  async fetch() {
    const result = await ping();
    return Response.json(result, { status: result.ok ? 200 : 502 });
  }
};
