import { store, loadSettings, saveSettings, loadChat, saveChat } from "./store.js";
import { parseFile, kindOf } from "./parsers.js";
import { chunkSections, BM25, retrieve, extractiveAnswer, highlight, escapeHtml, loadEmbedder, embed, tokenize } from "./rag.js";
import { streamAnswer, describeError } from "./llm.js";
import { SAMPLE } from "./sample.js";

const MARKED_URL = "https://esm.sh/marked@15.0.12";
const PURIFY_URL = "https://esm.sh/dompurify@3.2.6";

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

const state = {
  settings: loadSettings(),
  docs: [],
  chunks: [],
  bm25: new BM25(),
  messages: loadChat(),
  busy: false,
  abort: null,
};

const $ = (sel) => document.querySelector(sel);
const el = {
  sidebar: $("#sidebar"), scrim: $("#scrim"), drawer: $("#drawer"),
  dropzone: $("#dropzone"), fileInput: $("#fileInput"),
  docList: $("#docList"), docCount: $("#docCount"), emptyLib: $("#emptyLib"), stats: $("#stats"),
  modePill: $("#modePill"), thread: $("#thread"), hero: $("#hero"), suggestions: $("#suggestions"),
  composer: $("#composer"), input: $("#input"), sendBtn: $("#sendBtn"), topbarText: $("#topbarText"),
  settingsDialog: $("#settingsDialog"), pasteDialog: $("#pasteDialog"),
};

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

/* ------------------------------------------------------------------ */
/* Markdown rendering (lazy, sanitized)                                */
/* ------------------------------------------------------------------ */

let md = null;
async function loadMarkdown() {
  if (md) return md;
  try {
    const [{ marked }, purify] = await Promise.all([import(MARKED_URL), import(PURIFY_URL)]);
    const DOMPurify = purify.default || purify;
    marked.setOptions({ gfm: true, breaks: false });
    md = (text) => DOMPurify.sanitize(marked.parse(text));
  } catch {
    md = (text) => escapeHtml(text).replace(/\n/g, "<br>");
  }
  return md;
}
const renderMd = (text) => (md ? md(text) : escapeHtml(text).replace(/\n/g, "<br>"));

/** Replace [1], [2][3], [1, 4] in text nodes with clickable citation chips. */
function linkCitations(root, results) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement.closest("code,pre,a") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  while (walker.nextNode()) if (/\[\d+(?:\s*[,–-]\s*\d+)*\]/.test(walker.currentNode.nodeValue)) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const frag = document.createDocumentFragment();
    const parts = node.nodeValue.split(/(\[\d+(?:\s*[,–-]\s*\d+)*\])/);
    for (const part of parts) {
      const m = /^\[(.+)\]$/.exec(part);
      if (!m) { frag.append(part); continue; }
      const nums = m[1].split(/\s*,\s*/).flatMap((x) => {
        const r = /^(\d+)\s*[–-]\s*(\d+)$/.exec(x);
        if (!r) return [Number(x)];
        const out = [];
        for (let i = +r[1]; i <= +r[2] && out.length < 12; i++) out.push(i);
        return out;
      });
      for (const n of nums) {
        if (!results[n - 1]) { frag.append(`[${n}]`); continue; }
        const b = document.createElement("button");
        b.className = "cite";
        b.type = "button";
        b.textContent = n;
        b.title = `${results[n - 1].docName}${results[n - 1].page ? ` · p.${results[n - 1].page}` : ""}`;
        b.dataset.cite = n;
        frag.append(b);
      }
    }
    node.replaceWith(frag);
  }
}

/* ------------------------------------------------------------------ */
/* Library                                                             */
/* ------------------------------------------------------------------ */

