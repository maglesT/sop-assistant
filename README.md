# SOP Assistant

A suite of three SOP (Standard Operating Procedure)-grounded chatbot apps, built for Fresenius Kabi Oncology Ltd. and deployed as free Netlify sites. All three answer questions strictly from the company's SOP documents (scanned/image-only PDFs, no extractable text layer) by sending the PDFs directly to a vision-capable Claude model through OpenRouter — there is no OCR step and no vector database.

| App | What it does | Corpus size | Status |
|---|---|---|---|
| `sop-chatbot-app` | User manually **picks** an SOP from a list, then asks questions about it | 161 SOPs | Deployed, in use |
| `sop-router-app` | An LLM **router** automatically figures out which SOP(s) are relevant to a question | 10 SOPs (test set) | Deployed, in use |
| `sop-quiz-app` | A conversational **trainer** that quizzes a user on an SOP's critical topics, turn by turn | subset of SOPs | Built, Stage 1 (text-only), not yet deployed |

All three share the same underlying mechanics (serverless functions, PDF-as-vision grounding, Netlify Blobs storage). The differences are in how they decide *which document(s)* to load before answering.

---

## 1. Why this architecture

The source SOPs are scanned documents — pages are images, not text, so naive text extraction returns nothing. Two options existed:

1. **OCR pipeline** — extract text, then do normal retrieval/search over it. Rejected: adds a lossy conversion step and infrastructure.
2. **Vision-grounded LLM** — send the PDF itself to a model that can read pages as images and reason over them directly. Chosen: Claude models can take a PDF as a `file` content block, and OpenRouter's `file-parser` plugin (`engine: "native"`) hands the whole document to the model's native vision+document understanding, no OCR needed.

Every app in this repo uses the vision-grounded approach. The question that differs between apps is: **when there are many SOPs, how do you decide which one(s) to show the model for a given question**, without loading all of them into every request (too slow, too expensive, and blows past context limits as the corpus grows)? That's the "picker vs. router vs. RAG" design question explored below.

---

## 2. Shared building blocks

### 2.1 Netlify Functions (the backend)

Each app's backend is one or more **Netlify Functions** — small, stateless, serverless Node.js handlers under `netlify/functions/`. Netlify builds them with `esbuild` (`node_bundler = "esbuild"` in `netlify.toml`) and deploys each as its own on-demand Lambda-style endpoint at `/.netlify/functions/<name>`. There is no server to manage, no process staying "up" — Netlify spins up an instance per request and tears it down after.

Because functions are stateless and share no memory between invocations:
- The **quiz app** keeps the conversation going by having the *browser* hold the full message history and resend it with every request (see §5).
- The **router/picker apps** are single-turn: each question is a fresh, independent request.

### 2.2 Netlify Blobs (PDF storage)

The SOP PDFs themselves are too large/numerous to bundle directly into a function's deployment package (Netlify's function size limit would be blown past by 161 PDFs). Instead, they live in **Netlify Blobs** — Netlify's built-in object storage — in a store named `"sops"`. A one-time upload script (`scripts/upload-sops.js` in each app) pushes every PDF in a local folder into that store.

At request time, a function fetches only the PDF(s) it actually needs out of Blobs:

```js
const { getStore } = require('@netlify/blobs');
const store = getStore({ name: 'sops', siteID: NETLIFY_SITE_ID, token: NETLIFY_AUTH_TOKEN });
const bytes = await store.get(filename, { type: 'arrayBuffer' });
```

**Important gotcha**: calling `getStore('sops')` with no config *looks* like it should auto-detect the site context when running inside a deployed Netlify function, but in practice this throws `MissingBlobsEnvironmentError`. The fix used everywhere in this repo is to pass the config explicitly — `{ name, siteID, token }` — reading `NETLIFY_SITE_ID` and `NETLIFY_AUTH_TOKEN` from environment variables that must be set both locally (`.env`, for running upload scripts) and on the deployed site (via `netlify env:set` or the Netlify UI, for the functions themselves).

### 2.3 Calling the model (OpenRouter)

All three apps call Anthropic Claude models through **OpenRouter** (`https://openrouter.ai/api/v1/chat/completions`), OpenRouter's role being a thin proxy that forwards to the underlying provider using one unified API shape and one API key (`OPENROUTER_API_KEY`). A request that grounds on a PDF looks like:

```js
{
  model: 'anthropic/claude-sonnet-4.5',
  messages: [
    { role: 'system', content: '<grounding rules>' },
    { role: 'user', content: [
      { type: 'file', file: { filename, file_data: `data:application/pdf;base64,${base64}` } },
      { type: 'text', text: question },
    ]},
  ],
  plugins: [{ id: 'file-parser', pdf: { engine: 'native' } }],
}
```

