// SUPERSEDED: this auto-extracts critical topics directly from each SOP PDF via Claude.
// Kept for reference. The project switched to scripts/import-critical-topics.js, which
// takes critical topics as supplied by the user (one Word/PDF file per SOP) instead of
// auto-extracting them, so the "what to quiz on" decision stays a human one.
//
// Run locally with the API key available, e.g.:
//   node --env-file=.env scripts/build-critical-topics.js
const fs = require('fs');
const path = require('path');

const API_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MODEL = 'anthropic/claude-sonnet-5';
const CORPUS_DIR = path.join(__dirname, 'sop-corpus');
const OUTPUT_FILE = path.join(__dirname, '..', 'netlify', 'functions', 'critical-topics.json');

const EXTRACT_SYSTEM_PROMPT = `You are given one Standard Operating Procedure (SOP) document. Extract 6-12 critical topics a trainee working under this SOP must know, for use in a quiz.

Respond with ONLY valid JSON, no other text, in this exact shape:
{"topics": [{"topic": "<short topic name>", "question_seed": "<a question a trainer could ask about this topic>", "correct_answer_summary": "<the correct answer, summarized from the SOP>", "section": "<section number in the SOP>"}]}

Pick topics that are concrete, testable, and important for safe/compliant execution of the procedure - not administrative boilerplate (titles, revision history, abbreviations lists).`;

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

function extractJson(text) {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error(`No JSON found in response: ${text.slice(0, 200)}`);
  return JSON.parse(match[0]);
}

async function main() {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    console.error('Missing OPENROUTER_API_KEY in environment.');
    process.exit(1);
  }

  const files = fs.readdirSync(CORPUS_DIR).filter((f) => f.toLowerCase().endsWith('.pdf'));
  const result = {};

  for (const filename of files) {
    console.log(`Extracting critical topics: ${filename}`);
    const buffer = fs.readFileSync(path.join(CORPUS_DIR, filename));
    const dataUrl = `data:application/pdf;base64,${buffer.toString('base64')}`;

    const data = await callOpenRouter(apiKey, {
      model: MODEL,
      max_tokens: 3000,
      messages: [
        { role: 'system', content: EXTRACT_SYSTEM_PROMPT },
        { role: 'user', content: [{ type: 'file', file: { filename, file_data: dataUrl } }] },
      ],
      plugins: [{ id: 'file-parser', pdf: { engine: 'native' } }],
    });

    const content = data.choices?.[0]?.message?.content ?? '';
    const { topics } = extractJson(content);
    result[filename] = topics;
  }

  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(result, null, 2));
  console.log(`\nWrote ${OUTPUT_FILE}`);
}

main();