function rebuildIndex() {
  state.chunks = [];
  for (const d of state.docs) {
    d.chunks.forEach((c, idx) => {
      state.chunks.push({ key: `${d.id}:${idx}`, docId: d.id, docName: d.name, idx, text: c.text, page: c.page, emb: c.emb || null });
    });
  }
  state.bm25.reset(state.chunks.map((c) => ({ key: c.key, text: c.text, title: c.docName })));
  renderLibrary();
}

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function renderLibrary() {
  el.docList.innerHTML = "";
  for (const d of state.docs) {
    const li = document.createElement("li");
    li.className = "doc";
    li.innerHTML = `
      <div class="doc-icon ${d.kind}">${d.kind.toUpperCase().slice(0, 4)}</div>
      <div style="min-width:0">
        <div class="doc-name" title="${escapeHtml(d.name)}">${escapeHtml(d.name)}</div>
        <div class="doc-meta">${d.chunks.length} chunks · ${fmtSize(d.size)}${d.chunks.some((c) => c.emb) ? " · semantic" : ""}</div>
      </div>
      <button class="doc-del" aria-label="Remove ${escapeHtml(d.name)}" title="Remove">
        <svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12M9 7V4h6v3"/></svg>
      </button>`;
    li.querySelector(".doc-del").onclick = () => removeDoc(d.id);
    el.docList.append(li);
  }
  for (const p of pending.values()) el.docList.append(p);
  const n = state.docs.length;
  el.docCount.textContent = n;
  el.emptyLib.classList.toggle("hidden", n > 0 || pending.size > 0);
  const words = state.docs.reduce((s, d) => s + (d.words || 0), 0);
  el.stats.textContent = `${state.chunks.length} passages · ${words.toLocaleString()} words indexed`;
  renderSuggestions();
}

const pending = new Map();
function pendingRow(name) {
  const li = document.createElement("li");
  li.className = "doc processing";
  li.innerHTML = `<div class="doc-icon ${kindOf(name)}">${kindOf(name).toUpperCase().slice(0, 4)}</div>
    <div style="min-width:0"><div class="doc-name">${escapeHtml(name)}</div><div class="doc-meta">Reading…</div></div><span></span>`;
  return li;
}

async function addDocument({ name, size, sections }) {
  const chunks = chunkSections(sections, state.settings.chunkSize);
  if (!chunks.length) throw new Error("No readable text found.");
  const words = sections.reduce((s, x) => s + (x.text.match(/\S+/g)?.length || 0), 0);
  const doc = { id: uid(), name, kind: kindOf(name), size, words, addedAt: Date.now(), sections, chunks };
  if (state.settings.semantic) await embedDoc(doc);
  await store.put(doc);
  state.docs.push(doc);
  rebuildIndex();
  return doc;
}

async function ingestFiles(files) {
  const list = [...files];
  if (!list.length) return;
  closeSidebarMobile();
  for (const file of list) {
    const id = uid();
    const row = pendingRow(file.name);
    pending.set(id, row);
    renderLibrary();
    const meta = row.querySelector(".doc-meta");
    try {
      if (file.size > 60 * 1024 * 1024) throw new Error("File is larger than 60 MB.");
      const sections = await parseFile(file, (p) => (meta.textContent = `Reading… ${Math.round(p * 100)}%`));
      meta.textContent = "Indexing…";
      const doc = await addDocument({ name: file.name, size: file.size, sections });
      toast(`Added “${doc.name}” · ${doc.chunks.length} chunks`);
    } catch (err) {
      console.error(err);
      toast(`Couldn't add ${file.name}: ${err.message}`, true);
    } finally {
      pending.delete(id);
      renderLibrary();
    }
  }
}

async function removeDoc(id) {
  const d = state.docs.find((x) => x.id === id);
  if (!d) return;
  await store.remove(id);
  state.docs = state.docs.filter((x) => x.id !== id);
  rebuildIndex();
  toast(`Removed “${d.name}”`);
}

/* ------------------------------------------------------------------ */
/* Semantic embeddings                                                 */
/* ------------------------------------------------------------------ */