`plugins: [{ id: 'file-parser', pdf: { engine: 'native' } }]` is what tells OpenRouter to hand the PDF to the model's native document-vision capability rather than trying to extract text from it server-side.

### 2.4 Prompt caching

Every grounding call places a `cache_control: { type: 'ephemeral' }` breakpoint on a text block that comes *after* the large, fixed content (the PDF) and *before* the small, variable content (the actual question). This tells the provider to cache everything up to that point. The practical effect: asking a second question about the same already-loaded document inside the cache's short TTL re-uses the cached PDF tokens instead of reprocessing the whole document, which is both cheaper and faster. The response's `usage.prompt_tokens_details.cached_tokens` field reports how many tokens were served from cache.

### 2.5 Grounding rules (the system prompt)

All three apps use a close variant of the same rule set in their system prompt, to keep answers strictly inside the SOP(s):
- Answer only from what's explicitly stated in the given document(s), including tables.
- If the answer isn't there, say so directly — never guess or fall back to outside knowledge.
- Cite the specific section number for every answer (and, where more than one SOP is in play, cite which SOP each citation is from).
- Quote exact values from tables rather than approximating.
- Ignore signatures, initials, stamps, and "SPECIMEN" watermarks — these are administrative artifacts, not procedural content.
- Don't add general advice or best practices beyond what the SOP itself says.

### 2.6 `netlify.toml` and `package.json`

- **`netlify.toml`** tells Netlify where the functions live (`functions = "netlify/functions"`), which bundler to use (`esbuild`), which static folder to publish (`publish = "public"`), and — for the router app only — which extra non-code file to bundle alongside the function (`included_files`, used for `router-index.md`) plus a friendly URL redirect (`/api/ask` → `/.netlify/functions/ask`).
- **`package.json`** just lists each app's few npm dependencies (`@netlify/blobs`, and `mammoth` for the quiz app's Word-doc import script) and some convenience `scripts` entries for running the local one-off scripts.

Deployment itself, once these are in place, is just `npx netlify-cli deploy --prod` (no global npm install needed — `npx` runs the CLI without installing it system-wide).

---

## 3. `sop-chatbot-app` — the picker

**Flow:** user opens the site → sees a searchable list of all 161 SOPs (filtered live by SOP number or filename as they type) → picks one → lands on a chat screen scoped to that single document → asks questions, each one answered strictly from that SOP.

- `scripts/upload-sops.js` — uploads every PDF in `scripts/sop-corpus/` to Blobs, and writes `public/sops-manifest.json` (an array of `{ filename, sopNumber, revision }`, parsed out of each filename via a regex) that the front end fetches to render the picker list.
- `netlify/functions/ask.js` — takes `{ sopFilename, question }`, fetches *that one PDF* from Blobs, builds the grounding message described in §2.3, calls `anthropic/claude-sonnet-4.5`, and returns `{ answer, usage, lowConfidence }`. `lowConfidence` is a simple heuristic: if the resulting prompt came out under ~500 tokens, the PDF probably didn't parse as expected (SOPs here range from ~3 to ~126 pages, so a suspiciously short prompt is a signal worth surfacing), and the UI shows a warning note under the answer.
- `public/index.html` — the two-screen UI: search-as-you-type picker, then a chat screen with a "← Change SOP" button to go back.

**Cost shape:** flat per question — always exactly one document's worth of tokens, no routing step. The tradeoff is that a *human* has to already know which of 161 documents is relevant, which doesn't scale well as the corpus grows or when the right document isn't obvious from the question alone.

---

## 4. `sop-router-app` — the confidence-tiered router

**Flow:** user asks a question directly — no picking required. Behind the scenes, two LLM calls happen per question:

1. **Routing call** (`anthropic/claude-sonnet-5`) reads only a compact **index** of all 10 SOPs (title, scope, and a bulleted topic list per SOP — never the full PDFs) plus the question, and returns structured JSON:
   ```json
   { "confidence": "high" | "medium" | "low", "ranked_sops": ["SOP.CSP.010", "..."] }
   ```
2. **Answering call** (`anthropic/claude-sonnet-4.5`) then loads the *actual* PDF(s) for the top `k` entries of `ranked_sops` — where `k` is picked from confidence via a simple map:

   ```js
   const K_BY_CONFIDENCE = { high: 1, medium: 2, low: 3 };
   ```

   — and answers the question grounded in those `k` full documents, citing both the SOP number and section for every claim.

