#!/usr/bin/env node
// A local bridge to duck.ai, for the case a hosted relay cannot serve.
//
// duck.ai answers its chat endpoint only to a real browser: the challenge in
// `x-vqd-hash-1` can be computed anywhere, but a request replayed from Node, or
// from curl-impersonate, still answers 418 because the gate is the browser's TLS
// and HTTP2 fingerprint. No edge function can produce that fingerprint, so the
// only honest way to use duck.ai's free models is to let a real browser on this
// machine make the call.
//
// That browser is also the captcha surface. If duck.ai asks for one, the window
// is right there: solve it, and the next request goes through. The profile is
// kept in `.duckai-bridge/`, so a solve survives a restart.
//
// What it serves, on 127.0.0.1:5188 by default, is OpenAI-shaped:
//
//   GET  /v1/models                 → the free models duck.ai lists
//   POST /v1/chat/completions       → SSE by default, JSON with {"stream":false}
//
// Usage: pnpm duckai:bridge [--port 5188] [--host 127.0.0.1] [--profile <dir>]
//        [--headless] [--chromium /path/to/chrome]
//
// Environment: PORT, HOST, BRIDGE_TOKEN, CHROMIUM_PATH, PROFILE_DIR, CHROMIUM_PROXY.
//
// A container runs it headless and publishes it:
//   docker build -f scripts/duckai-bridge.Dockerfile -t duckai-bridge .
//   docker run -p 8080:8080 -e BRIDGE_TOKEN=... duckai-bridge
// Then point Drift at it with FREE_AI_UPSTREAM.

import { createServer } from "node:http";
import { existsSync, mkdirSync } from "node:fs";

// The bridge is imported by the repo (where @playwright/test is installed) and
// by the container (where playwright is), so neither name is required.
const { chromium } = await import("playwright").catch(() => import("@playwright/test"));

const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : (args[index + 1] ?? fallback);
}
const PORT = Number(flag("port", process.env.PORT ?? "5188"));
const HOST = flag("host", process.env.HOST ?? "127.0.0.1");
const PROFILE = flag("profile", process.env.PROFILE_DIR ?? ".duckai-bridge");
const HEADLESS = args.includes("--headless");
/** The repo pins /usr/bin/chromium; a Playwright image ships its own. */
const CHROMIUM = flag("chromium", process.env.CHROMIUM_PATH ?? "/usr/bin/chromium");
/** When set, every API call must carry it. A public bridge is a free LLM. */
const TOKEN = process.env.BRIDGE_TOKEN ?? "";
/**
 * Optional egress proxy for Chromium (`http://user:pass@host:port` or
 * `socks5://host:port`). DuckDuckGo drops TCP from some cloud ranges, Render's
 * included, so a host that cannot reach duck.ai can point the browser at a
 * proxy that can.
 */
const PROXY_RAW = process.env.CHROMIUM_PROXY ?? "";
/**
 * duck.ai now answers a rate-limited session with a Turnstile gate message
 * instead of an answer. When the gate cannot be cleared, the same request can
 * still be answered by Pollinations (free, keyless, same model family) so a
 * client gets a reply rather than a wall. `DUCKAI_FALLBACK=0` turns that off
 * and a client sees the gate instead.
 */
const FALLBACK = process.env.DUCKAI_FALLBACK !== "0";
/**
 * duck.ai's free tier gates a session that is used too fast, so the bridge
 * leaves a gap between calls instead of firing them back to back. The queue is
 * serial anyway; this only decides how soon the next one may start.
 */
const MIN_GAP_MS = Number(process.env.DUCKAI_MIN_GAP_MS ?? "2500");
/** Logs the raw stream so a tool call or an image frame can be inspected. */
const DEBUG = process.env.DUCKAI_DEBUG === "1";
const FALLBACK_URL = "https://text.pollinations.ai/openai";
const FALLBACK_MODEL = "openai";
const ORIGIN = "https://duck.ai";
const DEFAULT_MODEL = "gpt-6-luna";

/** duck.ai's anti-bot gate names Turnstile when a session is used up. */
const HUMAN_GATE = /turnstile|captcha|verify (?:that )?you are (?:a )?human|not a robot/i;