const progressEl = $("#embedProgress");
function showProgress(frac, label) {
  progressEl.classList.remove("hidden");
  progressEl.querySelector("i").style.width = `${Math.round(frac * 100)}%`;
  progressEl.querySelector("span").textContent = `${label} · ${Math.round(frac * 100)}%`;
  el.stats.textContent = `${label} · ${Math.round(frac * 100)}%`;
}
function hideProgress() {
  progressEl.classList.add("hidden");
  renderLibrary();
}

async function embedDoc(doc) {
  const todo = doc.chunks.filter((c) => !c.emb);
  if (!todo.length) return;
  await loadEmbedder(showProgress);
  const vecs = await embed(todo.map((c) => c.text), showProgress);
  todo.forEach((c, i) => (c.emb = vecs[i]));
  hideProgress();
}

async function enableSemantic() {
  try {
    await loadEmbedder(showProgress);
    for (const d of state.docs) {
      if (d.chunks.some((c) => !c.emb)) {
        await embedDoc(d);
        await store.put(d);
      }
    }
    hideProgress();
    rebuildIndex();
    toast("Semantic search is on");
  } catch (err) {
    console.error(err);
    hideProgress();
    state.settings.semantic = false;
    saveSettings(state.settings);
    toast(`Couldn't load the embedding model: ${err.message}`, true);
  }
}

async function rechunkAll() {
  for (const d of state.docs) {
    d.chunks = chunkSections(d.sections, state.settings.chunkSize);
    if (state.settings.semantic) await embedDoc(d);
    await store.put(d);
  }
  rebuildIndex();
  toast(`Re-indexed with ${state.settings.chunkSize}-character chunks`);
}

/* ------------------------------------------------------------------ */
/* Conversation                                                        */
/* ------------------------------------------------------------------ */

function renderSuggestions() {
  const hasSample = state.docs.some((d) => d.name === SAMPLE.name);
  let items;
  if (!state.docs.length) items = ["Load the sample guide and ask what problem RAG solves", "How should I choose a chunk size?"];
  else if (hasSample && state.docs.length === 1) items = SAMPLE.suggestions;
  else {
    const names = state.docs.slice(-2).map((d) => d.name.replace(/\.[^.]+$/, ""));
    items = [`Summarize “${names[0]}”`, `What are the key takeaways?`, ...(names[1] ? [`Compare “${names[0]}” and “${names[1]}”`] : []), `List any dates, numbers or deadlines mentioned`];
  }
  el.suggestions.innerHTML = "";
  items.forEach((t, i) => {
    const b = document.createElement("button");
    b.className = "suggestion";
    b.type = "button";
    b.style.animationDelay = `${0.04 * i + 0.15}s`;
    b.innerHTML = `<span></span><svg viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg>`;
    b.querySelector("span").textContent = t;
    b.onclick = async () => {
      if (!state.docs.length) {
        await loadSample();
        ask(i === 0 ? "What problem does RAG solve?" : t);
      } else ask(t);
    };
    el.suggestions.append(b);
  });
}

function setBusy(b) {
  state.busy = b;
  el.sendBtn.classList.toggle("stop", b);
  el.sendBtn.setAttribute("aria-label", b ? "Stop" : "Send");
  el.sendBtn.title = b ? "Stop generating" : "Send";
  updateSendState();
}
function updateSendState() {
  el.sendBtn.disabled = !state.busy && !el.input.value.trim();
}

function scrollToBottom(force = false) {
  const t = el.thread;
  const near = t.scrollHeight - t.scrollTop - t.clientHeight < 160;
  if (force || near) t.scrollTop = t.scrollHeight;
}

function renderUser(text) {
  const div = document.createElement("div");
  div.className = "msg user";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = text;
  div.append(bubble);
  el.thread.append(div);
}

function renderAssistantShell() {
  const div = document.createElement("div");
  div.className = "msg assistant";
  div.innerHTML = `<div class="avatar mark" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.2" class="mark-core"/><path d="M12 3.5a8.5 8.5 0 018.5 8.5M12 20.5A8.5 8.5 0 013.5 12" class="mark-arc"/></svg></div><div class="answer"><div class="answer-label"></div><div class="notice-slot"></div><div class="prose"></div><div class="sources-slot"></div><div class="msg-actions"></div></div>`;
  el.thread.append(div);
  return div;
}

