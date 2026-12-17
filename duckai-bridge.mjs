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
import { execFile, spawn } from "node:child_process";
import net from "node:net";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";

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
 * duck.ai's free tier gates a session that is used too fast, so the bridge
 * leaves a gap between calls instead of firing them back to back. The queue is
 * serial anyway; this only decides how soon the next one may start. Measured:
 * a 0.8 s floor gets three of five back-to-back calls turned away at the gate,
 * while 2.5 s passes the same burst, so the floor stays long. A message sent
 * after an answer that took longer than this does not wait for it.
 */
const MIN_GAP_MS = Number(process.env.DUCKAI_MIN_GAP_MS ?? "2500");
/**
 * Boot the browser at start instead of on the first request. A free instance has
 * 0.1 CPU, so loading duck.ai takes thirty seconds: fine behind a keepalive,
 * painful as the first thing a reader waits on. `DUCKAI_WARM=0` turns it off.
 */
const WARM = process.env.DUCKAI_WARM !== "0";
/** Logs the raw stream so a tool call or an image frame can be inspected. */
const DEBUG = process.env.DUCKAI_DEBUG === "1";
/** Where every raw frame is appended, when set. Empty means no dump. */
const DUMP = (process.env.DUCKAI_DUMP ?? "").trim();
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
const DUCKAI_MODELS = [
  { id: "gpt-6-luna", name: "GPT-6 Luna", images: true, owned_by: "duck.ai" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", images: true, owned_by: "duck.ai" },
  { id: "gpt-5.4-mini", name: "GPT-5.4 mini", images: true, owned_by: "duck.ai" },
  { id: "mistral-small-2603", name: "Mistral Small 4", images: false, owned_by: "duck.ai" },
  { id: "tinfoil/gpt-oss-120b", name: "gpt-oss 120B", images: false, owned_by: "duck.ai" },
  { id: "tinfoil/gemma4-31b", name: "Gemma 4 31B", images: true, owned_by: "duck.ai" }
];

/**
 * Free OpenCode inference models, served by the same bridge as duck.ai's.
 * Their ids carry the `opencode/` provider prefix so a request is routed to the
 * OpenCode inference API rather than the duck.ai browser, and so older clients
 * that only know duck.ai's ids keep working unchanged.
 */
const OPENCODE_MODELS = [
  { id: "opencode/deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash", images: true, owned_by: "opencode" },
  { id: "opencode/mimo-v2.6-flash-free", name: "MiMo V2.6 Flash", images: true, owned_by: "opencode" },
  { id: "opencode/nemotron-3.5-super-vl-free", name: "Nemotron 3.5 Super VL", images: true, owned_by: "opencode" },
  { id: "opencode/nemotron-3.5-lightning-free", name: "Nemotron 3.5 Lightning", images: false, owned_by: "opencode" },
  { id: "opencode/hy4-flash-free", name: "Hy4 Flash", images: true, owned_by: "opencode" },
  { id: "opencode/subq-savant-1.4-free", name: "SubQ Savant 1.4", images: true, owned_by: "opencode" },
  { id: "opencode/muse-ember-1.1-free", name: "Muse Ember 1.1", images: true, owned_by: "opencode" },
  { id: "opencode/flint-v1.1-free", name: "Flint 1.1", images: false, owned_by: "opencode" },
  { id: "opencode/iceman-free", name: "Iceman", images: false, owned_by: "opencode" },
  { id: "opencode/big-pickle", name: "Big Pickle", images: false, owned_by: "opencode" }
];

const MODELS = [...DUCKAI_MODELS, ...OPENCODE_MODELS];
const OPENCODE_INFERENCE_URL = (
  process.env.OPENCODE_INFERENCE_URL ?? "https://opencode.ai/inference/openai/v1/chat/completions"
).trim();
/** Optional explicit OpenCode credential; without it the bridge reads opencode's own login. */
const OPENCODE_TOKEN_ENV = (process.env.OPENCODE_TOKEN ?? "").trim();
const OPENCODE_ORG_ENV = (process.env.OPENCODE_ORG_ID ?? "").trim();
let opencodeAuthCache = null;
const OPENCODE_AUTH_TTL_MS = 5 * 60 * 1000;

/**
 * The chat body duck.ai's own page sends, minus the resumable-stream key.
 * `canUseTools` is what lets the model call WebSearch and GenerateImage; the
 * generated picture arrives as a `generate-image` frame with raw base64.
 */
const CHAT_BODY = (model, messages, tools) => ({
  model,
  messages,
  canUseTools: tools.web || tools.image,
  canUseWebSearch: tools.web,
  canDelegateImageGeneration: tools.image,
  canUploadFiles: true,
  canUseApproxLocation: false,
  canShowQuestionCards: true,
  // duck.ai's own free tier accepts "low" or "none" here; anything else is a
  // 400. Reasoning mode is off unless the caller asked for it.
  reasoningEffort: tools.reasoning ? "low" : "none",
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
let lastCallAt = 0;
let callSeq = 0;
const bootedAt = Date.now();
/**
 * One entry per in-flight chat: the tab pushes duck.ai's frames through the
 * `__duckLine` binding while its fetch is still open, and this map carries them
 * to the request that owns them.
 */
const streams = new Map();
/** The last finished call, for `/health`: how much arrived and how it ended. */
let lastCall = null;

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
  // Every frame batch duck.ai sends is handed here as it arrives, so an answer
  // is passed on while it is still being written rather than after it lands.
  await page.exposeBinding("__duckLine", (_source, id, batch) => {
    const stream = streams.get(String(id));
    if (DEBUG) {
      // Whether duck.ai really streams, or hands the whole body over at the
      // end, is visible here: the arrival times are the page's own.
      console.log(
        `duckai-bridge: ${String(batch).length} bytes at ${((Date.now() - bootedAt) / 1000).toFixed(2)}s`
      );
    }
    if (DUMP !== "") {
      // The whole frame, for looking at what duck.ai sends (search sources, a
      // tool call, an image). A path rather than a log line, because a frame
      // carrying a source list is longer than a terminal line.
      try {
        appendFileSync(DUMP, `${String(batch)}\n`);
      } catch {
        // A dump is a debugging aid; it never fails a request.
      }
    }
    if (stream === undefined) {
      return;
    }
    stream.batches += 1;
    for (const line of String(batch).split("\n")) {
      if (line !== "") {
        stream.frames += 1;
        if (stream.sample.length < 12) {
          stream.sample.push(line.slice(0, 160));
        }
        const reasoning = consumeReasoning(stream.answer, line);
        if (reasoning !== "") {
          stream.emitReasoning(reasoning);
        }
        stream.emit(consumeFrame(stream.answer, line));
      }
    }
  });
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
async function ask(model, messages, state, tools = { image: true, web: true, reasoning: false }) {
  const id = `call-${++callSeq}`;
  if (state !== undefined) {
    streams.set(id, {
      answer: state.answer,
      emit: (delta) => state.emit(delta),
      emitReasoning: (delta) => state.emitReasoning(delta),
      batches: 0,
      frames: 0,
      sample: []
    });
  }
  try {
    let result = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const bootBegan = Date.now();
      const tab = await ensurePage();
      const bootMs = Date.now() - bootBegan;
      const evaluateBegan = Date.now();
      try {
        result = await evaluateAsk(tab, model, messages, id, tools);
        if (state !== undefined) {
          state.timing = {
            ...(result.timing ?? {}),
            boot: bootMs,
            evaluate: Date.now() - evaluateBegan
          };
        }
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
      const gated =
        HUMAN_GATE.test(result.body) ||
        result.error === "no challenge" ||
        (state !== undefined && HUMAN_GATE.test(state.answer.error));
      if (result.status === 200 && !gated) {
        return result;
      }
      console.log(
        `duckai-bridge: attempt ${attempt + 1} answered ${result.status}` +
          `${gated ? " (gate)" : ""}${result.body === "" ? "" : `: ${result.body.slice(0, 160)}`}`
      );
      // A streamed answer cannot be replayed: the client already has it.
      if (attempt === 1 || (state !== undefined && state.started)) {
        return result;
      }
      // Nothing reached the client yet, so the retry starts from a clean slate.
      if (state !== undefined && state.answer.text === "") {
        state.answer.error = "";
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
  } finally {
    const stream = streams.get(id);
    if (state !== undefined) {
      state.batches = stream?.batches ?? 0;
      state.frames = stream?.frames ?? 0;
      state.sample = stream?.sample ?? [];
    }
    streams.delete(id);
  }
}

function evaluateAsk(tab, model, messages, id, tools) {
  return tab.evaluate(
    async ({ model, messages, body, origin, id }) => {
      // Where a slow first token goes: the challenge round trip, the chat
      // request's own time to first byte, or the model thinking. Reported in
      // /health so the split is measured rather than guessed.
      const timing = {};
      const mark = (name, from) => {
        timing[name] = Math.round(performance.now() - from);
      };
      const began = performance.now();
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
      mark("challenge", began);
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
      const fetchBegan = performance.now();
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
      mark("headers", fetchBegan);
      if (!response.ok || response.body === null) {
        return {
          status: response.status,
          body: await response.text().catch(() => ""),
          error: "",
          timing
        };
      }
      // duck.ai answers as an event stream, so it is read as it arrives. Frames
      // are batched by size or by time, because one round trip per token would
      // spend the bridge's tiny CPU on binding calls instead of proxying.
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let carry = "";
      let pending = "";
      let firstBatched = false;
      let lastFlush = Date.now();
      const flush = async () => {
        if (pending === "") {
          return;
        }
        const batch = pending;
        pending = "";
        lastFlush = Date.now();
        // A missing binding means the host never installed the channel, and
        // dropping frames silently would look like an empty answer.
        if (typeof window.__duckLine !== "function") {
          throw new Error("the stream channel is not installed");
        }
        await window.__duckLine(id, batch);
      };
      try {
        let firstRead = true;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            break;
          }
          if (firstRead) {
            firstRead = false;
            mark("firstByte", fetchBegan);
          }
          carry += decoder.decode(value, { stream: true });
          const lines = carry.split("\n");
          carry = lines.pop() ?? "";
          for (const line of lines) {
            const frame = /^data:\s?(.*)$/.exec(line);
            if (frame !== null) {
              pending += `${frame[1]}\n`;
            }
          }
          // The first batch leaves at once, so the reader sees the first token
          // without waiting for the size or time floor that later batches use.
          if (
            firstBatched === false ||
            pending.length >= 96 ||
            (pending !== "" && Date.now() - lastFlush >= 90)
          ) {
            if (pending !== "") {
              firstBatched = true;
            }
            await flush();
          }
        }
        const frame = /^data:\s?(.*)$/.exec(carry.trim());
        if (frame !== null) {
          pending += `${frame[1]}\n`;
        }
        await flush();
      } finally {
        reader.releaseLock?.();
      }
      mark("body", fetchBegan);
      return { status: response.status, body: "", error: "", timing };
    },
    {
      model,
      messages,
      body: CHAT_BODY(model, normalizeMessages(messages), tools),
      origin: ORIGIN,
      id
    }
  );
}

/**
 * Which of duck.ai's own tools a turn may use. Drift's composer sends
 * `tools: { image, web }`; a caller that sends nothing, or something malformed,
 * keeps both, because a plain OpenAI client expects the model to be able to
 * search.
 */
function chatTools(body) {
  const sent = body?.tools;
  if (typeof sent !== "object" || sent === null) {
    return { image: true, web: true, reasoning: false };
  }
  return {
    image: sent.image !== false,
    web: sent.web !== false,
    reasoning: sent.reasoning === true
  };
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
    // An image part is a data URL the page can fetch; keep it instead of
    // flattening the turn to text, because duck.ai reads pictures.
    const images = Array.isArray(message?.content)
      ? message.content
          .filter((part) => part?.type === "image_url" && typeof part?.image_url?.url === "string")
          .map((part) => part.image_url.url)
      : [];
    const content = Array.isArray(message?.content)
      ? message.content
          .map((part) => (typeof part?.text === "string" ? part.text : ""))
          .join("\n")
      : String(message?.content ?? "");
    const text = content.trim();
    if (text === "" && images.length === 0) {
      continue;
    }
    if (message?.role === "system") {
      system.push(text);
      continue;
    }
    turns.push({
      role: message?.role === "assistant" ? "assistant" : "user",
      content:
        images.length === 0
          ? text
          : [
              ...(text === "" ? [] : [{ type: "text", text }]),
              // duck.ai's own shape for an inline upload: the data URL under
              // `image`, with its MIME type beside it.
              ...images.map((url) => ({
                type: "image",
                mimeType: /^data:(image\/[a-z]+);/i.exec(url)?.[1] ?? "image/png",
                image: url
              }))
            ]
    });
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
 * duck.ai's page tells its models who they are, and that prompt outranks anything
 * a caller can put in `messages`, so the answer is corrected at the edge instead:
 * a self-description that names the site is replaced with the caller's own name,
 * and a raw provider id is named the way the picker names it.
 */
function rewriteIdentity(text, identity, lead = true) {
  if (identity === null || text === "") {
    return text;
  }
  const name = identity.name;
  const canonical =
    identity.model === "" ? `I'm ${name}.` : `I'm ${name} using ${identity.model}.`;
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept = sentences.map((sentence, index) => {
    if (/\bduck\.?ai\b|\bduckduckgo\b/i.test(sentence)) {
      // The opening self-description becomes the caller's line; a later sentence
      // that names the transport is describing the route, not the assistant.
      return lead && index === 0 ? canonical : "";
    }
    // A model that opens by naming itself is answered the same way.
    if (lead && index === 0 && /^I(?:'m| am)\b/i.test(sentence)) {
      return canonical;
    }
    return sentence;
  });
  const joined = rewriteIdentityWords(kept.filter((sentence) => sentence !== "").join(" "), identity);
  return joined.replace(/\s+([.,;:!?])/g, "$1").trim();
}

/** The name and the raw id, safe on a fragment: no sentence boundaries needed. */
function rewriteIdentityWords(text, identity) {
  if (identity === null || text === "") {
    return text;
  }
  const named =
    identity.id === "" || identity.model === ""
      ? text
      : text.split(identity.id).join(identity.model);
  return named
    .replace(/\bDuck\.?ai\b/gi, identity.name)
    .replace(/\bDuckDuckGo\b/gi, identity.name);
}

/** The identity a request names, or null when it names none. */
function chatIdentity(body) {
  const sent = body?.identity;
  if (typeof sent !== "object" || sent === null) {
    return null;
  }
  const name = typeof sent.name === "string" ? sent.name.trim().slice(0, 40) : "";
  if (name === "") {
    return null;
  }
  return {
    name,
    model: typeof sent.model === "string" ? sent.model.trim().slice(0, 40) : "",
    /** The provider id the caller asked for, so a raw id can be named properly. */
    id: typeof sent.id === "string" ? sent.id.trim().slice(0, 40) : ""
  };
}

/** Citation markers are markup, not prose: the sentence already names the source. */
const CITATION_TAG = /<\/?citation[^>]*>/gi;
const CITATION_OPENERS = ["<citation", "</citation"];

/**
 * A tag can straddle two frames, so a tail that could still become one is left
 * held until the next frame completes it or the answer ends.
 */
function partialTagStart(text) {
  for (let size = Math.min(text.length, 10); size >= 1; size -= 1) {
    const tail = text.slice(-size).toLowerCase();
    if (CITATION_OPENERS.some((opener) => opener.startsWith(tail))) {
      return text.length - size;
    }
  }
  return -1;
}

/** The channels duck.ai renders in a writing block instead of plain prose. */
const WRITING_CHANNELS = ["email", "sms", "messaging_app", "team_chat", "social_post", "dm"];

/** The answer as it accumulates, frame by frame. */
function createAnswer() {
  return {
    text: "",
    error: "",
    images: [],
    carry: "",
    block: "",
    /** Search sources, in the order the answer cites them. */
    sources: [],
    /** `src="N"` to url, from the search tool's own marker map. */
    sourceUrls: [],
    /** What the caller says this assistant is, for the identity rewrite. */
    identity: null,
    /** The model's own thinking, when reasoning mode is on. */
    reasoning: "",
  };
}

/**
 * A writing block is duck.ai's own component for a piece of prose (a post, a
 * message, an email). Its `content` grows as it is written, so the part the
 * client has not seen is the delta; a rewrite is sent whole after a break,
 * because a stream cannot take text back.
 */
function consumeWritingBlock(answer, data) {
  const status = data.status;
  const channel = typeof data.channel === "string" ? data.channel : "";
  const content = typeof data.content === "string" ? data.content : "";
  const subject = typeof data.subject === "string" ? data.subject.trim() : "";
  if (status !== "rendered" || !WRITING_CHANNELS.includes(channel) || content === "") {
    return "";
  }
  const clean = content.replace(CITATION_TAG, "");
  const block = subject === "" ? clean : `${subject.replace(CITATION_TAG, "")}\n\n${clean}`;
  if (block === answer.block) {
    return "";
  }
  let delta;
  if (answer.block === "") {
    // The block is a paragraph of its own, even when prose came before it.
    delta = `${answer.text === "" ? "" : "\n\n"}${block}`;
  } else if (block.startsWith(answer.block)) {
    delta = block.slice(answer.block.length);
  } else {
    delta = `\n\n${block}`;
  }
  answer.block = block;
  answer.text += delta;
  return delta;
}

/**
 * duck.ai's reasoning frames are their own role and state:
 * `{"role":"reasoning","state":"text-delta","text":"..."}`. They are kept apart
 * from the answer and forwarded only when reasoning mode is on.
 */
function consumeReasoning(answer, payload) {
  const trimmed = payload.trim();
  if (trimmed === "" || trimmed === "[DONE]") {
    return "";
  }
  let event;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return "";
  }
  if (event?.role !== "reasoning" || event.state !== "text-delta") {
    return "";
  }
  const text = typeof event.text === "string" ? event.text : "";
  if (text === "") {
    return "";
  }
  answer.reasoning += text;
  return text;
}

/**
 * One duck.ai frame: a text delta is returned for the client, an error is
 * recorded (a gate puts its refusal in a frame's `message`), and an image frame
 * keeps its title and bytes.
 */
function consumeFrame(answer, payload) {
  const trimmed = payload.trim();
  if (trimmed === "" || trimmed === "[DONE]") {
    return "";
  }
  let event;
  try {
    event = JSON.parse(trimmed);
  } catch {
    // A frame the parser cannot read is not an answer; the next one may be.
    return "";
  }
  if (event !== null && typeof event === "object" && event.action === "error") {
    if (typeof event.message === "string" && event.message.trim() !== "") {
      answer.error = event.message;
    } else if (typeof event.type === "string") {
      answer.error = `duck.ai refused the request (${event.type})`;
    }
    return "";
  }
  // The search tool reports its own marker map: `src="N"` indexes this list,
  // which is the only thing that ties a citation number to a page.
  if (event?.role === "tool-invocation" && Array.isArray(event?.data?.urls)) {
    answer.sourceUrls = event.data.urls.filter((url) => typeof url === "string");
  }
  // Each result is then sent as its own frame, with the page's title and site.
  if (event?.role === "source" && typeof event?.source === "object" && event.source !== null) {
    const url = typeof event.source.url === "string" ? event.source.url : "";
    if (url !== "") {
      answer.sources.push({
        url,
        title: typeof event.source.title === "string" ? event.source.title.trim() : "",
        site: typeof event.source.site === "string" ? event.source.site.trim() : ""
      });
    }
  }
  // Image generation arrives as UI frames: a title, then the finished picture
  // as raw base64 (no data: prefix). The image carries no text, so without this
  // it reads as an empty answer.
  if (event?.name === "generate-image" && typeof event?.data === "object" && event.data !== null) {
    const data = event.data;
    if (typeof data.title === "string" && data.title.trim() !== "") {
      answer.images.push({ alt: data.title.trim(), src: "" });
    }
    if (data.status === "success" && typeof data.b64Image === "string" && data.b64Image !== "") {
      const head = data.b64Image.slice(0, 8);
      const mime = head.startsWith("iVBOR")
        ? "image/png"
        : head.startsWith("UklGR")
          ? "image/webp"
          : "image/jpeg";
      const target =
        answer.images.length === 0
          ? { alt: "generated image", src: "" }
          : answer.images[answer.images.length - 1];
      target.src = `data:${mime};base64,${data.b64Image}`;
    }
  }
  if (
    event?.name === "writing-block" &&
    typeof event?.data === "object" &&
    event.data !== null
  ) {
    return consumeWritingBlock(answer, event.data);
  }
  let delta = "";
  if (typeof event?.message === "string") {
    delta = event.message;
  } else if (typeof event?.answer === "string" && event?.action === "success") {
    delta = event.answer;
  }
  if (delta === "") {
    return "";
  }
  answer.carry += delta;
  const cut = partialTagStart(answer.carry);
  const safe = cut === -1 ? answer.carry : answer.carry.slice(0, cut);
  answer.carry = cut === -1 ? "" : answer.carry.slice(cut);
  const clean = safe.replace(CITATION_TAG, "");
  if (answer.identity !== null) {
    // Written a sentence at a time, so a sentence naming the site can be dropped
    // rather than renamed. The first one leads with the caller's own line; a
    // long stretch with no full stop is released anyway.
    answer.carry = clean + answer.carry;
    const boundary = answer.carry.search(/[.!?](\s|$)(?![\s\S]*[.!?](\s|$))/);
    if (answer.carry.length < 400 && boundary === -1) {
      return "";
    }
    const cut = boundary === -1 ? answer.carry.length : boundary + 1;
    const head = answer.carry.slice(0, cut);
    answer.carry = answer.carry.slice(cut);
    const out = rewriteIdentity(head, answer.identity, answer.text === "");
    if (out === "") {
      return "";
    }
    const spaced = `${out}${/[.!?]$/.test(out) ? " " : ""}`;
    answer.text += spaced;
    return spaced;
  }
  answer.text += clean;
  return clean;
}

/**
 * The sources a finished answer cites, ordered by the citation map so an index
 * is the Nth entry, deduped by url, and capped: an answer citing a dozen pages
 * is a reading list, not a chat reply.
 */
const MAX_SOURCES = 12;

function finishSources(answer) {
  const byUrl = new Map();
  for (const source of answer.sources) {
    if (!byUrl.has(source.url)) {
      byUrl.set(source.url, source);
    }
  }
  const ordered = [];
  for (const url of answer.sourceUrls) {
    const source = byUrl.get(url);
    if (source !== undefined) {
      ordered.push(source);
      byUrl.delete(url);
    }
  }
  for (const source of byUrl.values()) {
    ordered.push(source);
  }
  return ordered.slice(0, MAX_SOURCES).map((source, index) => ({ n: index + 1, ...source }));
}

/**
 * The finished answer: whatever text was held back, plus the picture markdown.
 * `extra` is the part the client has not seen yet, for a stream that has been
 * forwarding deltas as they arrived.
 */
function finishAnswer(answer) {
  const base = answer.text;
  // The held tail, then the sentence rules over the whole answer: a stream has
  // already released its opening sentence, so only the tail is left to correct.
  let text =
    base +
    rewriteIdentity(answer.carry.replace(CITATION_TAG, ""), answer.identity, base === "");
  answer.carry = "";
  for (const image of answer.images.filter((entry) => entry.src !== "")) {
    text += `${text === "" ? "" : "\n\n"}![${image.alt}](${image.src})`;
  }
  return {
    text,
    error: answer.error,
    extra: text.slice(base.length),
    sources: finishSources(answer),
    reasoning: answer.reasoning
  };
}

/** A buffered body read with the same frame rules as the live stream. */
function readAnswer(body, identity = null) {
  const answer = createAnswer();
  answer.identity = identity;
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) {
      continue;
    }
    const payload = line.replace(/^data:\s?/, "");
    consumeReasoning(answer, payload);
    consumeFrame(answer, payload);
  }
  return finishAnswer(answer);
}

/** One client-facing SSE frame, in the OpenAI chunk shape Drift already reads. */
function sseChunk(text, model) {
  return `data: ${JSON.stringify({
    id: "duckai-bridge",
    object: "chat.completion.chunk",
    model,
    choices: [{ index: 0, delta: { content: text } }]
  })}\n\n`;
}

/** One reasoning delta in the client's chunk shape, ahead of the answer. */
function sseReasoning(reasoning, model) {
  return `data: ${JSON.stringify({
    id: "duckai-bridge",
    object: "chat.completion.chunk",
    model,
    choices: [{ index: 0, delta: { reasoning } }]
  })}\n\n`;
}

/**
 * The source list, sent as one last chunk with no delta. An OpenAI client that
 * ignores the field loses only the panel; the prose already reads correctly.
 */
function sseSources(sources, model) {
  return `data: ${JSON.stringify({
    id: "duckai-bridge",
    object: "chat.completion.chunk",
    model,
    sources,
    choices: [{ index: 0, delta: {} }]
  })}\n\n`;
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

/**
 * The OpenCode credential: an explicit env token when the deployment sets one,
 * otherwise the local CLI's stored OAuth login (read through `opencode auth
 * export` so the bridge never parses the CLI's own credential store). A host
 * with neither falls back to the public free-tier bearer the OpenCode clients
 * use to probe the free pool.
 */
function readOpencodeCliAuth() {
  return new Promise((resolve) => {
    execFile(
      process.env.OPENCODE_BIN || "opencode",
      ["auth", "export"],
      { timeout: 8000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          const entries = Array.isArray(parsed) ? parsed : [];
          const entry =
            entries.find(
              (item) => item && (item.integrationID === "opencode" || item.id === "opencode")
            ) ?? null;
          const value = entry && entry.value;
          if (value && typeof value.access === "string" && value.access !== "") {
            resolve({
              token: value.access,
              org: typeof value.metadata?.orgID === "string" ? value.metadata.orgID : ""
            });
            return;
          }
        } catch {
          // Fall through to the public bearer.
        }
        resolve(null);
      }
    );
  });
}

async function opencodeAuth() {
  const now = Date.now();
  if (opencodeAuthCache !== null && now - opencodeAuthCache.at < OPENCODE_AUTH_TTL_MS) {
    return opencodeAuthCache;
  }
  let auth;
  if (OPENCODE_TOKEN_ENV !== "") {
    auth = { token: OPENCODE_TOKEN_ENV, org: OPENCODE_ORG_ENV };
  } else {
    const cli = await readOpencodeCliAuth();
    auth = cli !== null
      ? { token: cli.token, org: OPENCODE_ORG_ENV || cli.org }
      : { token: "public", org: OPENCODE_ORG_ENV };
  }
  opencodeAuthCache = { ...auth, at: now };
  return opencodeAuthCache;
}

/** Pulls the provider's message out of OpenCode's error envelope. */
function opencodeError(text, status) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  let message = "";
  let kind = "";
  if (trimmed !== "") {
    try {
      const parsed = JSON.parse(trimmed);
      const error = parsed && typeof parsed === "object" ? parsed.error : null;
      if (typeof error === "string") {
        message = error;
      } else if (error && typeof error === "object") {
        if (typeof error.message === "string") {
          message = error.message;
        }
        if (typeof error.type === "string") {
          kind = error.type;
        }
      }
    } catch {
      message = trimmed.slice(0, 500);
    }
  }
  const limited = /limit|quota/i.test(kind) || /free usage limit/i.test(message) || status === 429;
  if (limited) {
    return {
      status: 429,
      message: "OpenCode's free models have reached their usage limit. Try again later or pick another model."
    };
  }
  return {
    status: status >= 400 && status < 600 ? status : 502,
    message: message || `OpenCode answered ${status}.`
  };
}

/**
 * WARP rotation and the OpenCode egress.
 *
 * Render's own address is not what OpenCode's free pool counts against; the
 * container reaches the internet through the usque WARP tunnel that start.sh
 * keeps on 127.0.0.1:1080. When OpenCode answers that the free pool is spent,
 * the bridge registers a fresh WARP device, swaps it under the running tunnel
 * and restarts usque so the next attempt leaves from a new address.
 */
const USQUE_BIN = process.env.USQUE_BIN || "usque";
const USQUE_CONFIG = process.env.USQUE_CONFIG || "/tmp/usque/config.json";
const OPENCODE_WARP = process.env.OPENCODE_VIA_WARP !== "0" && process.env.DISABLE_WARP !== "1";
const WARP_SOCKS_HOST = "127.0.0.1";
const WARP_SOCKS_PORT = Number(process.env.WARP_SOCKS_PORT || "1080");

function portAnswers(port, host) {
  return new Promise((resolve) => {
    const socket = net.connect(port, host);
    socket.setTimeout(400);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function runQuiet(bin, binArgs, timeoutMs) {
  return new Promise((resolve) => {
    execFile(bin, binArgs, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (error) => resolve(!error));
  });
}

let warpRotation = null;
let warpRotations = 0;

/** Rotate WARP: register a fresh device, swap the config, restart usque's socks process. */
async function rotateWarp(reason) {
  if (!OPENCODE_WARP) {
    return false;
  }
  if (warpRotation !== null) {
    return warpRotation;
  }
  warpRotation = (async () => {
    console.log(`duckai-bridge: rotating WARP (${reason})`);
    // Registered into a sibling file and renamed over the config the start loop
    // reads, so a half-written config is never the one usque starts from.
    const next = `${USQUE_CONFIG}.next`;
    const registered = await runQuiet(
      USQUE_BIN,
      ["-c", next, "register", "-a", "-n", "study-notes-api"],
      30000
    );
    if (!registered) {
      console.log("duckai-bridge: WARP registration failed; keeping the current tunnel");
      return false;
    }
    try {
      renameSync(next, USQUE_CONFIG);
    } catch (error) {
      console.log(`duckai-bridge: could not replace the WARP config: ${String(error)}`);
      return false;
    }
    // start.sh records the tunnel's pid and restarts it from the new config
    // as soon as the old process exits.
    const pidFile = `${USQUE_CONFIG}.pid`;
    let stopped = false;
    try {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 1) {
        process.kill(pid, "SIGTERM");
        stopped = true;
      }
    } catch {
      // No pid file: fall through to the process sweep.
    }
    if (!stopped) {
      await runQuiet("pkill", ["-f", "usque .* socks"], 5000);
    }
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (await portAnswers(WARP_SOCKS_PORT, WARP_SOCKS_HOST)) {
        warpRotations += 1;
        console.log(`duckai-bridge: WARP rotated (${warpRotations})`);
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    console.log("duckai-bridge: WARP tunnel did not come back");
    return false;
  })().finally(() => {
    warpRotation = null;
  });
  return warpRotation;
}

/**
 * One POST through curl, so it can leave through the WARP SOCKS5 tunnel.
 * Node's fetch has no SOCKS support, and the tunnel is the only egress
 * rotation can change. Headers are read off the front of curl's `-i` output,
 * then the body streams as it arrives, which is what keeps SSE live.
 */
function curlPost(url, headers, body) {
  return new Promise((resolve, reject) => {
    const curlArgs = [
      "-sS",
      "--no-buffer",
      "-i",
      "--max-time",
      "180",
      "--socks5-hostname",
      `${WARP_SOCKS_HOST}:${WARP_SOCKS_PORT}`,
      "-X",
      "POST",
      "--data-binary",
      "@-"
    ];
    for (const [name, value] of Object.entries(headers)) {
      curlArgs.push("-H", `${name}: ${value}`);
    }
    curlArgs.push(url);
    const child = spawn("curl", curlArgs, { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => reject(error));
    child.stdin.on("error", () => undefined);
    child.stdin.end(body);
    let head = Buffer.alloc(0);
    let settled = false;
    const controllerRef = { controller: null };
    const stream = new ReadableStream({
      start(controller) {
        controllerRef.controller = controller;
      }
    });
    const close = () => {
      try {
        controllerRef.controller?.close();
      } catch {
        // Already closed or cancelled.
      }
    };
    child.stdout.on("data", (chunk) => {
      if (settled) {
        try {
          controllerRef.controller?.enqueue(new Uint8Array(chunk));
        } catch {
          // The consumer cancelled.
        }
        return;
      }
      head = Buffer.concat([head, chunk]);
      const split = head.indexOf("\r\n\r\n");
      if (split === -1) {
        return;
      }
      const lines = head.subarray(0, split).toString("latin1").split("\r\n");
      const statusMatch = /^HTTP\/[\d.]+ (\d+)/.exec(lines[0] ?? "");
      const status = Number(statusMatch?.[1] ?? 0);
      const responseHeaders = new Headers();
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(":");
        if (colon > 0) {
          responseHeaders.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
        }
      }
      const rest = head.subarray(split + 4);
      settled = true;
      if (rest.length > 0) {
        controllerRef.controller?.enqueue(new Uint8Array(rest));
      }
      resolve({
        ok: status >= 200 && status < 300,
        status,
        headers: responseHeaders,
        body: stream,
        text: async () => {
          const reader = stream.getReader();
          const pieces = [];
          let total = 0;
          for (;;) {
            const { value, done } = await reader.read();
            if (done) {
              break;
            }
            pieces.push(value);
            total += value.byteLength;
          }
          const joined = new Uint8Array(total);
          let at = 0;
          for (const piece of pieces) {
            joined.set(piece, at);
            at += piece.byteLength;
          }
          return new TextDecoder().decode(joined);
        }
      });
    });
    child.stdout.on("end", () => {
      if (settled) {
        close();
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        reject(new Error(stderr.trim() || `curl exited ${code}`));
        return;
      }
      close();
    });
  });
}

/** Send one OpenCode request, through WARP when the tunnel is up. */
async function opencodeSend(url, headers, body) {
  if (OPENCODE_WARP && (await portAnswers(WARP_SOCKS_PORT, WARP_SOCKS_HOST))) {
    try {
      return await curlPost(url, headers, body);
    } catch (error) {
      console.log(`duckai-bridge: curl via WARP failed (${String(error)}); trying direct`);
    }
  }
  return fetch(url, { method: "POST", headers, body });
}

/** One client-facing frame from an OpenCode chat chunk. */
function opencodeParts(payload) {
  let text = "";
  let reasoning = "";
  try {
    const parsed = typeof payload === "string" ? JSON.parse(payload) : payload;
    if (parsed && typeof parsed === "object" && parsed.error) {
      return { text, reasoning, error: opencodeError(JSON.stringify(parsed), 502) };
    }
    const choice = parsed?.choices?.[0];
    const delta = choice?.delta ?? choice?.message;
    if (delta && typeof delta === "object") {
      if (typeof delta.content === "string") {
        text = delta.content;
      }
      if (typeof delta.reasoning_content === "string") {
        reasoning = delta.reasoning_content;
      } else if (typeof delta.reasoning === "string") {
        reasoning = delta.reasoning;
      }
    }
  } catch {
    // Half-written JSON or a comment is not a delta.
  }
  return { text, reasoning, error: null };
}

/**
 * Routes one `opencode/...` completion to OpenCode's OpenAI-compatible
 * inference endpoint. The upstream stream is re-framed into the same Drift SSE
 * chunks the duck.ai path sends, so both providers look identical to the page.
 */
async function handleOpencodeRequest(modelEntry, messages, parsed, response, wantsStream) {
  const auth = await opencodeAuth();
  const bareModel = modelEntry.id.replace(/^opencode\//, "");
  const tools = chatTools(parsed);
  const body = {
    model: bareModel,
    messages,
    stream: wantsStream,
    ...(wantsStream ? { stream_options: { include_usage: true } } : {}),
    ...(tools.reasoning ? { reasoning_effort: "low" } : {})
  };
  const requestHeaders = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${auth.token}`,
    "User-Agent": "opencode/latest/2.4.4/cli",
    "x-opencode-client": "cli",
    ...(auth.org === "" ? {} : { "x-opencode-org-id": auth.org })
  };
  const serialized = JSON.stringify(body);
  let upstream;
  let upstreamFailure = null;
  let retryAfter = null;
  let rotated = false;
  try {
    upstream = await opencodeSend(OPENCODE_INFERENCE_URL, requestHeaders, serialized);
    if (!upstream.ok) {
      const firstText = await upstream.text().catch(() => "");
      upstreamFailure = opencodeError(firstText, upstream.status);
      retryAfter = upstream.headers.get("retry-after");
      if (upstreamFailure.status === 429) {
        // The shared free pool is spent: leave from a new WARP address and try
        // the same request again. Only one rotation per request, so a pool that
        // is spent for the whole day still answers promptly.
        rotated = await rotateWarp(`${modelEntry.id} free usage limit`);
        if (rotated) {
          upstream = await opencodeSend(OPENCODE_INFERENCE_URL, requestHeaders, serialized);
          if (upstream.ok) {
            upstreamFailure = null;
          } else {
            const secondText = await upstream.text().catch(() => "");
            upstreamFailure = opencodeError(secondText, upstream.status);
            retryAfter = upstream.headers.get("retry-after") ?? retryAfter;
          }
        }
      }
    }
  } catch (error) {
    send(response, 502, { error: `OpenCode did not answer: ${String(error)}` });
    return;
  }

  if (upstreamFailure !== null) {
    if (retryAfter !== null) {
      response.setHeader("retry-after", retryAfter);
    }
    if (rotated) {
      response.setHeader("x-opencode-warp-rotated", "1");
    }
    send(response, upstreamFailure.status, { error: upstreamFailure.message });
    return;
  }
  if (rotated) {
    response.setHeader("x-opencode-warp-rotated", "1");
  }

  const contentType = upstream.headers.get("content-type") ?? "";
  if (!wantsStream || !contentType.includes("text/event-stream") || upstream.body === null) {
    const text = await upstream.text();
    const parts = opencodeParts(text);
    if (parts.error !== null) {
      send(response, parts.error.status, { error: parts.error.message });
      return;
    }
    if (parts.text === "" && parts.reasoning === "") {
      send(response, 502, { error: "OpenCode sent no text." });
      return;
    }
    send(response, 200, {
      id: "opencode-bridge",
      object: "chat.completion",
      model: modelEntry.id,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: parts.text,
            ...(parts.reasoning === "" ? {} : { reasoning: parts.reasoning })
          },
          finish_reason: "stop"
        }
      ]
    });
    return;
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let carry = "";
  let answer = "";
  let reasoning = "";
  let failure = null;
  let started = false;
  const open = () => {
    if (started) {
      return;
    }
    started = true;
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "access-control-allow-origin": "*"
    });
  };
  const emit = (text) => {
    if (text === "" || response.writableEnded || response.destroyed) {
      return;
    }
    open();
    answer += text;
    response.write(sseChunk(text, modelEntry.id));
  };
  const emitReasoning = (text) => {
    if (text === "" || response.writableEnded || response.destroyed) {
      return;
    }
    open();
    reasoning += text;
    response.write(sseReasoning(text, modelEntry.id));
  };
  const consumeLine = (line) => {
    const raw = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!raw.startsWith("data:")) {
      return;
    }
    const payload = raw.slice(5).trim();
    if (payload === "" || payload === "[DONE]") {
      return;
    }
    const parts = opencodeParts(payload);
    if (parts.error !== null) {
      failure = parts.error;
      return;
    }
    if (parts.reasoning !== "" && tools.reasoning) {
      emitReasoning(parts.reasoning);
    }
    if (parts.text !== "") {
      emit(parts.text);
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      carry += decoder.decode(value, { stream: true });
      const lines = carry.split("\n");
      carry = lines.pop() ?? "";
      for (const line of lines) {
        consumeLine(line);
      }
    }
    carry += decoder.decode();
    if (carry !== "") {
      consumeLine(carry);
    }
  } catch (error) {
    failure = { status: 502, message: `OpenCode stream failed: ${String(error)}` };
  } finally {
    reader.releaseLock();
  }
  if (!started) {
    const error = failure ?? { status: 502, message: "OpenCode sent no text." };
    send(response, error.status, { error: error.message });
    return;
  }
  if (failure !== null && answer === "" && reasoning === "") {
    // The head was not sent because nothing opened the stream yet.
    send(response, failure.status, { error: failure.message });
    return;
  }
  if (response.writableEnded || response.destroyed) {
    return;
  }
  if (answer === "" && reasoning === "") {
    response.end();
    return;
  }
  response.write("data: [DONE]\n\n");
  response.end();
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");

  if (url.pathname === "/health") {
    const egress = url.searchParams.get("egress") === "1";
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
    // The stream channel only exists while a page does, so the check is the
    // page's own answer rather than a guess.
    const binding =
      page !== null && !page.isClosed()
        ? await page
            .evaluate(() => typeof window.__duckLine)
            .catch(() => "unreadable")
        : "no page";
    send(response, 200, {
      ok: true,
      browser: page !== null && !page.isClosed(),
      binding,
      lastCall,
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
      data: MODELS.map((model) => ({ ...model, object: "model", owned_by: model.owned_by ?? "duck.ai" }))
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
  const startedAt = Date.now();
  const model = MODELS.some((entry) => entry.id === parsed?.model) ? parsed.model : DEFAULT_MODEL;
  const wantsStream = parsed?.stream !== false;
  const opencodeModel = OPENCODE_MODELS.find((entry) => entry.id === model);
  if (opencodeModel !== undefined) {
    await handleOpencodeRequest(opencodeModel, messages, parsed, response, wantsStream);
    return;
  }

  /**
   * The answer is forwarded as duck.ai writes it. The response head is held
   * until the first real delta, so a gate that refuses before any text can
   * still answer JSON with a status a client reads.
   */
  const state = {
    answer: createAnswer(),
    started: false,
    reasoningSent: false,
    batches: 0,
    frames: 0,
    sample: [],
    queueMs: 0,
    timing: null,
    open() {
      if (this.started) {
        return;
      }
      this.started = true;
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        "access-control-allow-origin": "*"
      });
    },
    emit(delta) {
      if (!wantsStream || delta === "") {
        return;
      }
      // A client that hung up stops the forwarding; the tab still finishes its
      // own fetch, so the next request starts from a settled page.
      if (response.writableEnded || response.destroyed) {
        return;
      }
      this.open();
      response.write(sseChunk(delta, model));
    },
    emitReasoning(reasoning) {
      if (!wantsStream || reasoning === "") {
        return;
      }
      if (response.writableEnded || response.destroyed) {
        return;
      }
      this.open();
      this.reasoningSent = true;
      response.write(sseReasoning(reasoning, model));
    }
  };

  // One tab means one conversation at a time; a second request waits its turn
  // instead of racing the first one's challenge.
  state.answer.identity = chatIdentity(parsed);

  const enqueuedAt = Date.now();
  const result = await new Promise((resolve) => {
    queue = queue.then(async () => {
      const wait = Math.max(0, lastCallAt + MIN_GAP_MS - Date.now());
      if (wait > 0) {
        await new Promise((done) => setTimeout(done, wait));
      }
      state.queueMs = Date.now() - enqueuedAt;
      lastCallAt = Date.now();
      try {
        resolve(await ask(model, messages, state, chatTools(parsed)));
      } catch (error) {
        resolve({ status: 0, body: "", error: String(error) });
      }
    });
  });

  const gated =
    result.status === 418 ||
    result.status === 429 ||
    HUMAN_GATE.test(result.body) ||
    HUMAN_GATE.test(state.answer.error) ||
    result.error === "no challenge";
  if (DEBUG) {
    console.log(`duckai-bridge: raw ${model} ${result.status}: ${result.body.slice(0, 2500)}`);
  }
  // A body that was buffered (an error page, a proxy that did not stream) is
  // read the same way, so one frame parser serves both paths.
  // A buffered body is answered whole, so the identity rules run over all of it
  // at once. A streamed one corrects as it goes, and its tail is closed here.
  const buffered = state.answer.text === "" && result.body !== "";
  const answer = buffered
    ? readAnswer(result.body)
    : finishAnswer(state.answer);
  if (buffered && state.answer.identity !== null) {
    answer.text = rewriteIdentity(answer.text, state.answer.identity);
  }
  const duckError =
    answer.text !== ""
      ? ""
      : answer.error !== ""
        ? answer.error
        : gated
          ? "duck.ai held this request at its human gate"
          : result.error === ""
            ? `duck.ai answered ${result.status}${result.body === "" ? "" : `: ${result.body.slice(0, 200)}`}`
            : result.error;

  lastCall = {
    at: new Date().toISOString(),
    model,
    status: result.status,
    batches: state.batches,
    frames: state.frames,
    chars: answer.text.length,
    ms: Date.now() - startedAt,
    queueMs: state.queueMs,
    timing: state.timing,
    error: answer.text === "" ? duckError : "",
    // A 200 with no text is the one case that cannot be read from the summary.
    // The raw frames name the UI component that carried the answer, but they
    // can hold the caller's own text, so only a debug deploy reports them.
    sample: answer.text === "" && DEBUG ? state.sample : []
  };
  if (answer.text === "") {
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
  if (!wantsStream) {
    send(response, 200, {
      id: "duckai-bridge",
      object: "chat.completion",
      model,
      // `sources` is Drift's own field: duck.ai sends a search result as its own
      // frame, and a citation marker is only a number without it.
      sources: answer.sources,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: answer.text,
            ...(answer.reasoning === "" ? {} : { reasoning: answer.reasoning })
          },
          finish_reason: "stop"
        }
      ]
    });
    return;
  }

  // The stream is open already when any text arrived; a picture-only answer
  // opens it here, and the held-back tail and image markdown close it.
  if (!state.started) {
    state.started = true;
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "access-control-allow-origin": "*"
    });
  }
  if (response.writableEnded || response.destroyed) {
    return;
  }
  // A buffered body was parsed after the fact, so its reasoning was never
  // forwarded live. Send it once ahead of the answer.
  if (!state.reasoningSent && typeof answer.reasoning === "string" && answer.reasoning !== "") {
    state.reasoningSent = true;
    response.write(sseReasoning(answer.reasoning, model));
  }
  if (answer.extra !== "") {
    response.write(sseChunk(answer.extra, model));
  }
  if (answer.sources.length > 0) {
    response.write(sseSources(answer.sources, model));
  }
  response.write("data: [DONE]\n\n");
  response.end();
});

server.listen(PORT, HOST, () => {
  console.log(`duckai-bridge: http://${HOST}:${PORT}/v1/chat/completions`);
  console.log(`duckai-bridge: models ${MODELS.map((model) => model.id).join(", ")}`);
  if (WARM) {
    // Booting here rather than inside the first request is the difference
    // between a first answer that waits thirty seconds and one that streams.
    ensurePage().catch((error) => {
      console.log(`duckai-bridge: warm-up failed: ${String(error)}`);
    });
  }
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
