// Userscript settings panel: the toolbar popup's settings and last-run status in an in-page overlay.
// POPUP_CSS is popup.css, inlined by scripts/build-userscript.mjs.
const FALLBACK_MODELS = ["Flash-Lite", "Flash", "Pro"];
const CUSTOM_MODEL = "__custom__";
const STAGE_TEXT = {
  opening: "Opening Gemini…",
  loading: "Waiting for Gemini to load…",
  model: "Choosing model…",
  inserted: "Prompt typed (auto-send off)",
  sent: "Sent",
  error: "Failed",
};
const PANEL_CSS = `
  :host { all: initial; position: fixed; inset: 0; z-index: 2147483647; }
  .backdrop { position: fixed; inset: 0; background: rgba(0,0,0,.35); }
  .panel {
    position: fixed; top: 16px; right: 16px; max-width: calc(100vw - 32px); max-height: calc(100vh - 32px);
    overflow: auto; box-sizing: border-box; border-radius: 12px; background: Canvas; color: CanvasText;
    box-shadow: 0 8px 32px rgba(0,0,0,.35);
  }
  header { justify-content: space-between; }
  .close { font-size: 18px; text-decoration: none; }
`;

let panelHost = null;

function el(tag, props = {}, ...children) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children.filter((c) => c != null));
  return e;
}

// The panel lives in the page's DOM. Its shadow root is closed so the page can't read the settings or last
// run out of it, and every control ignores synthetic events so the page can't drive it.
const onTrusted = (target, type, fn, options) =>
  target.addEventListener(type, (e) => e.isTrusted && fn(e), options);