function labelFor(msg) {
  if (msg.mode === "claude") return `Lumen <span class="tag">${escapeHtml(msg.modelLabel || "Claude")}</span>`;
  if (msg.mode === "extractive") return `Lumen <span class="tag">local answer</span>`;
  return "Lumen";
}

function fillAssistant(div, msg) {
  div.querySelector(".answer-label").innerHTML = labelFor(msg);
  const prose = div.querySelector(".prose");
  if (msg.error) {
    prose.innerHTML = `<div class="error-box"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5v.01"/></svg><span>${escapeHtml(msg.error)}</span></div>`;
  } else {
    prose.innerHTML = renderMd(msg.content || "");
    linkCitations(prose, msg.results || []);
  }
  if (msg.mode === "extractive") {
    div.querySelector(".notice-slot").innerHTML = `<div class="notice"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.01"/></svg><span>Local answer: generated from your documents. No API key required.</span></div>`;
  }
  renderSources(div.querySelector(".sources-slot"), msg);
  const actions = div.querySelector(".msg-actions");
  actions.innerHTML = "";
  if (msg.content) {
    const copy = document.createElement("button");
    copy.type = "button";
    copy.innerHTML = `<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 012-2h10"/></svg>Copy`;
    copy.onclick = async () => {
      await navigator.clipboard.writeText(msg.content);
      toast("Copied to clipboard");
    };
    actions.append(copy);
  }
  if (msg.question) {
    const retry = document.createElement("button");
    retry.type = "button";
    retry.innerHTML = `<svg viewBox="0 0 24 24"><path d="M4 4v6h6M20 20v-6h-6"/><path d="M20 10a8 8 0 00-14-4L4 10M4 14a8 8 0 0014 4l2-4"/></svg>Ask again`;
    retry.onclick = () => ask(msg.question);
    actions.append(retry);
  }
}

function renderSources(slot, msg) {
  slot.innerHTML = "";
  const results = msg.results || [];
  if (!results.length) return;
  const cited = new Set([...(msg.content || "").matchAll(/\[(\d+)\]/g)].map((m) => +m[1]));
  // Cited sources first, then the rest.
  const order = results.map((r, i) => i).sort((a, b) => (cited.has(b + 1) ? 1 : 0) - (cited.has(a + 1) ? 1 : 0));
  const wrap = document.createElement("div");
  wrap.className = "sources";
  wrap.innerHTML = `<div class="sources-head"><svg viewBox="0 0 24 24"><path d="M4 5a2 2 0 012-2h9l5 5v11a2 2 0 01-2 2H6a2 2 0 01-2-2z"/><path d="M14 3v5h5"/></svg>${results.length} source${results.length === 1 ? "" : "s"}${cited.size ? ` · ${cited.size} cited` : ""}</div><div class="source-grid"></div>`;
  const grid = wrap.querySelector(".source-grid");
  order.forEach((i, k) => {
    const r = results[i];
    const b = document.createElement("button");
    b.type = "button";
    b.className = "source-card";
    b.style.animationDelay = `${k * 0.03}s`;
    if (msg.content && cited.size && !cited.has(i + 1)) b.classList.add("uncited");
    const pct = Math.max(4, Math.round(r.score * 100));
    b.innerHTML = `
      <div class="sc-top"><span class="sc-num">${i + 1}</span><span class="sc-name">${escapeHtml(r.docName)}</span>${r.page ? `<span class="sc-page">p. ${r.page}</span>` : ""}</div>
      <div class="sc-snip">${escapeHtml(r.text.replace(/^\s*#+\s*/gm, "").slice(0, 220))}</div>
      <div class="sc-score"><span class="meter"><i style="width:${pct}%"></i></span>${pct}%</div>`;
    b.onclick = () => openSource(msg, i);
    grid.append(b);
  });
  slot.append(wrap);
}

