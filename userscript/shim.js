// Userscript stand-in for the extension APIs used by the content scripts (runtime messaging and storage),
// plus the background page's job of opening Gemini and handing it the prompt. Bundled by
// scripts/build-userscript.mjs; YTS is defined by common.js later in the bundle.
const GEMINI_URL = "https://gemini.google.com/app";
const PENDING_TTL_MS = 10 * 60 * 1000;
// Used only when the #yts=<nonce> hash got lost (e.g. a sign-in redirect) on the way to Gemini.
const UNTAGGED_PENDING_MS = 30 * 1000;

const gm = (() => {
  const modern = typeof GM === "object" && GM ? GM : {};
  const legacy = (name) => (typeof globalThis[name] === "function" ? globalThis[name] : null);
  const pick = (modernName, legacyName) => {
    if (typeof modern[modernName] === "function") return (...a) => Promise.resolve(modern[modernName](...a));
    const fn = legacy(legacyName);
    return fn ? async (...a) => fn(...a) : null;
  };
  const info = modern.info || (typeof GM_info === "object" ? GM_info : null);
  return {
    handler: info?.scriptHandler || "",
    get: pick("getValue", "GM_getValue"),
    set: pick("setValue", "GM_setValue"),
    del: pick("deleteValue", "GM_deleteValue"),
    list: pick("listValues", "GM_listValues"),
    open: pick("openInTab", "GM_openInTab"),
    menu: pick("registerMenuCommand", "GM_registerMenuCommand"),
  };
})();

const store = {
  get: async (key, fallback) => {
    const v = await gm.get(key, fallback);
    return v === undefined || v === null ? fallback : v;
  },
  set: (key, value) => gm.set(key, value),
  del: (key) => (gm.del ? gm.del(key) : gm.set(key, null)),
};

async function settings() {
  return { ...YTS.DEFAULTS, ...(await store.get("settings", {})) };
}

const randomId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => b.toString(16).padStart(2, "0")).join("");

async function prunePending() {
  if (!gm.list) return;
  for (const key of await gm.list()) {
    if (!key.startsWith("pending:")) continue;
    const v = await store.get(key, null);
    if (!v || Date.now() - v.created > PENDING_TTL_MS) await store.del(key);
  }
}

async function summarize(rawUrl) {
  const url = YTS.canonicalUrl(rawUrl);
  if (!url) return false;
  const { template, model, autoSend } = await settings();
  const prompt = YTS.buildPrompt(template, url);
  const nonce = randomId();
  await prunePending();
  await store.set(`pending:${nonce}`, { prompt, model, autoSend, created: Date.now() });
  await store.set("lastRun", { url, prompt, model, autoSend, nonce, startedAt: Date.now(), stage: "opening" });
  const target = `${GEMINI_URL}#yts=${nonce}`;
  await openTab(target, true);
  return true;
}

function openTab(url, active) {
  // The Userscripts app (Safari) takes an "open in background" boolean instead of an options object.
  if (/^userscripts$/i.test(gm.handler)) return gm.open(url, !active);
  return gm.open(url, { active, insert: true, setParent: true });
}

// Gemini side: the prompt is only handed to the tab whose URL carries its nonce. Read at document-start,
// before Gemini's router can rewrite the URL.
let geminiKey = null;
const isGemini = location.hostname === "gemini.google.com";
if (isGemini && window === window.top) {
  const m = location.hash.match(/(?:^#|&)yts=([0-9a-f]+)/);
  if (m) {
    geminiKey = `pending:${m[1]}`;
    history.replaceState(history.state, "", location.href.replace(/#.*$/, ""));
  }
}

async function claimUntagged() {
  if (!gm.list) return null;
  let best = null;
  for (const key of await gm.list()) {
    if (!key.startsWith("pending:")) continue;
    const v = await store.get(key, null);
    if (v && !v.claimed && Date.now() - v.created < UNTAGGED_PENDING_MS && (!best || v.created > best.v.created)) {
      best = { key, v };
    }
  }
  if (!best) return null;
  await store.set(best.key, { ...best.v, claimed: true });
  return best.key;
}

let untaggedTried = false;
async function peekPrompt() {
  if (!geminiKey && !untaggedTried) {
    untaggedTried = true;
    geminiKey = await claimUntagged();
  }
  if (!geminiKey) return null;
  const v = await store.get(geminiKey, null);
  return v && Date.now() - v.created <= PENDING_TTL_MS ? v : null;
}

async function updateRun(patch) {
  const lastRun = await store.get("lastRun", null);
  if (!lastRun || !geminiKey || `pending:${lastRun.nonce}` !== geminiKey) return;
  await store.set("lastRun", { ...lastRun, ...patch, updatedAt: Date.now() });
}

const messageListeners = [];

async function handle(msg) {
  switch (msg?.type) {
    case "summarize":
      return summarize(msg.url);
    case "openVideoInBackground":
      await openTab(msg.url, false);
      return true;
    case "status":
      await updateRun(msg.patch);
      return true;
    case "models":
      if (Array.isArray(msg.list)) await store.set("models", { list: msg.list, seenAt: Date.now() });
      return true;
    case "peekPrompt":
      return peekPrompt();
    case "ackPrompt":
      if (geminiKey) await store.del(geminiKey);
      return true;
    default:
      return false;
  }
}

// Same question the toolbar popup asks a tab: which video is this page about?
function findVideo() {
  for (const fn of messageListeners) {
    let answer = null;
    fn({ type: "findVideo" }, {}, (r) => (answer = r));
    if (answer) return answer;
  }
  return YTS.canonicalUrl(location.href);
}

const YTS_API = {
  runtime: {
    sendMessage: (msg) => handle(msg),
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
  },
  storage: {
    sync: { get: async (defaults) => ({ ...defaults, ...(await store.get("settings", {})) }) },
  },
  // Settings hold the prompt template and the last summarised video, so the panel only ever opens in the top
  // frame; buttons inside third-party iframes get no settings gesture.
  ...(window === window.top ? { openSettings: () => openSettingsPanel() } : {}),
};

function startModules(modules) {
  const host = location.hostname.toLowerCase();
  const top = window === window.top;
  const isYouTube = /(^|\.)youtube\.com$/.test(host);
  const isNoCookie = /(^|\.)youtube-nocookie\.com$/.test(host);
  const isEmbed = (isYouTube || isNoCookie) && location.pathname.startsWith("/embed/");
  let run = null;
  if (isGemini) run = top ? modules.gemini : null;
  else if (isEmbed) run = modules.embed;
  else if (isYouTube) run = top ? modules.youtube : null;
  else if (!isNoCookie && /^https?:$/.test(location.protocol)) run = modules.links;
  if (!run) return;

  if (top && gm.menu && !isGemini) {
    gm.menu("✦ Summarize video on this page", () => {
      const url = findVideo();
      if (url) summarize(url);
      else alert("No YouTube video found on this page.");
    });
  }
  if (top && gm.menu) gm.menu("⚙ Settings…", () => openSettingsPanel());
  // Gemini's driver polls for its prompt box, so it starts right away; the others need the DOM, which the
  // extension guarantees with run_at: document_idle.
  if (run === modules.gemini || document.readyState !== "loading") run();
  else document.addEventListener("DOMContentLoaded", run, { once: true });
}