/**
 * The models duck.ai serves on its free tier, read from
 * `GET /duckchat/v1/models` where `accessTier` contains `free` and the visitor
 * has access. Kept as a constant because the bridge should answer a model list
 * even while the browser is closed.
 */
const MODELS = [
  { id: "gpt-6-luna", name: "GPT-6 Luna", images: true },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", images: true },
  { id: "gpt-5.4-mini", name: "GPT-5.4 mini", images: true },
  { id: "mistral-small-2603", name: "Mistral Small 4", images: false },
  { id: "tinfoil/gpt-oss-120b", name: "gpt-oss 120B", images: false },
  { id: "tinfoil/gemma4-31b", name: "Gemma 4 31B", images: true },
  // Signed-out gemini.google.com answers from this machine, so the same
  // browser carries it: a second tab is driven through its own composer
  // because Google publishes no endpoint a page can call.
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", images: true, lane: "gemini" }
];

/**
 * The chat body duck.ai's own page sends, minus the resumable-stream key.
 * `canUseTools` is what lets the model call WebSearch and GenerateImage; the
 * generated picture arrives as a `generate-image` frame with raw base64.
 */
const CHAT_BODY = (model, messages) => ({
  model,
  messages,
  canUseTools: true,
  reasoningEffort: "none",
  replySuggestionsVersion: 1,
  canShowGreeting: false
});

function proxyOption() {
  if (PROXY_RAW === "") {
    return {};
  }
  try {
    const url = new URL(PROXY_RAW);
    const proxy = { server: `${url.protocol}//${url.host}` };
    if (url.username !== "") {
      proxy.username = decodeURIComponent(url.username);
      proxy.password = decodeURIComponent(url.password);
    }
    return { proxy };
  } catch {
    console.log("duckai-bridge: CHROMIUM_PROXY is not a URL, ignoring it");
    return {};
  }
}

let browser = null;
let page = null;
let geminiPage = null;
let queue = Promise.resolve();
let lastCallAt = 0;

/** One browser, one tab, one request at a time: the tab is the session. */
async function ensurePage() {
  if (page !== null && !page.isClosed()) {
    return page;
  }
  mkdirSync(PROFILE, { recursive: true });
  console.log("duckai-bridge: starting browser");
  browser = await chromium.launchPersistentContext(PROFILE, {
    headless: HEADLESS,
    ...(existsSync(CHROMIUM) ? { executablePath: CHROMIUM } : {}),
    ...proxyOption(),
    viewport: { width: 1280, height: 900 },
    locale: "en-US",
    args: ["--disable-blink-features=AutomationControlled", "--disable-dev-shm-usage"]
  });
  page = browser.pages()[0] ?? (await browser.newPage());
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      console.log(`duckai-bridge: navigated ${frame.url()}`);
    }
  });
  try {
    // A free Render instance has 0.1 CPU, so duck.ai's bundle can need more
    // than a minute to parse; wait for the document, then the load event.
    await page.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: 180_000 });
    await page.waitForLoadState("load", { timeout: 120_000 }).catch(() => {
      console.log("duckai-bridge: load event still pending, carrying on");
    });
    // The app needs a moment to register its service worker and mint a
    // session; a request fired before that reads a jar without it and gets 418.
    await page.waitForTimeout(2500);
  } catch (error) {
    console.log(`duckai-bridge: page load failed: ${String(error)}`);
    // A failed navigation must not leave a browser behind; the next request
    // starts clean instead of reusing a half-loaded page.
    await browser.close().catch(() => undefined);
    browser = null;
    page = null;
    throw error;
  }
  console.log(`duckai-bridge: the window is open (${page.url()}). If it shows a captcha, solve it there.`);
  return page;
}

/**
 * Asks duck.ai from inside its own page, so the request carries the browser's
 * TLS, cookies and fingerprint. The challenge is computed here too: the page's
 * own bundle does the same thing, and doing it in this context keeps one
 * implementation instead of trusting the app to expose one.
 */
