const fs = require('fs');
const path = require('path');
const { getStore } = require('@netlify/blobs');

const API_URL = 'https://openrouter.ai/api/v1/chat/completions';
const ROUTER_MODEL = 'anthropic/claude-sonnet-5';
const ANSWER_MODEL = 'anthropic/claude-sonnet-4.5';

// Confidence-tiered k: the more certain the router is, the fewer documents
// get loaded into the answering call - trades a little recall for a lot of
// cost/latency on the common case where the router is confident.
const K_BY_CONFIDENCE = { high: 1, medium: 2, low: 3 };

const ROUTER_INDEX = fs.readFileSync(path.join(__dirname, 'router-index.md'), 'utf8');

const ROUTER_SYSTEM_PROMPT = `You are a routing assistant. Given a user's question and an index of available SOPs (each with a title, scope, and topics covered), decide which SOP(s) are most likely to contain the answer.

${ROUTER_INDEX}

Respond with ONLY valid JSON, no other text, in this exact shape:
{"confidence": "high" | "medium" | "low", "ranked_sops": ["<SOP number>", "..."]}

Rules:
- ranked_sops must contain SOP numbers exactly as they appear in the index above (e.g. "SOP.CSP.010"), ordered most relevant first.
- List every SOP that could plausibly be relevant, not just one - the confidence level (not the list length) determines how many actually get used downstream.
- confidence "high": you're confident the top-ranked SOP alone contains the answer.
- confidence "medium": the answer is most likely in the top-ranked SOP, but it could be the second one instead - you're not fully certain which.
- confidence "low": you're unsure which of several SOPs is relevant, or the question could span multiple SOPs.
- If nothing in the index seems relevant at all, return {"confidence": "low", "ranked_sops": []}.`;

function extractJson(text) {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error(`No JSON found in router response: ${text.slice(0, 200)}`);
  return JSON.parse(match[0]);
}

async function callOpenRouter(apiKey, body) {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || `HTTP ${res.status}`);
  return data;
}

async function route(question, apiKey) {
  const data = await callOpenRouter(apiKey, {
    model: ROUTER_MODEL,
    max_tokens: 1000,
    messages: [
      { role: 'system', content: ROUTER_SYSTEM_PROMPT },
      { role: 'user', content: question },
    ],
  });
  const content = data.choices?.[0]?.message?.content ?? '';
  return extractJson(content);
}

function answerSystemPrompt(sopFilenames) {
  return `You are an assistant that answers questions using ONLY the Standard Operating Procedure (SOP) document(s) provided below (${sopFilenames.join(', ')}).

Rules you must follow exactly:
1. Answer only using information explicitly stated in these SOPs, including their tables.
2. If the answer is not in any of them, say so directly: "This isn't covered in the SOP(s) provided for this question." Do not guess, infer, or use outside knowledge.
3. When you do answer, cite BOTH the source SOP number AND the specific section number (e.g. "SOP.CSP.010, Section 5.1.6"). Never cite a section without naming which SOP it's from.
4. If more than one SOP is relevant, cite each separately - never merge content from different SOPs into one unattributed answer.
5. When reading a table, quote the exact value from the correct row and column - do not approximate.
6. Signatures, initials, stamps, and watermarks (e.g. "SPECIMEN") are administrative artifacts, not procedural content - ignore them.
7. Do not add general advice, caveats, or best practices beyond what the SOPs themselves state.`;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  let question;
  try {
    ({ question } = JSON.parse(event.body || '{}'));
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON body' }) };
  }
  if (!question || typeof question !== 'string' || !question.trim()) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Missing "question" field' }) };
  }

  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    return { statusCode: 500, body: JSON.stringify({ error: 'Server misconfigured: OPENROUTER_API_KEY is not set' }) };
  }
  const { NETLIFY_SITE_ID, NETLIFY_AUTH_TOKEN } = process.env;
  if (!NETLIFY_SITE_ID || !NETLIFY_AUTH_TOKEN) {
    return { statusCode: 500, body: JSON.stringify({ error: 'Server misconfigured: NETLIFY_SITE_ID or NETLIFY_AUTH_TOKEN is not set' }) };
  }

  let routing;
  try {
    routing = await route(question, apiKey);
  } catch (err) {
    return { statusCode: 502, body: JSON.stringify({ error: 'Routing step failed', detail: String(err) }) };
  }

  const k = K_BY_CONFIDENCE[routing.confidence] ?? 3;
  const selectedNumbers = (routing.ranked_sops || []).slice(0, k);

  if (selectedNumbers.length === 0) {
    return {
      statusCode: 200,
      body: JSON.stringify({
        answer: "This isn't covered in the SOPs available to this assistant.",
        routing,
        sources: [],
      }),
    };
  }

  const store = getStore({ name: 'sops', siteID: NETLIFY_SITE_ID, token: NETLIFY_AUTH_TOKEN });

  let sopFiles;
  try {
    // Router returns bare SOP numbers (e.g. "SOP.CSP.010"); blob keys are full
    // filenames (e.g. "SOP.CSP.010 REV.04.pdf") - match by prefix.
    const { blobs } = await store.list();
    sopFiles = selectedNumbers
      .map((num) => blobs.find((b) => b.key.startsWith(num)))
      .filter(Boolean)
      .map((b) => b.key);
  } catch (err) {
    return { statusCode: 502, body: JSON.stringify({ error: 'Failed to list SOPs from storage', detail: String(err) }) };
  }

  if (sopFiles.length === 0) {
    return { statusCode: 500, body: JSON.stringify({ error: 'Router-selected SOPs were not found in storage', routing }) };
  }

  let fileBlocks;
  try {
    fileBlocks = await Promise.all(
      sopFiles.map(async (filename) => {
        const bytes = await store.get(filename, { type: 'arrayBuffer' });
        const dataUrl = `data:application/pdf;base64,${Buffer.from(bytes).toString('base64')}`;
        return { type: 'file', file: { filename, file_data: dataUrl } };
      })
    );
  } catch (err) {
    return { statusCode: 502, body: JSON.stringify({ error: 'Failed to load SOPs from storage', detail: String(err) }) };
  }

  const messages = [
    { role: 'system', content: answerSystemPrompt(sopFiles) },
    {
      role: 'user',
      content: [
        ...fileBlocks,
        {
          type: 'text',
          text: 'Answer the question below using only the SOP document(s) above.',
          cache_control: { type: 'ephemeral' },
        },
        { type: 'text', text: question },
      ],
    },
  ];

  try {
    const data = await callOpenRouter(apiKey, {
      model: ANSWER_MODEL,
      messages,
      plugins: [{ id: 'file-parser', pdf: { engine: 'native' } }],
    });

    const answer = data.choices?.[0]?.message?.content ?? '';
    const usage = data.usage || {};

    return {
      statusCode: 200,
      body: JSON.stringify({
        answer,
        routing,
        sources: sopFiles,
        usage: {
          totalPrompt: usage.prompt_tokens ?? 0,
          cached: usage.prompt_tokens_details?.cached_tokens ?? 0,
        },
      }),
    };
  } catch (err) {
    return { statusCode: 502, body: JSON.stringify({ error: 'Answering step failed', detail: String(err) }) };
  }
};
