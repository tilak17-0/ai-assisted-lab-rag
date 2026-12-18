// The retrieval engine: chunking, BM25 keyword search, optional semantic
// embeddings (transformers.js, runs locally in the browser) and hybrid fusion.

const TRANSFORMERS_URL = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js";
const EMBED_MODEL = "Xenova/all-MiniLM-L6-v2";

/* ------------------------------------------------------------------ */
/* Text utilities                                                      */
/* ------------------------------------------------------------------ */

const STOP = new Set(
  ("a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its " +
    "just me my no not of on or our she so than that the their them then there these they this those to too us was we were " +
    "what when where which who whom why will with would you your yours about also any all more most other some such only own " +
    "same very s t don should now being over under again further once here both each few nor up down out off am").split(" ")
);

function stem(w) {
  // Light suffix stripping — good enough to match "indexes"/"indexing"/"indexed".
  if (w.length <= 3) return w;
  if (w.endsWith("ies") && w.length > 4) return w.slice(0, -3) + "y";
  if (w.endsWith("ing") && w.length > 5) return w.slice(0, -3);
  if (w.endsWith("edly") && w.length > 6) return w.slice(0, -4);
  if (w.endsWith("ed") && w.length > 4) return w.slice(0, -2);
  if (w.endsWith("ly") && w.length > 4) return w.slice(0, -2);
  if (w.endsWith("es") && w.length > 4 && /(sh|ch|x|ss|z)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith("s") && !w.endsWith("ss") && w.length > 3) return w.slice(0, -1);
  return w;
}

export function tokenize(text) {
  const out = [];
  const words = text.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").match(/[\p{L}\p{N}]+/gu) || [];
  for (const w of words) {
    if (STOP.has(w) || (w.length < 2 && !/\d/.test(w))) continue;
    out.push(stem(w));
  }
  return out;
}

export function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** Escape text and wrap words whose stem matches the query in <mark>. */
export function highlight(text, query) {
  const terms = new Set(tokenize(query));
  if (!terms.size) return escapeHtml(text);
  return text
    .split(/([\p{L}\p{N}]+)/u)
    .map((part, i) => {
      if (i % 2 === 0) return escapeHtml(part);
      const t = stem(part.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, ""));
      return terms.has(t) ? `<mark>${escapeHtml(part)}</mark>` : escapeHtml(part);
    })
    .join("");
}