async function ask(model, messages) {
  let result = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const tab = await ensurePage();
    try {
      result = await evaluateAsk(tab, model, messages);
    } catch (error) {
      const message = String(error);
      console.log(`duckai-bridge: evaluate failed: ${message}`);
      if (/Execution context was destroyed|Target closed|navigation/i.test(message)) {
        await browser?.close().catch(() => undefined);
        browser = null;
        page = null;
        continue;
      }
      throw error;
    }
    // A missing challenge or a gate is the session, not the request: a fresh
    // document (and its cookie jar) is the only thing that clears it, and a
    // rate-limited address needs a little time before it answers again.
    const gated = HUMAN_GATE.test(result.body) || result.error === "no challenge";
    if (result.status === 200 && !gated) {
      return result;
    }
    console.log(
      `duckai-bridge: attempt ${attempt + 1} answered ${result.status}` +
        `${gated ? " (gate)" : ""}${result.body === "" ? "" : `: ${result.body.slice(0, 160)}`}`
    );
    if (attempt === 1) {
      return result;
    }
    // Reload rather than relaunch: the profile is persistent, so a fresh
    // browser would carry the same cookies and cost another slow boot.
    await page?.reload({ waitUntil: "domcontentloaded", timeout: 180_000 }).catch(() => {
      browser?.close().catch(() => undefined);
      browser = null;
      page = null;
    });
    await new Promise((resolve) => setTimeout(resolve, result.status === 429 ? 4_000 : 1_500));
  }
  return result ?? { status: 0, body: "", error: "duck.ai page never settled" };
}

function evaluateAsk(tab, model, messages) {
  return tab.evaluate(
    async ({ model, messages, body, origin }) => {
      const hash = async (raw) => {
        const digest = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(String(raw))
        );
        return btoa(String.fromCharCode(...new Uint8Array(digest)));
      };

      const status = await fetch("/duckchat/v1/status", {
        headers: { "x-vqd-accept": "1" }
      });
      const challenge = status.headers.get("x-vqd-hash-1");
      if (status.status !== 200 || challenge === null) {
        return {
          status: status.status,
          body: await status.text().catch(() => ""),
          error: "no challenge"
        };
      }
      let out;
      try {
        out = await (0, eval)(atob(challenge));
      } catch (error) {
        return { status: 0, body: "", error: `challenge failed: ${String(error)}` };
      }
      const jsa = {
        server_hashes: out.server_hashes,
        client_hashes: await Promise.all(out.client_hashes.map(hash)),
        signals: {},
        meta: {
          ...out.meta,
          origin,
          stack: new Error().stack ?? "",
          duration: "66"
        }
      };
      const response = await fetch("/duckchat/v1/chat", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          "x-vqd-hash-1": btoa(JSON.stringify(jsa)),
          "x-duckai-tool-approval": "web-search",
          "x-duckai-consent-purposes": "user-location,image-generation,web-search"
        },
        body: JSON.stringify(body)
      });
      return { status: response.status, body: await response.text(), error: "" };
    },
    { model, messages, body: CHAT_BODY(model, normalizeMessages(messages)), origin: ORIGIN }
  );
}

/**
 * duck.ai accepts user and assistant turns but answers 400 to a `system` role.
 * Fold system messages into the first user turn so an OpenAI-shaped caller
 * (Drift sends its persona that way) still works.
 */
function normalizeMessages(messages) {
  const system = [];
  const turns = [];
  for (const message of messages) {
    const content = Array.isArray(message?.content)
      ? message.content
          .map((part) => (typeof part?.text === "string" ? part.text : ""))
          .join("\n")
      : String(message?.content ?? "");
    const text = content.trim();
    if (text === "") {
      continue;
    }
    if (message?.role === "system") {
      system.push(text);
      continue;
    }
    turns.push({ role: message?.role === "assistant" ? "assistant" : "user", content: text });
  }
  if (system.length > 0) {
    const instructions = system.join("\n");
    const firstUser = turns.findIndex((turn) => turn.role === "user");
    if (firstUser === -1) {
      turns.unshift({ role: "user", content: `Instructions: ${instructions}` });
    } else {
      turns[firstUser] = {
        ...turns[firstUser],
        content: `Instructions: ${instructions}\n\n${turns[firstUser].content}`
      };
    }
  }
  return turns;
}

/**
 * duck.ai streams `data: {"message":"…"}` frames; join the deltas. An error
 * frame also carries a `message`, and a gate puts its refusal there, so a frame
 * whose action is `error` is a failure and never part of the answer.
 */