function renderThread() {
  el.thread.querySelectorAll(".msg").forEach((n) => n.remove());
  el.hero.classList.toggle("hidden", state.messages.length > 0);
  for (const m of state.messages) {
    if (m.role === "user") renderUser(m.content);
    else fillAssistant(renderAssistantShell(), m);
  }
  const firstQ = state.messages.find((m) => m.role === "user");
  el.topbarText.textContent = firstQ ? firstQ.content.slice(0, 80) : "New conversation";
  if (state.messages.length) scrollToBottom(true);
  else el.thread.scrollTop = 0;
}

/** Earlier completed Claude turns, as plain user/assistant text pairs. */
function buildHistory() {
  const out = [];
  for (let i = 0; i < state.messages.length - 1; i++) {
    const u = state.messages[i], a = state.messages[i + 1];
    if (u.role === "user" && a.role === "assistant" && a.mode === "claude" && a.content && !a.error) {
      out.push({ role: "user", content: u.content }, { role: "assistant", content: a.content });
      i++;
    }
  }
  return out.slice(-8);
}

async function ask(question) {
  question = question.trim();
  if (!question || state.busy) return;
  el.input.value = "";
  autosize();
  closeSidebarMobile();

  const history = buildHistory();
  state.messages.push({ role: "user", content: question });
  el.hero.classList.add("hidden");
  if (state.messages.length === 1) el.topbarText.textContent = question.slice(0, 80);
  renderUser(question);
  const div = renderAssistantShell();
  div.classList.add("streaming");
  const prose = div.querySelector(".prose");
  prose.innerHTML = `<div class="thinking"><span class="spinner"></span><span class="shimmer">Searching your knowledge base…</span></div>`;
  scrollToBottom(true);

  const msg = { role: "assistant", content: "", results: [], question };
  setBusy(true);

  try {
    if (!state.docs.length) {
      msg.mode = "info";
      msg.content = "Your knowledge base is empty. Upload a document from the sidebar, or click **Try a sample**, then ask again.";
      return;
    }

    // Short follow-ups ("and why?") borrow the previous question for retrieval.
    const prevQ = [...state.messages].reverse().find((m, i) => i > 0 && m.role === "user")?.content;
    const searchText = tokenize(question).length < 3 && prevQ ? `${question} ${prevQ}` : question;

    let queryEmbedding = null;
    if (state.settings.semantic && state.chunks.some((c) => c.emb)) {
      try { [queryEmbedding] = await embed([searchText]); } catch (e) { console.warn("Query embedding failed", e); }
    }
    msg.results = retrieve(state.chunks, state.bm25, searchText, { topK: state.settings.topK, queryEmbedding })
      .map(({ emb, ...r }) => r);

    if (!state.settings.apiKey) {
      msg.mode = "extractive";
      msg.content = extractiveAnswer(searchText, msg.results) ||
        (msg.results.length ? "No sentence matched closely — open the sources below to read the nearest passages." : "Nothing in your library matched that question. Try different words, or turn on semantic search in Settings.");
      return;
    }

    msg.mode = "claude";
    const modelSel = $("#model");
    msg.modelLabel = [...modelSel.options].find((o) => o.value === state.settings.model)?.text || state.settings.model;
    div.querySelector(".answer-label").innerHTML = labelFor(msg);
    prose.querySelector(".thinking .shimmer").textContent =
      `Reading ${msg.results.length} passage${msg.results.length === 1 ? "" : "s"}…`;

    await loadMarkdown();
    state.abort = new AbortController();
    let frame = 0;
    const paint = () => {
      frame = 0;
      prose.innerHTML = renderMd(msg.content) + `<span class="caret"></span>`;
      scrollToBottom();
    };
    const { stopReason } = await streamAnswer({
      apiKey: state.settings.apiKey,
      model: state.settings.model,
      effort: state.settings.effort,
      history,
      question,
      results: msg.results,
      signal: state.abort.signal,
      onText: (t) => {
        msg.content += t;
        if (!frame) frame = requestAnimationFrame(paint);
      },
    });
    cancelAnimationFrame(frame);
    if (stopReason === "refusal") {
      msg.error = "Claude declined to answer this request.";
    } else if (stopReason === "max_tokens") {
      msg.content += "\n\n*— answer cut off at the length limit —*";
    }
  } catch (err) {
    console.error(err);
    const text = await describeError(err);
    if (text === null) {
      if (!msg.content) msg.content = "*Stopped.*";
    } else msg.error = text;
  } finally {
    state.abort = null;
    const stick = el.thread.scrollHeight - el.thread.scrollTop - el.thread.clientHeight < 240;
    div.classList.remove("streaming");
    fillAssistant(div, msg);
    state.messages.push(msg);
    saveChat(state.messages);
    setBusy(false);
    if (stick) scrollToBottom(true);
  }
}