function splitSentences(text) {
  return text.match(/[^.!?\n]+(?:[.!?]+["')\]]?|\n|$)/g)?.map((s) => s.trim()).filter(Boolean) || [text];
}

/* ------------------------------------------------------------------ */
/* Chunking                                                            */
/* ------------------------------------------------------------------ */

/**
 * Split sections into overlapping chunks of roughly `size` characters,
 * breaking on paragraph and sentence boundaries.
 */
export function chunkSections(sections, size = 900) {
  const overlap = Math.round(size * 0.15);
  const chunks = [];

  for (const section of sections) {
    const text = section.text.replace(/\r/g, "").replace(/[ \t]+/g, " ").trim();
    if (!text) continue;

    // Units: paragraphs, with oversized paragraphs broken into sentences (and very long sentences hard-split).
    const units = [];
    for (const para of text.split(/\n\s*\n/)) {
      const p = para.trim();
      if (!p) continue;
      if (p.length <= size) { units.push(p); continue; }
      for (const s of splitSentences(p)) {
        if (s.length <= size) units.push(s);
        else for (let i = 0; i < s.length; i += size - overlap) units.push(s.slice(i, i + size));
      }
    }

    let cur = [];
    let len = 0;
    const flush = () => {
      if (!cur.length) return;
      chunks.push({ text: cur.join("\n\n").trim(), page: section.page ?? null });
      // Carry the tail forward as overlap so ideas spanning a boundary stay retrievable.
      const tail = [];
      let tl = 0;
      for (let i = cur.length - 1; i >= 0 && tl + cur[i].length <= overlap; i--) {
        tail.unshift(cur[i]);
        tl += cur[i].length;
      }
      cur = tail;
      len = tl;
    };
    for (const u of units) {
      if (len + u.length > size && len > 0) flush();
      cur.push(u);
      len += u.length + 2;
    }
    // Only emit the remainder if it adds something beyond the overlap.
    if (cur.length && (chunks.length === 0 || chunks.at(-1).text.indexOf(cur.join("\n\n").trim()) === -1)) {
      chunks.push({ text: cur.join("\n\n").trim(), page: section.page ?? null });
    }
  }
  return chunks.filter((c) => c.text.length > 20 || chunks.length === 1);
}

/* ------------------------------------------------------------------ */
/* BM25 keyword index                                                  */
/* ------------------------------------------------------------------ */

export class BM25 {
  constructor(k1 = 1.4, b = 0.75) {
    this.k1 = k1;
    this.b = b;
    this.reset([]);
  }
  reset(entries) {
    // entries: [{ key, text, title }]
    this.keys = [];
    this.lens = [];
    this.postings = new Map();
    let total = 0;
    entries.forEach((e, i) => {
      const toks = tokenize(`${e.title || ""} ${e.text}`);
      this.keys.push(e.key);
      this.lens.push(toks.length);
      total += toks.length;
      const tf = new Map();
      for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
      for (const [t, f] of tf) {
        if (!this.postings.has(t)) this.postings.set(t, []);
        this.postings.get(t).push([i, f]);
      }
    });
    this.N = entries.length;
    this.avg = this.N ? total / this.N : 0;
  }
  search(query, limit = 50) {
    const scores = new Float64Array(this.N);
    const qt = [...new Set(tokenize(query))];
    for (const t of qt) {
      const post = this.postings.get(t);
      if (!post) continue;
      const idf = Math.log(1 + (this.N - post.length + 0.5) / (post.length + 0.5));
      for (const [i, f] of post) {
        const norm = f + this.k1 * (1 - this.b + (this.b * this.lens[i]) / (this.avg || 1));
        scores[i] += idf * ((f * (this.k1 + 1)) / norm);
      }
    }
    const out = [];
    for (let i = 0; i < this.N; i++) if (scores[i] > 0) out.push({ key: this.keys[i], score: scores[i] });
    return out.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}

/* ------------------------------------------------------------------ */
/* Semantic embeddings (optional, lazy)                                */
/* ------------------------------------------------------------------ */

let extractorPromise = null;

export function loadEmbedder(onProgress) {
  if (extractorPromise) return extractorPromise;
  extractorPromise = (async () => {
    const { pipeline, env } = await import(TRANSFORMERS_URL);
    env.allowLocalModels = false;
    const files = new Map();
    return pipeline("feature-extraction", EMBED_MODEL, {
      dtype: "q8",
      progress_callback: (p) => {
        if (p.status === "progress" && p.total) {
          files.set(p.file, [p.loaded, p.total]);
          let l = 0, t = 0;
          for (const [a, b] of files.values()) { l += a; t += b; }
          onProgress?.(l / t, "Downloading embedding model");
        }
      },
    });
  })();
  extractorPromise.catch(() => (extractorPromise = null));
  return extractorPromise;
}

export async function embed(texts, onProgress) {
  const extractor = await loadEmbedder();
  const out = [];
  const B = 16;
  for (let i = 0; i < texts.length; i += B) {
    const batch = texts.slice(i, i + B);
    const tensor = await extractor(batch, { pooling: "mean", normalize: true });
    const dim = tensor.dims.at(-1);
    for (let j = 0; j < batch.length; j++) out.push(Float32Array.from(tensor.data.subarray(j * dim, (j + 1) * dim)));
    onProgress?.(Math.min(1, (i + B) / texts.length), "Embedding passages");
  }
  return out;
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/* ------------------------------------------------------------------ */
/* Hybrid retrieval                                                    */
/* ------------------------------------------------------------------ */

/**
 * @param chunks   flat list [{ key, docId, docName, idx, text, page, emb? }]
 * @param bm25     BM25 index built over the same chunks
 * @param query    the search text
 * @param opts     { topK, queryEmbedding? }
 */
export function retrieve(chunks, bm25, query, { topK = 6, queryEmbedding = null } = {}) {
  const byKey = new Map(chunks.map((c) => [c.key, c]));
  const RRF_K = 60;
  const fused = new Map();

  // RRF decides the order; a separate 0–1 "match strength" is kept for display,
  // because fused RRF scores sit too close together to be meaningful to people.
  const kwStrength = new Map();
  const semStrength = new Map();

  const kw = bm25.search(query, 60);
  const kwMax = kw[0]?.score || 1;
  kw.forEach((r, rank) => {
    fused.set(r.key, (fused.get(r.key) || 0) + 1 / (RRF_K + rank + 1));
    kwStrength.set(r.key, r.score / kwMax);
  });

  if (queryEmbedding) {
    const sem = chunks
      .filter((c) => c.emb)
      .map((c) => ({ key: c.key, score: dot(queryEmbedding, c.emb) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 60);
    sem.forEach((r, rank) => {
      // Ignore weak semantic matches so unrelated chunks don't sneak in.
      if (r.score < 0.15) return;
      fused.set(r.key, (fused.get(r.key) || 0) + 1 / (RRF_K + rank + 1));
      // Map cosine 0.15–0.75 onto 0–1.
      semStrength.set(r.key, Math.min(1, Math.max(0, (r.score - 0.15) / 0.6)));
    });
  }

  const strength = (key) => {
    const k = kwStrength.get(key) ?? 0;
    if (!queryEmbedding) return k;
    const s = semStrength.get(key) ?? 0;
    return Math.max(k, s) * 0.7 + Math.min(k, s) * 0.3;
  };

  const ranked = [...fused.entries()].sort((a, b) => b[1] - a[1]);
  const results = [];
  const seen = new Set();
  for (const [key, score] of ranked) {
    const c = byKey.get(key);
    if (!c) continue;
    // Skip near-duplicates (overlapping neighbours with nearly the same opening).
    const sig = c.docId + "|" + c.text.slice(0, 80);
    if (seen.has(sig)) continue;
    seen.add(sig);
    results.push({ ...c, score: strength(key) });
    if (results.length >= topK) break;
  }
  return results;
}

/**
 * Retrieval-only answer: pick the sentences that best match the question
 * from the top passages and cite them.
 */
export function extractiveAnswer(query, results) {
  const qt = new Set(tokenize(query));
  const cands = [];
  results.slice(0, 5).forEach((r, ri) => {
    // Drop Markdown headings and list markers so only real prose is quoted.
    const prose = r.text
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .map((l) => l.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "").replace(/[*_`]{1,3}/g, ""))
      .join("\n");
    splitSentences(prose).forEach((s, si) => {
      if (s.length < 25) return;
      const toks = tokenize(s);
      if (!toks.length) return;
      let hit = 0;
      const seen = new Set();
      for (const t of toks) if (qt.has(t) && !seen.has(t)) { hit++; seen.add(t); }
      if (!hit) return;
      const score = hit / Math.sqrt(qt.size || 1) + r.score * 0.6 - si * 0.01;
      cands.push({ s, score, n: ri + 1 });
    });
  });
  cands.sort((a, b) => b.score - a.score);
  const picked = [];
  for (const c of cands) {
    if (picked.some((p) => p.s === c.s)) continue;
    picked.push(c);
    if (picked.length >= 4) break;
  }
  if (!picked.length) return null;
  return "The documents indicate:\n\n" + picked.map((p) => `- ${p.s.replace(/\s+/g, " ")} [${p.n}]`).join("\n");
}