function readAnswer(body) {
  let text = "";
  let error = "";
  const images = [];
  for (const line of body.split("\n")) {
    if (!line.startsWith("data: ")) {
      continue;
    }
    const payload = line.slice(6).trim();
    if (payload === "" || payload === "[DONE]") {
      continue;
    }
    try {
      const event = JSON.parse(payload);
      if (event !== null && typeof event === "object" && event.action === "error") {
        if (typeof event.message === "string" && event.message.trim() !== "") {
          error = event.message;
        } else if (typeof event.type === "string") {
          error = `duck.ai refused the request (${event.type})`;
        }
        continue;
      }
      if (typeof event?.message === "string") {
        text += event.message;
      } else if (typeof event?.answer === "string" && event?.action === "success") {
        text += event.answer;
      }
      // Image generation arrives as UI frames: a title, then the finished
      // picture as raw base64 (no data: prefix). The image carries no text, so
      // without this it reads as an empty answer.
      if (event?.name === "generate-image" && typeof event?.data === "object" && event.data !== null) {
        const data = event.data;
        if (typeof data.title === "string" && data.title.trim() !== "") {
          images.push({ alt: data.title.trim(), src: "" });
        }
        if (data.status === "success" && typeof data.b64Image === "string" && data.b64Image !== "") {
          const head = data.b64Image.slice(0, 8);
          const mime = head.startsWith("iVBOR")
            ? "image/png"
            : head.startsWith("UklGR")
              ? "image/webp"
              : "image/jpeg";
          const target = images.length === 0 ? { alt: "generated image", src: "" } : images[images.length - 1];
          target.src = `data:${mime};base64,${data.b64Image}`;
        }
      }
    } catch {
      // A frame the parser cannot read is not an answer; the next one may be.
    }
  }
  // Grounded answers carry `<citation src="4"></citation>` markers; the text
  // already names the source, and the tag would render as literal markup.
  text = text.replace(/<\/?citation[^>]*>/gi, "");
  return { text, error, images: images.filter((image) => image.src !== "") };
}

/** The free fallback, so a used-up duck.ai session is not a wall. */
async function askFallback(messages, signal) {
  const response = await fetch(FALLBACK_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: FALLBACK_MODEL,
      messages: normalizeMessages(messages),
      stream: false,
      referrer: "drift"
    }),
    signal
  });
  if (!response.ok) {
    return { ok: false, status: response.status };
  }
  const payload = await response.json().catch(() => null);
  const text = payload?.choices?.[0]?.message?.content;
  return typeof text === "string" && text.trim() !== ""
    ? { ok: true, text: text.trim() }
    : { ok: false, status: 502 };
}

function send(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "content-length": Buffer.byteLength(body)
  });
  response.end(body);
}

/**
 * Signed-out gemini.google.com/app has a composer but no public endpoint, so
 * the lane drives the page itself: a fresh chat per call (no shared history
 * between callers), the folded prompt typed into the box, the send button
 * pressed, and the last `model-response` read until it stops changing.
 */
async function ensureGeminiPage() {
  await ensurePage();
  if (geminiPage !== null && !geminiPage.isClosed()) {
    return geminiPage;
  }
  console.log("duckai-bridge: opening gemini.google.com");
  geminiPage = await browser.newPage();
  await geminiPage.goto("https://gemini.google.com/app", {
    waitUntil: "domcontentloaded",
    timeout: 180_000
  });
  await geminiPage.waitForTimeout(2500);
  return geminiPage;
}