function newChat() {
  if (state.busy) state.abort?.abort();
  state.messages = [];
  saveChat(state.messages);
  renderThread();
  closeDrawer();
  el.input.focus();
}

/* ------------------------------------------------------------------ */
/* Source drawer                                                       */
/* ------------------------------------------------------------------ */

function openSource(msg, i) {
  const r = msg.results[i];
  if (!r) return;
  $("#drawerEyebrow").textContent = `Source ${i + 1} of ${msg.results.length}`;
  $("#drawerTitle").textContent = r.docName;
  const meta = [];
  if (r.page) meta.push(`page ${r.page}`);
  meta.push(`chunk ${r.idx + 1}`);
  meta.push(`relevance ${Math.round(r.score * 100)}%`);
  $("#drawerMeta").innerHTML = meta.map((m) => `<span>${escapeHtml(m)}</span>`).join("");

  // Show neighbouring chunks (if the document is still in the library) for context.
  const doc = state.docs.find((d) => d.id === r.docId);
  const prev = doc?.chunks[r.idx - 1]?.text;
  const next = doc?.chunks[r.idx + 1]?.text;
  const q = msg.question || "";
  const body = $("#drawerBody");
  body.innerHTML =
    (prev ? `<span class="ctx">…${escapeHtml(prev.slice(-280))}</span>` : "") +
    `<span class="focus">${highlight(r.text, q)}</span>` +
    (next ? `<span class="ctx">${escapeHtml(next.slice(0, 280))}…</span>` : "") +
    (!doc ? `<p class="muted">This document has since been removed from the library.</p>` : "");
  el.drawer.classList.add("open");
  el.drawer.setAttribute("aria-hidden", "false");
  el.scrim.classList.add("show");
  body.scrollTop = 0;
  requestAnimationFrame(() => body.querySelector(".focus")?.scrollIntoView({ block: "center" }));
}

function closeDrawer() {
  el.drawer.classList.remove("open");
  el.drawer.setAttribute("aria-hidden", "true");
  if (!el.sidebar.classList.contains("open")) el.scrim.classList.remove("show");
}
function closeSidebarMobile() {
  el.sidebar.classList.remove("open");
  if (!el.drawer.classList.contains("open")) el.scrim.classList.remove("show");
}

/* ------------------------------------------------------------------ */
/* Settings, theme, misc                                               */
/* ------------------------------------------------------------------ */

function applyTheme() {
  document.documentElement.dataset.theme = state.settings.theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", state.settings.theme === "dark" ? "#09090b" : "#fafaf9");
}

function updateModePill() {
  const live = !!state.settings.apiKey;
  el.modePill.classList.toggle("live", live);
  const name = { "claude-opus-5-5": "Opus 5.5", "claude-sonnet-5-5": "Sonnet 5.5", "claude-haiku-5-5": "Haiku 5.5" }[state.settings.model] || "Claude";
  const label = live ? `Claude ${name}` : "Local answer";
  el.modePill.querySelector("b").textContent = label;
  el.modePill.title = live ? "Answers are written by Claude from your documents" : "Answers are generated locally from your documents. No API key required";
  const chip = $("#modelChip");
  chip.querySelector("span").textContent = live ? `${name} · ${state.settings.effort} effort` : "Local answer";
  chip.title = live ? "Change model or effort" : "Local document answer mode — no API key required";
}

