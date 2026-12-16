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
const ORIGIN = "https://duck.ai";
const DEFAULT_MODEL = "gpt-6-luna";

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
  { id: "tinfoil/gemma4-31b", name: "Gemma 4 31B", images: true }
];

/** The chat body duck.ai's own page sends, minus the resumable-stream key. */
const CHAT_BODY = (model, messages) => ({
  model,
  messages,
  canUseTools: false,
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
let queue = Promise.resolve();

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
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const tab = await ensurePage();
    try {
      return await evaluateAsk(tab, model, messages);
    } catch (error) {
      const message = String(error);
      console.log(`duckai-bridge: evaluate failed: ${message}`);
      if (attempt === 0 && /Execution context was destroyed|Target closed|navigation/i.test(message)) {
        await browser?.close().catch(() => undefined);
        browser = null;
        page = null;
        continue;
      }
      throw error;
    }
  }
  throw new Error("duck.ai page never settled");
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
        return { status: status.status, body: "", error: "no challenge" };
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
          "x-duckai-continuation": "resubmit-context",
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

/** duck.ai streams `data: {"message":"…"}` frames; join the deltas. */
function readAnswer(body) {
  let text = "";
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
      if (typeof event.message === "string") {
        text += event.message;
      }
    } catch {
      // A frame the parser cannot read is not an answer; the next one may be.
    }
  }
  return text;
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
    send(response, 200, { ok: true, browser: page !== null && !page.isClosed() });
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
      try {
        resolve(await ask(model, messages));
      } catch (error) {
        resolve({ status: 0, body: "", error: String(error) });
      }
    });
  });

  if (result.status === 418) {
    send(response, 429, {
      error:
        "duck.ai wants a human. Solve the captcha in the bridge window, then send the request again."
    });
    return;
  }
  if (result.status !== 200) {
    send(response, 502, {
      error: result.error === "" ? `duck.ai answered ${result.status}` : result.error
    });
    return;
  }

  const text = readAnswer(result.body);
  if (text === "") {
    send(response, 502, { error: "duck.ai sent no text" });
    return;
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