async function askGemini(messages) {
  const tab = await ensureGeminiPage();
  const prompt = historyPrompt(messages);
  await tab.goto("https://gemini.google.com/app", {
    waitUntil: "domcontentloaded",
    timeout: 180_000
  });
  const box = await tab.waitForSelector('div[contenteditable="true"]', { timeout: 90_000 });
  await tab.waitForTimeout(600);
  await box.click();
  await tab.keyboard.insertText(prompt);
  await tab.waitForTimeout(300);
  const send = await tab.$('button[aria-label*="Send" i]');
  if (send !== null) {
    await send.click();
  } else {
    await tab.keyboard.press("Enter");
  }
  let last = "";
  let stable = 0;
  const until = Date.now() + 180_000;
  await tab.waitForTimeout(1200);
  while (Date.now() < until) {
    const state = await tab.evaluate(() => {
      const replies = Array.from(document.querySelectorAll("model-response"));
      const last = replies[replies.length - 1];
      const body = last?.querySelector(".model-response-text") ?? last;
      const text =
        body === undefined || body === null
          ? ""
          : String(body.innerText ?? body.textContent ?? "")
              .replace(/^Gemini said\s*/i, "")
              .trim();
      const busy = document.querySelector('button[aria-label*="Stop" i]') !== null;
      return { text, busy };
    });
    if (state.text !== '' && state.text === last && !state.busy) {
      stable += 1;
      if (stable >= 2) {
        break;
      }
    } else {
      stable = 0;
      last = state.text;
    }
    await tab.waitForTimeout(1000);
  }
  if (last === "") {
    return { status: 0, body: "", error: "gemini.google.com never answered" };
  }
  return { status: 200, body: last, error: "" };
}

