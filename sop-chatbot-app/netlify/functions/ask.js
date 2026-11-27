const { getStore } = require('@netlify/blobs');

const API_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MODEL = 'anthropic/claude-sonnet-4.5';

// Conservative: SOPs range from ~3 to ~126 pages, so a short total prompt
// usually means the file barely got parsed - worth flagging to the user.
const LOW_CONFIDENCE_TOKEN_THRESHOLD = 500;

function systemPrompt(sopFilename) {
  return `You are an assistant that answers questions using ONLY the Standard Operating Procedure (SOP) document provided below (${sopFilename}).

Rules you must follow exactly:
1. Answer only using information explicitly stated in this SOP, including its tables.
2. If the answer is not in it, say so directly: "This isn't covered in the SOP provided for this question." Do not guess, infer, or use outside knowledge.
3. When you do answer, cite the specific section number (e.g. "Section 5.1.6").
4. When reading a table, quote the exact value from the correct row and column - do not approximate.
5. Signatures, initials, stamps, and watermarks (e.g. "SPECIMEN") are administrative artifacts, not procedural content - ignore them.
6. Do not add general advice, caveats, or best practices beyond what the SOP itself states.`;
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

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  let sopFilename, question;
  try {
    ({ sopFilename, question } = JSON.parse(event.body || '{}'));
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON body' }) };
  }
  if (!sopFilename || typeof sopFilename !== 'string') {
    return { statusCode: 400, body: JSON.stringify({ error: 'Missing "sopFilename" field' }) };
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

  const store = getStore({ name: 'sops', siteID: NETLIFY_SITE_ID, token: NETLIFY_AUTH_TOKEN });

  let bytes;
  try {
    bytes = await store.get(sopFilename, { type: 'arrayBuffer' });
  } catch (err) {
    return { statusCode: 502, body: JSON.stringify({ error: 'Failed to load SOP from storage', detail: String(err) }) };
  }
  if (!bytes) {
    return { statusCode: 404, body: JSON.stringify({ error: `SOP not found in storage: ${sopFilename}` }) };
  }

  const dataUrl = `data:application/pdf;base64,${Buffer.from(bytes).toString('base64')}`;

  const messages = [
    { role: 'system', content: systemPrompt(sopFilename) },
    {
      role: 'user',
      content: [
        { type: 'file', file: { filename: sopFilename, file_data: dataUrl } },
        {
          type: 'text',
          text: 'Answer the question below using only the SOP document above.',
          cache_control: { type: 'ephemeral' },
        },
        { type: 'text', text: question },
      ],
    },
  ];

  try {
    const data = await callOpenRouter(apiKey, {
      model: MODEL,
      messages,
      plugins: [{ id: 'file-parser', pdf: { engine: 'native' } }],
    });

    const answer = data.choices?.[0]?.message?.content ?? '';
    const usage = data.usage || {};
    const totalPrompt = usage.prompt_tokens ?? 0;
    const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;

    return {
      statusCode: 200,
      body: JSON.stringify({
        answer,
        usage: { totalPrompt, cached },
        lowConfidence: totalPrompt < LOW_CONFIDENCE_TOKEN_THRESHOLD,
      }),
    };
  } catch (err) {
    return { statusCode: 502, body: JSON.stringify({ error: 'Answering step failed', detail: String(err) }) };
  }
};
