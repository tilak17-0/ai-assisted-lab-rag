# Lumen — ask your documents

An aesthetic, fully client-side **RAG (retrieval-augmented generation)** website. Drop in PDFs, Word docs, Markdown, text, CSV or HTML, ask questions in plain language, and get answers written by Claude with clickable citations back to the exact passages.

No server and no build step: it's plain HTML, CSS and JavaScript, so it deploys to **GitHub Pages** as-is.

## Features

- **Ingestion**: PDF (with page numbers), DOCX, TXT, MD, CSV, JSON, HTML, or pasted text. Drag and drop anywhere.
- **Smart chunking**: paragraph- and sentence-aware chunks with 15% overlap. Chunk size is adjustable.
- **Hybrid retrieval**: BM25 keyword search, plus optional **semantic search** with a small embedding model that runs in your browser (transformers.js, `all-MiniLM-L6-v2`). The two are merged with reciprocal rank fusion.
- **Grounded answers**: Claude (Opus 5.5, Sonnet 5.5 or Haiku 5.5) streams answers with inline `[1]` citations. Click a citation or a source card to read the passage in context, with matches highlighted.
- **Local answer mode**: works without an API key by generating cited answers from the best-matching passages in your documents.
- **Private by design**: documents are stored in your browser (IndexedDB) and never uploaded anywhere. Only the passages retrieved for a question are sent to Anthropic's API, and only when you've added a key.
- **Polish**: a clean, product-grade interface (Geist type, neutral surfaces, a single indigo accent), dark and light themes, a responsive mobile layout, and follow-up questions with conversation memory.

## Run it locally (VS Code)

ES modules don't load from `file://`, so serve the folder:

1. Open this folder in VS Code.
2. Install the **Live Server** extension (VS Code will suggest it from `.vscode/extensions.json`).
3. Right-click `index.html` → **Open with Live Server**.

Or from a terminal in this folder:

```powershell
python -m http.server 5500
```

Then open http://localhost:5500.

## Deploy to GitHub Pages from VS Code

1. **Create the repo and push**
   - In VS Code, open the **Source Control** panel (Ctrl+Shift+G).
   - Click **Publish to GitHub** (or **Initialize Repository**, commit, then **Publish Branch**).
   - Choose a **public** repository. Free GitHub accounts only get Pages on public repos.
   - Make sure the branch is called `main`.
2. **Turn on Pages**
   - On github.com, open your repo → **Settings** → **Pages**.
   - Under **Build and deployment → Source**, choose **GitHub Actions**.
3. **Wait for the deploy**
   - The included workflow (`.github/workflows/deploy.yml`) runs on every push to `main`.
   - Watch it under the repo's **Actions** tab. When it finishes, your site is live at
     `https://<your-username>.github.io/<repo-name>/`.

Every later change is the same: commit in VS Code, click **Sync Changes**, and the site redeploys on its own.

> Prefer no workflow? In **Settings → Pages**, choose **Deploy from a branch**, pick `main` and `/ (root)`, and you can delete the `.github` folder.

## Using Claude for answers

1. Get an API key from the Claude Console (platform.claude.com) → **API Keys**. API usage is billed to your Console account.
2. On the site, open **Settings** (gear icon, bottom left), paste the key, and choose a model and effort level.

The key is saved only in your browser's `localStorage` and sent only to `api.anthropic.com`. Because the site runs entirely in the browser, **everyone who uses your deployed site enters their own key**. Your key is never part of the deployed code, so don't commit it to the repo.

## How it works

```
Files ─► parse (pdf.js / mammoth) ─► chunk ─► BM25 index (+ embeddings) ─► IndexedDB
                                                    │
Question ─► hybrid search (BM25 ⊕ cosine, RRF) ─► top-k passages ─► Claude ─► cited answer
```

| File | What it does |
| --- | --- |
| `index.html` | Layout: library sidebar, chat thread, source drawer, settings |
| `css/style.css` | Design tokens, light/dark themes, components, responsive layout |
| `js/app.js` | UI controller: ingestion, chat flow, citations, drawer, settings |
| `js/rag.js` | Chunking, tokenizer, BM25, embeddings, hybrid fusion, extractive answers |
| `js/parsers.js` | PDF / DOCX / CSV / HTML text extraction |
| `js/llm.js` | Claude streaming via the official Anthropic JS SDK |
| `js/store.js` | IndexedDB + localStorage persistence |
| `js/sample.js` | A built-in sample document for trying it in one click |

Third-party libraries load from CDNs when needed: the Anthropic SDK, marked + DOMPurify for Markdown, pdf.js, mammoth, and transformers.js.

## Customising

- **Name and colours**: change "Lumen" in `index.html`, and the `--accent*` variables (one set per theme) at the top of `css/style.css`.
- **Default model and settings**: edit `defaults` in `js/store.js`.
- **Answer style**: edit `SYSTEM_PROMPT` in `js/llm.js`.

## Notes

- Scanned PDFs (images only) have no selectable text. Run OCR on them first.
- Semantic search downloads a ~23 MB model the first time you turn it on. The browser caches it after that.
- Clearing site data in the browser removes the library.
