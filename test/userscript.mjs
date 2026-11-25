// End-to-end test of the userscript build in plain Playwright Chromium: node test/userscript.mjs
// A stub userscript manager (GM.* backed by a Map in this process, shared by all tabs and frames) loads
// yt-gemini-summarize.user.js at document-start, as Tampermonkey/Violentmonkey would.
import { chromium } from "playwright";
import http from "node:http";
import path from "node:path";
import fs from "node:fs";

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, "test-results");
fs.mkdirSync(out, { recursive: true });
const userscript = fs.readFileSync(path.join(root, "yt-gemini-summarize.user.js"), "utf8");
const results = [];
const check = (name, ok, extra = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
};

const server = http.createServer((_req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(`<!doctype html><body style="font:16px sans-serif;padding:40px">
    <p>Text link: <a id="l1" href="https://youtu.be/dQw4w9WgXcQ">a video</a> and
       <a id="l2" href="https://example.com">not a video</a></p>
    <iframe id="emb" width="560" height="315" src="https://www.youtube.com/embed/jNQXAC9IVRw"></iframe>
  </body>`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const local = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch({ channel: "chromium", headless: !process.env.HEADED });
const ctx = await browser.newContext();
const values = new Map();
const opened = [];
await ctx.exposeBinding("__ytsGM", async (_source, op, key, value) => {
  if (op === "get") return values.has(key) ? values.get(key) : value;
  if (op === "set") return void values.set(key, value);
  if (op === "del") return void values.delete(key);
  if (op === "list") return [...values.keys()];
  if (op === "open") {
    opened.push({ url: key, options: value });
    const p = await ctx.newPage();
    p.goto(key).catch(() => {});
    return null;
  }
});
await ctx.addInitScript(`(() => {
  const call = (...a) => window.__ytsGM(...a);
  // The settings panel uses a closed shadow root; open it here (test only) so locators can reach inside.
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const root = attach.call(this, this.localName === "yts-settings" ? { ...init, mode: "open" } : init);
    if (this.localName === "yts-settings") window.__ytsPanelMode = init.mode;
    return root;
  };
  window.__ytsMenu = {};
  window.GM = {
    info: { scriptHandler: "playwright-stub" },
    getValue: (k, d) => call("get", k, d),
    setValue: (k, v) => call("set", k, v),
    deleteValue: (k) => call("del", k),
    listValues: () => call("list"),
    openInTab: (u, o) => call("open", u, o),
    registerMenuCommand: (label, fn) => { window.__ytsMenu[label] = fn; },
  };
})();
${userscript}`);

const errors = [];
const watch = (p) => p.on("pageerror", (e) => errors.push(`${p.url()}: ${e.message}`));
ctx.on("page", watch);
const nextGemini = () => ctx.waitForEvent("page", { timeout: 10000 });

async function geminiResult(gem) {
  await gem.waitForTimeout(12000);
  const sent = await gem.locator("user-query, .query-text").first().innerText({ timeout: 2000 }).catch(() => "");
  const mode = await gem.locator('[data-test-id="bard-mode-menu-button"]').getAttribute("aria-label").catch(() => null);
  return { sent, mode, url: gem.url() };
}

try {
  const page = await ctx.newPage();
  await page.goto("https://www.youtube.com/results?search_query=lofi", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("yts-summarize", { timeout: 20000 }).catch(() => {});
  const thumbs = await page.locator("yts-summarize").count();
  check("search result thumbnails get buttons", thumbs > 5, `${thumbs} buttons`);

  // A page can dispatch events at the button host; none of them may summarize or open settings.
  const forged = await page.evaluate(async () => {
    const b = document.querySelector("yts-summarize");
    b.click();
    b.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, shiftKey: true }));
    b.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true }));
    b.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, composed: true }));
    await new Promise((r) => setTimeout(r, 800));
    return !!document.querySelector("yts-settings");
  });
  check("forged click/contextmenu/keydown are ignored", opened.length === 0 && !forged && !values.has("lastRun"),
    `opened ${opened.length}, panel ${forged}`);

  const before = page.url();
  const [gem] = await Promise.all([nextGemini(), page.locator("yts-summarize").first().click({ force: true })]);
  check("click opens Gemini next to the tab with a nonce", /^https:\/\/gemini\.google\.com\/app#yts=[0-9a-f]+$/.test(opened[0]?.url)
    && opened[0].options?.insert === true, opened[0]?.url);
  check("click does not navigate YouTube", page.url() === before);
  const r1 = await geminiResult(gem);
  check("Gemini chat started with summarize prompt", /summarize https:\/\/www\.youtube\.com\/watch\?v=/.test(r1.sent), r1.sent.split("\n").pop());
  check("Gemini model set to Flash-Lite", /currently Flash-Lite/i.test(r1.mode || ""), r1.mode);
  check("nonce stripped from Gemini URL", !r1.url.includes("yts="), r1.url);
  const run = values.get("lastRun");
  check("last run recorded and prompt consumed", run?.stage === "sent" && ![...values.keys()].some((k) => k.startsWith("pending:")),
    `${run?.stage} / ${run?.modelResult}`);
  check("model list recorded", values.get("models")?.list?.some((m) => /Flash-Lite/.test(m.label)));
  await gem.screenshot({ path: path.join(out, "userscript-gemini.png") }).catch(() => {});
  await gem.close();

  // A Gemini tab opened without a nonce must not pick up anyone's prompt after the short fallback window.
  values.set("pending:stale", { prompt: "should not be sent", model: "", autoSend: true, created: Date.now() - 60000 });
  const plain = await ctx.newPage();
  await plain.goto("https://gemini.google.com/app");
  await plain.waitForTimeout(8000);
  const stray = await plain.locator("user-query, .query-text").count();
  check("plain Gemini tab ignores pending prompts", stray === 0 && values.has("pending:stale"));
  values.delete("pending:stale");
  await plain.close();

  await page.locator("yts-summarize").first().click({ button: "right", force: true });
  const panel = page.locator("yts-settings");
  await panel.waitFor({ timeout: 3000 }).catch(() => {});
  const panelText = await panel.locator(".panel").innerText().catch(() => "");
  check("right-click opens settings with last run", /last summary/i.test(panelText) && /Sent/.test(panelText), panelText.split("\n").slice(0, 4).join(" | "));
  const opts = await panel.locator("#model option").allTextContents();
  check("settings list Gemini's models", opts.some((o) => /Flash-Lite/.test(o)), opts.join(" | "));
  check("settings panel shadow root is closed", (await page.evaluate(() => window.__ytsPanelMode)) === "closed");
  // Synthetic edits (what a hostile page could do if it reached the controls) must not be saved.
  await panel.locator("#template").evaluate((t) => {
    t.value = "forged {url}";
    t.dispatchEvent(new Event("input", { bubbles: true }));
    t.dispatchEvent(new Event("change", { bubbles: true }));
    const box = t.getRootNode().querySelector("#autoSend");
    box.checked = false;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    box.checked = true;
    t.getRootNode().querySelector(".close").dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await page.waitForTimeout(300);
  check("forged close click leaves the panel open", (await panel.count()) === 1);
  check("forged settings change is not saved", !values.has("settings"), JSON.stringify(values.get("settings")));
  await panel.locator("#template").evaluate((t) => (t.value = ""));
  await panel.locator("#template").click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("tl;dr {url}");
  await panel.locator("#template").blur();
  await panel.locator("#autoSend").uncheck();
  await page.waitForTimeout(300);
  check("settings save to GM storage", values.get("settings")?.template === "tl;dr {url}" && values.get("settings")?.autoSend === false,
    JSON.stringify(values.get("settings")));
  await page.screenshot({ path: path.join(out, "userscript-settings.png") });
  await page.keyboard.press("Escape");
  check("Escape closes settings", (await panel.count()) === 0);

  await page.goto("https://www.youtube.com/watch?v=jNQXAC9IVRw", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#yts-page-button", { timeout: 20000 }).catch(() => {});
  const inline = await page
    .waitForFunction(() => document.getElementById("yts-page-button")?.parentElement?.tagName === "H1", null, { timeout: 15000 })
    .then(() => true, () => false);
  check("watch page button inline after title", inline);
  const [gem2] = await Promise.all([nextGemini(), page.locator("#yts-page-button").click()]);
  await gem2.waitForTimeout(12000);
  const typed = await gem2.locator('.ql-editor, [contenteditable="true"], textarea').first().innerText({ timeout: 2000 }).catch(() => "");
  check("settings apply: custom prompt typed, not sent", /tl;dr https:\/\/www\.youtube\.com\/watch\?v=jNQXAC9IVRw/.test(typed)
    && values.get("lastRun")?.stage === "inserted", `${typed} / ${values.get("lastRun")?.stage}`);
  await gem2.close();
  values.delete("settings");

  await page.goto(local);
  await page.waitForTimeout(1500);
  await page.hover("#l1");
  await page.waitForTimeout(300);
  check("hover over YouTube link shows button", await page.evaluate(() =>
    [...document.querySelectorAll("yts-summarize")].some((b) => b.style.display !== "none")));
  const frame = page.frames().find((f) => f.url().includes("/embed/"));
  await frame?.waitForSelector("yts-summarize", { timeout: 15000 }).catch(() => {});
  check("embed iframe gets button", frame ? (await frame.locator("yts-summarize").count()) === 1 : false);
  if (frame) {
    await frame.locator("yts-summarize").click({ button: "right", force: true });
    await page.waitForTimeout(500);
    const inFrame = await frame.locator("yts-settings").count();
    check("settings never open inside an iframe", inFrame === 0 && (await page.locator("yts-settings").count()) === 0);
  }
  const menu = await page.evaluate(() => Object.keys(window.__ytsMenu));
  check("menu commands registered once in top frame", menu.length === 2, menu.join(" | "));
  opened.length = 0;
  const [gem3] = await Promise.all([nextGemini(), page.evaluate(() => window.__ytsMenu["✦ Summarize video on this page"]())]);
  check("menu command summarizes the page's embed", values.get("lastRun")?.url === "https://www.youtube.com/watch?v=jNQXAC9IVRw", values.get("lastRun")?.url);
  await gem3.close();
} finally {
  console.log(errors.filter((e) => /yts|YTS|summar|userscript/i.test(e)).join("\n") || "INFO no userscript page errors");
  await browser.close();
  server.close();
}
process.exit(results.every(Boolean) ? 0 : 1);
