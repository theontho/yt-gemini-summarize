import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";

const origin = "https://www.youtube.com";
const thumbnail = "/watch?v=dQw4w9WgXcQ";
const preview = "/watch?v=jNQXAC9IVRw&list=RDjNQXAC9IVRw";
const browser = await chromium.launch({ channel: "chromium", headless: !process.env.HEADED });

try {
  const ctx = await browser.newContext();
  await ctx.route(`${origin}/**`, (route) => route.fulfill({
    contentType: "text/html",
    body: route.request().url() === `${origin}/results` ? `
      <a id="thumb" href="${thumbnail}" style="display:block;width:300px;height:120px">
        <img width="300" height="120" alt="">
      </a>
      <ytd-video-preview style="display:block;position:relative;width:280px;height:120px">
        <a class="ytdVideoPreviewMediaContainerLink" href="${preview}" style="display:block"></a>
        <div id="player" style="height:100%">Preview video</div>
      </ytd-video-preview>
      <ytd-video-preview style="display:block;position:relative;width:280px;height:120px">
        <a id="linked-preview" href="${preview}" style="display:block;height:100%">Linked preview video</a>
      </ytd-video-preview>` : "",
  }));
  const opened = new EventEmitter();
  const nextOpen = () => once(opened, "tab", { signal: AbortSignal.timeout(5000) });
  const calls = [];
  const errors = [];
  await ctx.exposeBinding("recordOpen", (_source, url, options) => {
    calls.push({ url, options });
    opened.emit("tab");
  });
  const userscript = readFileSync(new URL("../yt-gemini-summarize.user.js", import.meta.url), "utf8");
  await ctx.addInitScript(`
    window.GM = {
      getValue: (_key, fallback) => fallback,
      setValue: () => {},
      openInTab: (url, options) => window.recordOpen(url, options),
    };
    ${userscript}
  `);
  const page = await ctx.newPage();
  page.on("pageerror", (error) => errors.push(error));
  await page.goto(`${origin}/results`);
  const overlay = page.locator("#player + yts-summarize");
  await overlay.waitFor({ timeout: 5000 });
  assert.equal(await page.locator("#player").evaluate((player) => getComputedStyle(player).cursor), "pointer");

  for (const [selector, position, href] of [
    ["#thumb", { x: 200, y: 80 }, thumbnail],
    ["#thumb > yts-summarize", undefined, thumbnail],
    ["#linked-preview", { x: 200, y: 80 }, preview],
  ]) {
    const [tab] = await Promise.all([
      ctx.waitForEvent("page", { timeout: 5000 }),
      page.locator(selector).click({ button: "middle", position, timeout: 5000 }),
    ]);
    await tab.waitForLoadState("domcontentloaded", { timeout: 5000 });
    assert.equal(tab.url(), `${origin}${href}`, selector);
    await tab.close();
  }
  assert.equal(calls.length, 0, "native middle-clicks must not also open a userscript tab");

  await overlay.evaluate((button) => button.dispatchEvent(new MouseEvent("auxclick", {
    button: 1, bubbles: true, composed: true, cancelable: true,
  })));
  for (const target of [page.locator("#player"), overlay]) {
    await Promise.all([nextOpen(), target.click({ button: "middle", timeout: 5000 })]);
  }
  assert.deepEqual(calls, Array.from({ length: 2 }, () => ({
    url: `${origin}${preview}`,
    options: { active: false, insert: true, setParent: true },
  })), "only trusted middle-clicks open the exact preview video in a background tab");
  assert.equal(page.url(), `${origin}/results`);

  await Promise.all([nextOpen(), overlay.click({ timeout: 5000 })]);
  assert.match(calls[2].url, /^https:\/\/gemini\.google\.com\/app#yts=/);
  assert.equal(calls[2].options.active, true, "primary click still summarizes in Gemini");
  assert.deepEqual(errors, []);
  console.log("PASS native thumbnail navigation, preview middle-click and primary overlay click");
} finally {
  await browser.close();
}
