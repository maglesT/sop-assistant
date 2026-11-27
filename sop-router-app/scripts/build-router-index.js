// Reads every PDF in scripts/router-corpus/, asks Claude (via OpenRouter) to produce a
// structured TITLE/SCOPE/TOPICS summary for each, and writes the combined result to
// netlify/functions/router-index.md - the file the router reads to decide which SOP
// a question belongs to.
//
// Run locally with the API key available, e.g.:
//   node --env-file=.env scripts/build-router-index.js
const fs = require('fs');
const path = require('path');

const API_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MODEL = 'anthropic/claude-sonnet-5';
const CORPUS_DIR = path.join(__dirname, 'router-corpus');
const OUTPUT_FILE = path.join(__dirname, '..', 'netlify', 'functions', 'router-index.md');

const MAX_ATTEMPTS = 3;
const MIN_LENGTH = 150; // thin/truncated response guard

const SUMMARY_SYSTEM_PROMPT = `You are given one Standard Operating Procedure (SOP) document. Produce a structured summary used to help a routing system decide whether this SOP is relevant to a user's question.

Respond in EXACTLY this format, nothing else:

TITLE: <the SOP's title, as written in the document>
SCOPE: <1-3 sentences describing what this SOP covers and who it applies to>
TOPICS:
- <topic 1>
- <topic 2>
- <topic N>

List every distinct topic/section/procedure covered in the document as a separate bullet - be thorough, not brief. Do not add any text before TITLE: or after the last bullet.`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callOpenRouter(apiKey, body) {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || `HTTP ${res.status}`);
  return data;
}

async function summarize(apiKey, filename, buffer) {
  const dataUrl = `data:application/pdf;base64,${buffer.toString('base64')}`;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const data = await callOpenRouter(apiKey, {
        model: MODEL,
        max_tokens: 2000,
        messages: [
          { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
          {
            role: 'user',
            content: [{ type: 'file', file: { filename, file_data: dataUrl } }],
          },
        ],
        plugins: [{ id: 'file-parser', pdf: { engine: 'native' } }],
      });

      const content = data.choices?.[0]?.message?.content ?? '';
      if (content.trim().length < MIN_LENGTH) {
        console.warn(`  thin response for ${filename} (attempt ${attempt}, ${content.trim().length} chars) - retrying`);
        await sleep(1000 * attempt);
        continue;
      }
      return { content, thin: false };
    } catch (err) {
      const is429 = /429|rate.?limit/i.test(String(err));
      console.warn(`  attempt ${attempt} failed for ${filename}: ${err.message || err}`);
      if (!is429 && attempt === MAX_ATTEMPTS) throw err;
      await sleep(1000 * attempt);
    }
  }
  // Exhausted retries without a usable response - return whatever came back last, flagged.
  return { content: '(summary generation failed - needs manual review)', thin: true };
}

function parseSopMeta(filename) {
  const match = filename.match(/^(SOP\.[A-Z]+\.\d+)\s+REV\.(\d+)/i);
  return match ? { sopNumber: match[1], revision: match[2] } : { sopNumber: filename, revision: '??' };
}

async function main() {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    console.error('Missing OPENROUTER_API_KEY in environment.');
    process.exit(1);
  }

  const files = fs
    .readdirSync(CORPUS_DIR)
    .filter((f) => f.toLowerCase().endsWith('.pdf'))
    .sort();
  console.log(`Found ${files.length} PDFs in ${CORPUS_DIR}`);

  const sections = [];
  const thin = [];

  for (const filename of files) {
    console.log(`Summarizing: ${filename}`);
    const buffer = fs.readFileSync(path.join(CORPUS_DIR, filename));
    const { sopNumber, revision } = parseSopMeta(filename);
    const { content, thin: isThin } = await summarize(apiKey, filename, buffer);
    if (isThin) thin.push(filename);
    sections.push(`## ${sopNumber} (REV.${revision}) — ${filename}\n\n${content.trim()}`);
  }

  const output = `# SOP Router Index\n\nEach entry below summarizes one SOP's scope and topics, used to decide which SOP a question belongs to.\n\n${sections.join('\n\n---\n\n')}\n`;
  fs.writeFileSync(OUTPUT_FILE, output);
  console.log(`\nWrote ${OUTPUT_FILE}`);

  if (thin.length) {
    console.warn(`\n${thin.length} file(s) may need manual review (thin/failed summary):`);
    thin.forEach((f) => console.warn(`  - ${f}`));
  }
}

main();