This is a deliberate, cheap substitute for a "real" retrieval system: instead of embeddings and a vector index, the router call is itself an LLM reasoning over a *small, structured summary* of the corpus. It costs one extra LLM call per question, but that call is tiny compared to loading full PDFs, and the confidence tiering means a clearly-scoped question only pays for one document being loaded while a genuinely ambiguous or cross-cutting question gets three — rather than *always* paying for three, or always guessing one and sometimes being wrong.

- `netlify/functions/router-index.md` — the compact per-SOP index the routing call reads; bundled into the function via `included_files` in `netlify.toml` (not a dependency, so it must be listed explicitly to end up in the deployed bundle) and read once at module load (`fs.readFileSync`) rather than per-request.
- `scripts/build-router-index.js` — generates `router-index.md` by sending each PDF in `scripts/router-corpus/` to `anthropic/claude-sonnet-5` with a prompt requiring an exact `TITLE: / SCOPE: / TOPICS:` format, then concatenating the results. Includes retry logic both for plain 429 rate-limiting and for "thin" responses (under 150 characters, usually a truncated/malformed generation) — thin cases are retried and, if still thin after all attempts, flagged in the console output for manual review rather than silently written into the index.
- `scripts/upload-sops.js` — same upload pattern as the picker app (no manifest needed here, since there's no picker UI).
- `netlify/functions/ask.js` — the full two-stage handler: calls `route()`, maps confidence → `k`, lists the Blobs store to resolve bare SOP numbers (e.g. `"SOP.CSP.010"`) to full filenames (e.g. `"SOP.CSP.010 REV.04.pdf"`) by prefix match, loads those PDFs, and makes the grounded answering call. Returns `{ answer, routing, sources, usage }` — `routing` and `sources` let the UI show *which* SOP(s) were actually used and at what confidence.
- `public/index.html` — single chat screen (no picker), with a debug line under each answer: `Router: confidence <level> → used N doc(s): <filenames>` — useful both for building trust in the routing decision and for debugging.

This was empirically validated against real test questions, including a deliberately ambiguous cross-cutting question (about an "Annexure" that could plausibly belong to more than one SOP) that correctly triggered `low` confidence and `k=3`, and a genuinely out-of-corpus question that correctly returned zero matches rather than a hallucinated answer.

### Picker vs. router vs. RAG — complexity comparison

Let `N` = number of SOPs in the corpus, `P` = average tokens to fully load one SOP (the PDF), `S` = average tokens in one SOP's compact index entry, `k` = number of documents loaded into the answering call, `c` = average chunk size in a RAG system.

| Approach | Per-question cost | Upfront/indexing cost | Notes |
|---|---|---|---|
| **Picker** (this repo, `sop-chatbot-app`) | `O(P)` — flat, exactly one document | none | Human picks the document; cheapest per-query, but doesn't scale past what a human can navigate |
| **Router** (this repo, `sop-router-app`) | `O(N·S) + O(k·P)` — a routing pass over compact summaries, then `k` full documents | `O(N·S)` once, to build the index | `N·S` is small since `S << P` (summaries, not full docs); `k ∈ {1,2,3}` via confidence tiering |
| **RAG** (not built here, analyzed for comparison) | `O(k·c)` — flat, `k` retrieved chunks | `O(N·P)` once, to embed and index every document | Cheapest per-query at scale, but only pays off once query volume amortizes the upfront indexing cost; also loses whole-document context that the vision-grounded approaches keep (an SOP's tables/cross-references are easiest to answer against when the model sees the full document, not a chunk of it) |

Approximating the router's total cost in terms of `P`: since `S` is a small fraction of `P` (a one-paragraph summary vs. a multi-page scanned document), `N·S` stays small even as `N` grows into the hundreds, so the router's cost is well-approximated as `O(k·P)` for reasonably sized corpora — i.e., it behaves like the picker's flat per-document cost, just with the right `k` documents chosen automatically instead of by a human, at the price of one cheap extra routing call.

A **hybrid** worth noting: a RAG index could sit *underneath* a router, replacing the routing call's "read a compact index" step with "retrieve nearest chunks by embedding similarity" to pick candidate SOPs — trading the router's small per-query LLM reasoning cost for the RAG index's upfront build cost, useful once `N` is large enough that even compact per-SOP summaries don't comfortably fit in one routing call's context.

---

## 5. `sop-quiz-app` — the conversational trainer (Stage 1, text-only)

**Not yet deployed** — built and tested as code, but no live Netlify site was created for it in this project yet. This is Stage 1 of a planned multi-stage build; later stages (not in this repo) were planned to add voice input/output and a lip-synced avatar.

**Flow:** user picks an SOP → the app greets them and asks about the first "critical topic" → user answers in free text → the app evaluates the answer (`correct` / `partial` / `incorrect`, citing the SOP section), gives feedback, and asks about the next uncovered topic → repeats until every critical topic has been covered, then wraps up.

**Critical topics are human-supplied, not auto-extracted.** An earlier version (`scripts/build-critical-topics.js`, kept in this repo for reference but superseded) had Claude read each SOP PDF directly and invent its own list of 6–12 "critical topics." The project deliberately moved away from this: the critical topics instead come from the user as one Word (`.docx`) or PDF file per SOP (dropped into `scripts/critical-topics-source/`), and `scripts/import-critical-topics.js` only *normalizes* that human-supplied content into the app's schema — it's explicitly instructed not to invent, add, or remove topics, just restructure what's given. This keeps the decision of "what must a trainee know" a human judgment call, with the LLM only handling format normalization.

- `scripts/import-critical-topics.js` — for each file in `critical-topics-source/`, matches it to a SOP by SOP-number prefix (e.g. a file named `SOP.CSP.010 critical topics.docx` matches the SOP whose filename starts with `SOP.CSP.010`), extracts its text (`mammoth.extractRawText()` for `.docx`; the same PDF-as-vision approach as everywhere else in this repo, asking the model to transcribe, for `.pdf`), and normalizes it via a Claude call into:
  ```json
  { "topics": [{ "topic": "...", "question_seed": "...", "correct_answer_summary": "...", "section": "..." }] }
  ```
  merging the results across all source files into one `netlify/functions/critical-topics.json`, keyed by SOP filename. Reports any source file it couldn't match to a SOP, and any SOP that has no critical-topics file yet, so gaps are visible rather than silent.
- `netlify/functions/turn.js` — the stateful-feeling quiz engine. Since functions have no memory between calls, **the browser holds the conversation history** and sends the whole thing back on every turn:
  ```js
  // client -> server each turn:
  { sopFilename, history, message }
  // server -> client:
  { message, evaluation, topicsCovered, totalTopics, done, history }  // history now includes this turn
  ```
  The handler is a pure function of its inputs: load the SOP PDF, build a system prompt listing every critical topic with its section and expected answer, send the PDF + topic list + conversation-history-as-JSON + the trainee's latest message to `anthropic/claude-sonnet-5`, and parse back a structured JSON turn result (first turn: greet + ask about topic 1; later turns: evaluate the previous answer, then ask about the next uncovered topic, or wrap up if `done`).
- `public/index.html` — picker screen (same pattern as the other two apps) + a quiz chat screen with a progress bar (`topicsCovered / totalTopics`) and color-coded evaluation badges (green/amber/red for correct/partial/incorrect). Selecting an SOP immediately triggers the first turn (an empty `sendTurn(null)` call) so the trainer greets the user without requiring an initial message.

---

## 6. Repository layout

```
sop-assistant/
├── sop-chatbot-app/        # picker app (161 SOPs)
│   ├── netlify.toml
│   ├── package.json
│   ├── netlify/functions/ask.js
│   ├── public/index.html
│   └── scripts/upload-sops.js
├── sop-router-app/         # confidence-tiered router app (10 SOPs)
│   ├── netlify.toml
│   ├── package.json
│   ├── netlify/functions/ask.js
│   ├── netlify/functions/router-index.md
│   ├── public/index.html
│   └── scripts/{upload-sops.js, build-router-index.js}
└── sop-quiz-app/            # conversational trainer, Stage 1 text-only (not yet deployed)
    ├── netlify.toml
    ├── package.json
    ├── netlify/functions/{turn.js, critical-topics.json}
    ├── public/index.html
    └── scripts/{upload-sops.js, build-critical-topics.js (superseded), import-critical-topics.js}
```

Each app's `scripts/*-corpus/` and `scripts/critical-topics-source/` folders (the actual SOP PDFs and source documents) are **not** committed to this repository — see `.gitignore` in each app — since these are the company's internal controlled documents. To redeploy from scratch, those folders need to be populated locally before running the corresponding `upload-sops.js` / `build-router-index.js` / `import-critical-topics.js` script.

## 7. Environment variables (required, never committed)

Every app needs these three set on its Netlify site (Site settings → Environment variables) and in a local `.env` file (never committed — see `.gitignore`) when running the one-off scripts:

| Variable | Used for |
|---|---|
| `OPENROUTER_API_KEY` | Authenticating calls to OpenRouter / Claude models |
| `NETLIFY_SITE_ID` | Explicit Blobs store configuration (works around `getStore()`'s zero-config auto-detection failing inside deployed functions) |
| `NETLIFY_AUTH_TOKEN` | Same as above — paired with the site ID to authorize Blobs access |

No API key or token is ever stored in this repository's code — only these variable *names* appear in source, and actual values are configured separately per deployment.
