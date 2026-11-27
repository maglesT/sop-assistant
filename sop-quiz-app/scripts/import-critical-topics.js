// Imports critical topics supplied by a human (one Word/.docx or .pdf file per SOP, in
// scripts/critical-topics-source/) instead of auto-extracting them from the SOP itself.
// Each source file is matched to a SOP by its SOP-number prefix, its text/content is
// normalized into the quiz app's schema via Claude, and the merged result is written to
// netlify/functions/critical-topics.json.
//
// Run locally with the API key available, e.g.:
//   node --env-file=.env scripts/import-critical-topics.js
const fs = require('fs');
const path = require('path');
const mammoth = require('mammoth');

const API_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MODEL = 'anthropic/claude-sonnet-5';
const SOURCE_DIR = path.join(__dirname, 'critical-topics-source');
const SOP_CORPUS_DIR = path.join(__dirname, 'sop-corpus');
const OUTPUT_FILE = path.join(__dirname, '..', 'netlify', 'functions', 'critical-topics.json');

const NORMALIZE_SYSTEM_PROMPT = `You are given raw text listing critical topics a trainee must know for one SOP, as supplied by a human reviewer. Structure it into the schema below WITHOUT inventing, adding, or removing topics - only reorganize and tighten the wording of what is already given.

Respond with ONLY valid JSON, no other text, in this exact shape:
{"topics": [{"topic": "<short topic name>", "question_seed": "<a question a trainer could ask about this topic, based on the given text>", "correct_answer_summary": "<the correct answer, as given>", "section": "<section number if given, otherwise \\"N/A\\">"}]}`;

function sopNumberFromFilename(filename) {
  const match = filename.match(/SOP\.[A-Z]+\.\d+/i);
  return match ? match[0].toUpperCase() : null;
}

function findMatchingSop(sourceFilename, sopFilenames) {
  const num = sopNumberFromFilename(sourceFilename);
  if (!num) return null;
  return sopFilenames.find((f) => f.toUpperCase().startsWith(num)) || null;
}

async function extractDocxText(filePath) {
  const { value } = await mammoth.extractRawText({ path: filePath });
  return value;
}

async function extractPdfText(apiKey, filePath) {
  const buffer = fs.readFileSync(filePath);
  const dataUrl = `data:application/pdf;base64,${buffer.toString('base64')}`;
  const data = await callOpenRouter(apiKey, {
    model: MODEL,
    max_tokens: 3000,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'file', file: { filename: path.basename(filePath), file_data: dataUrl } },
          { type: 'text', text: 'Transcribe the full text content of this document, as plain text.' },
        ],
      },
    ],
    plugins: [{ id: 'file-parser', pdf: { engine: 'native' } }],
  });
  return data.choices?.[0]?.message?.content ?? '';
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

function extractJson(text) {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error(`No JSON found in response: ${text.slice(0, 200)}`);
  return JSON.parse(match[0]);
}

async function normalize(apiKey, rawText) {
  const data = await callOpenRouter(apiKey, {
    model: MODEL,
    max_tokens: 3000,
    messages: [
      { role: 'system', content: NORMALIZE_SYSTEM_PROMPT },
      { role: 'user', content: rawText },
    ],
  });
  const content = data.choices?.[0]?.message?.content ?? '';
  return extractJson(content).topics;
}

async function main() {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    console.error('Missing OPENROUTER_API_KEY in environment.');
    process.exit(1);
  }

  const sopFilenames = fs.readdirSync(SOP_CORPUS_DIR).filter((f) => f.toLowerCase().endsWith('.pdf'));
  const sourceFiles = fs
    .readdirSync(SOURCE_DIR)
    .filter((f) => /\.(docx|pdf)$/i.test(f));

  const result = {};
  const unmatchedSources = [];
  const matchedSops = new Set();

  for (const sourceFile of sourceFiles) {
    const matchedSop = findMatchingSop(sourceFile, sopFilenames);
    if (!matchedSop) {
      unmatchedSources.push(sourceFile);
      continue;
    }

    console.log(`Importing critical topics: ${sourceFile} -> ${matchedSop}`);
    const filePath = path.join(SOURCE_DIR, sourceFile);
    const rawText = sourceFile.toLowerCase().endsWith('.docx')
      ? await extractDocxText(filePath)
      : await extractPdfText(apiKey, filePath);

    result[matchedSop] = await normalize(apiKey, rawText);
    matchedSops.add(matchedSop);
  }

  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(result, null, 2));
  console.log(`\nWrote ${OUTPUT_FILE} with topics for ${Object.keys(result).length} SOP(s).`);

  if (unmatchedSources.length) {
    console.warn(`\n${unmatchedSources.length} source file(s) could not be matched to a SOP by filename:`);
    unmatchedSources.forEach((f) => console.warn(`  - ${f}`));
  }

  const sopsWithoutTopics = sopFilenames.filter((f) => !matchedSops.has(f));
  if (sopsWithoutTopics.length) {
    console.warn(`\n${sopsWithoutTopics.length} SOP(s) have no critical-topics source file yet:`);
    sopsWithoutTopics.forEach((f) => console.warn(`  - ${f}`));
  }
}

main();