function openSettings() {
  const s = state.settings;
  $("#apiKey").value = s.apiKey;
  $("#model").value = s.model;
  $("#effort").value = s.effort;
  $("#topK").value = s.topK;
  $("#topKOut").textContent = s.topK;
  $("#chunkSize").value = s.chunkSize;
  $("#chunkOut").textContent = s.chunkSize;
  $("#semantic").checked = s.semantic;
  el.settingsDialog.showModal();
}

async function saveSettingsFromForm() {
  const s = state.settings;
  const prevChunk = s.chunkSize;
  const prevSemantic = s.semantic;
  s.apiKey = $("#apiKey").value.trim();
  s.model = $("#model").value;
  s.effort = $("#effort").value;
  s.topK = +$("#topK").value;
  s.chunkSize = +$("#chunkSize").value;
  s.semantic = $("#semantic").checked;
  saveSettings(s);
  updateModePill();
  if (s.apiKey && !/^sk-ant-/.test(s.apiKey)) toast("That doesn't look like an Anthropic API key (sk-ant-…)", true);
  else toast("Settings saved");
  if (s.chunkSize !== prevChunk && state.docs.length) await rechunkAll();
  if (s.semantic && !prevSemantic) await enableSemantic();
  if (!s.semantic && prevSemantic) rebuildIndex();
}

async function loadSample() {
  if (state.docs.some((d) => d.name === SAMPLE.name)) return toast("The sample is already in your library");
  const doc = await addDocument({ name: SAMPLE.name, size: new Blob([SAMPLE.text]).size, sections: [{ text: SAMPLE.text }] });
  toast(`Added the sample guide · ${doc.chunks.length} chunks`);
}

function toast(text, err = false) {
  const t = document.createElement("div");
  t.className = `toast${err ? " err" : ""}`;
  t.innerHTML = `<i></i><span></span>`;
  t.querySelector("span").textContent = text;
  $("#toasts").append(t);
  setTimeout(() => {
    t.classList.add("out");
    setTimeout(() => t.remove(), 320);
  }, err ? 5200 : 2600);
}