/** Earlier turns travel as text, because a fresh chat has no session. */
function historyPrompt(messages) {
  const turns = messages
    .map((message) => ({
      role: String(message?.role ?? "user"),
      content: Array.isArray(message?.content)
        ? message.content
            .map((part) => (typeof part?.text === "string" ? part.text : ""))
            .join(" ")
        : String(message?.content ?? "")
    }))
    .filter((turn) => turn.content.trim() !== "");
  const question = turns.length > 0 ? turns[turns.length - 1].content.trim() : "";
  const earlier = turns.slice(0, -1);
  if (earlier.length === 0) {
    return question;
  }
  const lines = earlier.map(
    (turn) => `${turn.role === "assistant" ? "Assistant" : "User"}: ${turn.content.trim()}`
  );
  return `${lines.join("\n")}\nUser: ${question}`;
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error("body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");

  if (url.pathname === "/health") {
    const egress = url.searchParams.get("egress") === "1";
    const probe = url.searchParams.get("fallback") === "1";
    let egressReport;
    if (egress) {
      // Which address the browser really leaves from: Cloudflare's trace names
      // the WARP exit when CHROMIUM_PROXY is the tunnel, and a direct egress
      // otherwise. Read from the page so it reflects the browser's own network.
      egressReport = await (async () => {
        try {
          await ensurePage();
          // A blank page, because duck.ai's CSP blocks a cross-origin fetch.
          const tab = await browser.newPage();
          await tab.goto("about:blank");
          const trace = await tab.evaluate(async () => {
            const response = await fetch("https://api.ipify.org?format=json");
            return response.text();
          });
          await tab.close().catch(() => undefined);
          const parsed = JSON.parse(trace);
          return {
            ip: typeof parsed?.ip === "string" ? parsed.ip : "",
            proxy: PROXY_RAW === "" ? "direct" : "via CHROMIUM_PROXY"
          };
        } catch (error) {
          return { error: String(error) };
        }
      })();
    }
    const fallback = probe
      ? await askFallback([{ role: "user", content: "ok" }], AbortSignal.timeout(20_000))
          .then((result) => ({ ok: result.ok, status: result.ok ? 200 : result.status }))
          .catch((error) => ({ ok: false, status: 0, detail: String(error) }))
      : undefined;
    send(response, 200, {
      ok: true,
      browser: page !== null && !page.isClosed(),
      fallback,
      egress: egressReport,
      modelGapMs: MIN_GAP_MS
    });
    return;
  }

  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type, authorization",
      "access-control-allow-methods": "GET, POST, OPTIONS"
    });
    response.end();
    return;
  }

  if (request.method === "GET" && url.pathname === "/v1/models") {
    send(response, 200, {
      object: "list",
      data: MODELS.map((model) => ({ id: model.id, object: "model", owned_by: "duck.ai", ...model }))
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/") {
    send(response, 200, {
      endpoint: "/v1/chat/completions",
      models: MODELS.map((model) => model.id),
      defaultModel: DEFAULT_MODEL,
      note: "A real browser on this machine makes the call. If duck.ai asks for a captcha, solve it in that window."
    });
    return;
  }

  if (TOKEN !== "") {
    const offered = request.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
    if (offered !== TOKEN) {
      send(response, 401, { error: "send the bridge token as Authorization: Bearer <token>" });
      return;
    }
  }

  if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
    send(response, 404, { error: "not found" });
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(await readBody(request));
  } catch {
    send(response, 400, { error: "send a JSON body" });
    return;
  }
  const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
  if (messages.length === 0) {
    send(response, 400, { error: "send at least one message" });
    return;
  }
  const model = MODELS.some((entry) => entry.id === parsed?.model) ? parsed.model : DEFAULT_MODEL;
  const wantsStream = parsed?.stream !== false;

  // One tab means one conversation at a time; a second request waits its turn
  // instead of racing the first one's challenge.
  const result = await new Promise((resolve) => {
    queue = queue.then(async () => {
      const wait = Math.max(0, lastCallAt + MIN_GAP_MS - Date.now());
      if (wait > 0) {
        await new Promise((done) => setTimeout(done, wait));
      }
      lastCallAt = Date.now();
      try {
        resolve(
          MODELS.find((entry) => entry.id === model)?.lane === "gemini"
            ? await askGemini(messages)
            : await ask(model, messages)
        );
      } catch (error) {
        resolve({ status: 0, body: "", error: String(error) });
      }
    });
  });

  const gated =
    result.status === 418 ||
    result.status === 429 ||
    HUMAN_GATE.test(result.body) ||
    result.error === "no challenge";
  if (DEBUG) {
    console.log(`duckai-bridge: raw ${model} ${result.status}: ${result.body.slice(0, 2500)}`);
  }
  const geminiLane = MODELS.find((entry) => entry.id === model)?.lane === "gemini";
  const answer =
    result.status === 200
      ? geminiLane
        ? { text: result.body.trim(), error: "", images: [] }
        : readAnswer(result.body)
      : { text: "", error: "", images: [] };
  const duckError =
    answer.text !== ""
      ? ""
      : answer.error !== ""
        ? answer.error
        : gated
          ? "duck.ai held this request at its human gate"
          : result.error === ""
            ? `duck.ai answered ${result.status}`
            : result.error;

  let text = answer.text;
  for (const image of answer.images) {
    text += `${text === "" ? "" : "\n\n"}![${image.alt}](${image.src})`;
  }
  let source = geminiLane ? "gemini" : "duck.ai";
  if (text === "" && FALLBACK && !geminiLane && messages.length > 0) {
    console.log(`duckai-bridge: falling back to Pollinations (${duckError})`);
    const fallback = await askFallback(messages).catch((error) => {
      console.log(`duckai-bridge: fallback failed: ${String(error)}`);
      return { ok: false, status: 0, detail: String(error) };
    });
    if (fallback.ok) {
      text = fallback.text;
      source = "pollinations";
    } else {
      console.log(`duckai-bridge: fallback answered nothing (${fallback.status})`);
    }
  }
  if (text === "") {
    const status = gated ? 429 : 502;
    response.setHeader(
      "retry-after",
      "30"
    );
    send(response, status, {
      error: gated
        ? "duck.ai held this request at its human gate. Try again in a minute."
        : duckError
    });
    return;
  }
  if (source !== "duck.ai") {
    response.setHeader("x-duckai-fallback", source);
  }

  if (!wantsStream) {
    send(response, 200, {
      id: "duckai-bridge",
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }]
    });
    return;
  }

  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    "access-control-allow-origin": "*"
  });
  // The answer arrives whole, so the stream is cosmetic: it is cut into frames
  // a client can render progressively rather than one large body.
  for (let i = 0; i < text.length; i += 24) {
    response.write(
      `data: ${JSON.stringify({
        id: "duckai-bridge",
        object: "chat.completion.chunk",
        model,
        choices: [{ index: 0, delta: { content: text.slice(i, i + 24) } }]
      })}\n\n`
    );
  }
  response.write("data: [DONE]\n\n");
  response.end();
});

server.listen(PORT, HOST, () => {
  console.log(`duckai-bridge: http://${HOST}:${PORT}/v1/chat/completions`);
  console.log(`duckai-bridge: models ${MODELS.map((model) => model.id).join(", ")}`);
});

async function shutdown() {
  server.close();
  if (browser !== null) {
    await browser.close().catch(() => undefined);
  }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
