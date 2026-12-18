// File → text extraction. Heavy parsers (PDF, DOCX) load lazily from a CDN.
// Each parser returns an array of "sections": { text, page? } so PDFs keep page numbers.

const PDFJS_VERSION = "4.10.38";
const PDFJS_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.mjs`;
const PDFJS_WORKER = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`;
const MAMMOTH_URL = "https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js";

let pdfjs = null;
async function loadPdfjs() {
  if (pdfjs) return pdfjs;
  pdfjs = await import(PDFJS_URL);
  pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
  return pdfjs;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`Could not load ${src}`));
    document.head.appendChild(s);
  });
}

export function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name);
  return m ? m[1].toLowerCase() : "txt";
}

export function kindOf(name) {
  const e = extOf(name);
  if (e === "markdown") return "md";
  if (e === "htm") return "html";
  return ["pdf", "docx", "md", "txt", "csv", "json", "html"].includes(e) ? e : "txt";
}

async function parsePdf(file, onProgress) {
  const lib = await loadPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await lib.getDocument({ data }).promise;
  const sections = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    // Rebuild lines using the y-position so paragraphs survive extraction.
    let lastY = null;
    let text = "";
    for (const item of content.items) {
      if (!("str" in item)) continue;
      const y = item.transform[5];
      if (lastY !== null && Math.abs(y - lastY) > 2) text += "\n";
      else if (text && !text.endsWith(" ") && item.str && !item.str.startsWith(" ")) text += " ";
      text += item.str;
      if (item.hasEOL) text += "\n";
      lastY = y;
    }
    const clean = text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    if (clean) sections.push({ text: clean, page: p });
    onProgress?.(p / pdf.numPages);
  }
  if (!sections.length) throw new Error("No selectable text found — this PDF may be scanned images.");
  return sections;
}

async function parseDocx(file) {
  if (!window.mammoth) await loadScript(MAMMOTH_URL);
  const arrayBuffer = await file.arrayBuffer();
  const { value } = await window.mammoth.extractRawText({ arrayBuffer });
  return [{ text: value }];
}

function parseHtml(raw) {
  const doc = new DOMParser().parseFromString(raw, "text/html");
  doc.querySelectorAll("script,style,noscript,nav,footer,svg").forEach((n) => n.remove());
  return [{ text: (doc.body?.innerText || doc.body?.textContent || "").trim() }];
}

function parseCsv(raw) {
  // Turn rows into "header: value" lines so each row is self-describing when chunked.
  const rows = raw.split(/\r?\n/).filter((l) => l.trim());
  if (rows.length < 2) return [{ text: raw }];
  const split = (line) => {
    const out = [];
    let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
      else if (c === "," && !q) { out.push(cur); cur = ""; }
      else cur += c;
    }
    out.push(cur);
    return out.map((s) => s.trim());
  };
  const head = split(rows[0]);
  const text = rows
    .slice(1)
    .map((r) => split(r).map((v, i) => `${head[i] || `col${i + 1}`}: ${v}`).join("; "))
    .join("\n\n");
  return [{ text }];
}

export async function parseFile(file, onProgress) {
  const kind = kindOf(file.name);
  if (kind === "pdf") return parsePdf(file, onProgress);
  if (kind === "docx") return parseDocx(file);
  const raw = await file.text();
  if (kind === "html") return parseHtml(raw);
  if (kind === "csv") return parseCsv(raw);
  if (kind === "json") {
    try { return [{ text: JSON.stringify(JSON.parse(raw), null, 2) }]; } catch { return [{ text: raw }]; }
  }
  return [{ text: raw }];
}