function autosize() {
  el.input.style.height = "auto";
  el.input.style.height = Math.min(el.input.scrollHeight, 200) + "px";
  updateSendState();
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

function wire() {
  // Composer
  el.input.addEventListener("input", autosize);
  el.input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!state.busy) ask(el.input.value);
    }
  });
  el.composer.addEventListener("submit", (e) => {
    e.preventDefault();
    if (state.busy) state.abort?.abort();
    else ask(el.input.value);
  });

  // Files
  el.fileInput.addEventListener("change", () => {
    ingestFiles(el.fileInput.files);
    el.fileInput.value = "";
  });
  el.dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); el.fileInput.click(); }
  });
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (![...(e.dataTransfer?.types || [])].includes("Files")) return;
    e.preventDefault();
    dragDepth++;
    el.dropzone.classList.add("over");
    if (window.innerWidth <= 900) { el.sidebar.classList.add("open"); el.scrim.classList.add("show"); }
  });
  window.addEventListener("dragleave", () => {
    if (--dragDepth <= 0) { dragDepth = 0; el.dropzone.classList.remove("over"); }
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    el.dropzone.classList.remove("over");
    if (e.dataTransfer?.files?.length) ingestFiles(e.dataTransfer.files);
  });

  // Buttons
  $("#sampleBtn").onclick = loadSample;
  $("#pasteBtn").onclick = () => { $("#pasteTitle").value = ""; $("#pasteBody").value = ""; el.pasteDialog.showModal(); };
  $("#newChatBtn").onclick = newChat;
  $("#settingsBtn").onclick = openSettings;
  el.modePill.onclick = openSettings;
  $("#modelChip").onclick = openSettings;
  $("#attachBtn").onclick = () => el.fileInput.click();
  $("#themeBtn").onclick = () => {
    state.settings.theme = state.settings.theme === "dark" ? "light" : "dark";
    saveSettings(state.settings);
    applyTheme();
  };
  $("#openSidebar").onclick = () => { el.sidebar.classList.add("open"); el.scrim.classList.add("show"); };
  $("#closeSidebar").onclick = closeSidebarMobile;
  $("#closeDrawer").onclick = closeDrawer;
  el.scrim.onclick = () => { closeDrawer(); closeSidebarMobile(); };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { closeDrawer(); closeSidebarMobile(); }
  });

  // Delegated clicks: citation chips and "add a key" links inside answers.
  el.thread.addEventListener("click", (e) => {
    const cite = e.target.closest("[data-cite]");
    if (cite) {
      const msgEl = cite.closest(".msg");
      const idx = [...el.thread.querySelectorAll(".msg")].indexOf(msgEl);
      const msg = state.messages[idx];
      if (msg) openSource(msg, +cite.dataset.cite - 1);
      return;
    }
    if (e.target.closest("[data-open-settings]")) openSettings();
  });

  // Dialog close buttons shouldn't act as the form's default (Enter) button.
  document.querySelectorAll("dialog button[value='cancel']").forEach((b) => {
    b.type = "button";
    b.onclick = () => b.closest("dialog").close("cancel");
  });
  el.settingsDialog.addEventListener("close", () => {
    if (el.settingsDialog.returnValue === "default") saveSettingsFromForm();
    el.settingsDialog.returnValue = "";
  });
  el.pasteDialog.addEventListener("close", async () => {
    if (el.pasteDialog.returnValue !== "default") return;
    el.pasteDialog.returnValue = "";
    const body = $("#pasteBody").value.trim();
    if (!body) return toast("Nothing to add — the text was empty", true);
    let title = $("#pasteTitle").value.trim() || body.split("\n")[0].slice(0, 50) || "Pasted text";
    if (!/\.[a-z]{2,4}$/i.test(title)) title += ".txt";
    try {
      const doc = await addDocument({ name: title, size: new Blob([body]).size, sections: [{ text: body }] });
      toast(`Added “${doc.name}” · ${doc.chunks.length} chunks`);
    } catch (err) {
      toast(err.message, true);
    }
  });
  $("#toggleKey").onclick = () => {
    const k = $("#apiKey");
    k.type = k.type === "password" ? "text" : "password";
    $("#toggleKey").textContent = k.type === "password" ? "Show" : "Hide";
  };
  $("#topK").oninput = (e) => ($("#topKOut").textContent = e.target.value);
  $("#chunkSize").oninput = (e) => ($("#chunkOut").textContent = e.target.value);
  $("#clearChat").onclick = () => { newChat(); el.settingsDialog.close("cancel"); toast("Conversation cleared"); };
  $("#clearAll").onclick = async () => {
    if (!confirm("Delete every document from this browser's library? This can't be undone.")) return;
    await store.clear();
    state.docs = [];
    rebuildIndex();
    el.settingsDialog.close("cancel");
    toast("All documents deleted");
  };
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

async function boot() {
  applyTheme();
  updateModePill();
  wire();
  try {
    state.docs = (await store.all()).sort((a, b) => a.addedAt - b.addedAt);
  } catch (err) {
    console.error(err);
    toast("Local storage is unavailable — documents won't persist", true);
  }
  rebuildIndex();
  await loadMarkdown();
  renderThread();
  if (state.messages.length) document.fonts?.ready.then(() => scrollToBottom(true));
  autosize();
  if (state.settings.semantic && state.docs.some((d) => d.chunks.some((c) => !c.emb))) enableSemantic();
  else if (state.settings.semantic) loadEmbedder().catch(() => {});
}

boot();