async function openSettingsPanel() {
  if (window !== window.top || panelHost?.isConnected) return;
  panelHost = el("yts-settings");
  const root = panelHost.attachShadow({ mode: "closed" });
  const css = POPUP_CSS.replace(/:root\b/g, ":host").replace(/(^|\n)body\s*\{/g, "$1.panel {");
  const field = (tag, props) => el(tag, props);
  const model = field("select", { id: "model" });
  const customModel = field("input", { type: "text", id: "customModel", hidden: true,
    placeholder: "Model name as shown in Gemini, e.g. Pro" });
  const modelNote = field("div", { className: "note" });
  const template = field("textarea", { id: "template", rows: 3 });
  const autoSend = field("input", { type: "checkbox", id: "autoSend" });
  const otherSites = field("input", { type: "checkbox", id: "otherSites" });
  const saved = field("span", { id: "saved" });
  const reset = field("button", { className: "link", textContent: "Reset defaults" });
  const lastRun = field("div", { id: "lastRun", className: "value muted", textContent: "None yet" });
  const close = field("button", { className: "link close", title: "Close", textContent: "×" });
  const backdrop = el("div", { className: "backdrop" });
  const panel = el("div", { className: "panel", role: "dialog", ariaLabel: "YouTube → Gemini settings" },
    el("header", {}, el("h1", { textContent: "✦ YouTube → Gemini" }), close),
    el("section", { id: "status" }, el("div", { className: "label", textContent: "Last summary" }), lastRun),
    el("section", { id: "settings" },
      el("label", {}, "Model", model), customModel, modelNote,
      el("label", {}, "Prompt ", el("small", { textContent: "{url} = video link" }), template),
      el("label", { className: "check" }, autoSend, " Send automatically"),
      el("label", { className: "check" }, otherSites, " Buttons on links and embeds on other sites"),
      el("div", { className: "foot" }, saved, reset)),
  );
  root.append(el("style", { textContent: css + PANEL_CSS }), backdrop, panel);
  // Keep the page (YouTube shortcuts, link handlers) from reacting to typing and clicks in the panel.
  for (const type of ["keydown", "keyup", "keypress", "click", "mousedown", "pointerdown", "contextmenu"]) {
    panelHost.addEventListener(type, (e) => e.stopPropagation());
  }

  const fitTemplate = () => {
    template.style.height = "auto";
    template.style.height = `${template.scrollHeight + template.offsetHeight - template.clientHeight}px`;
  };

  async function renderModels() {
    const s = await settings();
    const seen = (await store.get("models", null))?.list || [];
    const names = seen.length ? seen.map((m) => m.name) : FALLBACK_MODELS;
    model.replaceChildren(el("option", { value: "", textContent: "Gemini default" }));
    for (const name of names) {
      const m = seen.find((x) => x.name === name);
      let text = m?.label || name;
      if (m?.hint) text += ` — ${m.hint}`;
      if (m && !m.enabled) text += " (needs sign-in/plan)";
      model.append(el("option", { value: name, textContent: text }));
    }
    model.append(el("option", { value: CUSTOM_MODEL, textContent: "Other…" }));
    const match = names.find((n) => n.toLowerCase() === s.model.toLowerCase());
    const known = s.model === "" || match !== undefined;
    model.value = known ? match ?? "" : CUSTOM_MODEL;
    customModel.hidden = known;
    customModel.value = known ? "" : s.model;
    const chosen = seen.find((m) => m.name.toLowerCase() === s.model.toLowerCase());
    modelNote.textContent = !seen.length
      ? "Model list refreshes after the first summary."
      : chosen && !chosen.enabled
        ? `${chosen.name} isn't available in your Gemini session; it'll fall back to Gemini's default.`
        : "";
  }

  async function renderSettings() {
    const s = await settings();
    template.value = s.template;
    autoSend.checked = s.autoSend;
    otherSites.checked = s.otherSites;
    fitTemplate();
    await renderModels();
  }

  async function renderLastRun() {
    const r = await store.get("lastRun", null);
    if (!r) return;
    const done = ["sent", "inserted", "error"].includes(r.stage);
    const stale = !done && Date.now() - (r.updatedAt || r.startedAt) > 60000;
    const cls = stale ? "warn" : r.stage === "error" ? "err" : done ? "ok" : "muted";
    const lines = [
      el("div", {}, el("span", { className: cls, textContent: stale ? "Stopped (Gemini tab closed or stuck?)" : STAGE_TEXT[r.stage] || r.stage }),
        " · ", el("a", { href: r.url, target: "_blank", textContent: r.url.replace("https://www.", "") })),
    ];
    if (r.activeModel || r.modelResult) {
      const warn = ["unavailable", "not-found", "no-menu", "no-picker", "failed"].includes(r.modelResult);
      lines.push(el("div", {}, "Model: ", el("span", { className: warn ? "warn" : "ok",
        textContent: warn ? `${r.model || "default"} unavailable (${r.modelResult}) — used ${r.activeModel || "Gemini default"}`
          : r.activeModel || "Gemini default" })));
    }
    if (r.error) lines.push(el("div", { className: "err", textContent: r.error }));
    lastRun.className = "";
    lastRun.replaceChildren(...lines);
  }

  let savedTimer;
  async function save(patch) {
    await store.set("settings", { ...(await store.get("settings", {})), ...patch });
    saved.textContent = "Saved";
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => (saved.textContent = ""), 1200);
  }

  onTrusted(model, "change", async () => {
    const custom = model.value === CUSTOM_MODEL;
    customModel.hidden = !custom;
    if (custom) return customModel.focus();
    await save({ model: model.value });
    renderModels();
  });
  onTrusted(customModel, "change", () => save({ model: customModel.value.trim() }));
  onTrusted(template, "change", () => save({ template: template.value.trim() || YTS.DEFAULTS.template }));
  template.addEventListener("input", fitTemplate);
  onTrusted(autoSend, "change", () => save({ autoSend: autoSend.checked }));
  onTrusted(otherSites, "change", () => save({ otherSites: otherSites.checked }));
  onTrusted(reset, "click", async () => {
    await store.set("settings", { ...YTS.DEFAULTS });
    await renderSettings();
    save({});
  });

  const timer = setInterval(() => (panelHost?.isConnected ? renderLastRun() : clearInterval(timer)), 1000);
  const dismiss = () => {
    clearInterval(timer);
    panelHost.remove();
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (e) => e.isTrusted && e.key === "Escape" && dismiss();
  onTrusted(close, "click", dismiss);
  onTrusted(backdrop, "click", dismiss);
  document.addEventListener("keydown", onKey, true);

  (document.body || document.documentElement).appendChild(panelHost);
  await renderSettings();
  await renderLastRun();
  template.focus();
}
