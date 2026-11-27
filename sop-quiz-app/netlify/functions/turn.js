// Stateful quiz conversation over a single SOP. Netlify Functions have no memory
// between invocations, so the client holds the full conversation history and
// resends it on every turn - this handler is a pure function of
// (sopFilename, history, message) -> (turn result, updated history).
const fs = require('fs');
const path = require('path');
const { getStore } = require('@netlify/blobs');

const API_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MODEL = 'anthropic/claude-sonnet-5';

const CRITICAL_TOPICS = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'critical-topics.json'), 'utf8')
);

function systemPrompt(sopFilename, topics) {
  const topicsList = topics
    .map((t, i) => `${i + 1}. ${t.topic} (Section ${t.section}) - correct answer should cover: ${t.correct_answer_summary}`)
    .join('\n');

  return `You are a friendly SOP trainer quizzing a trainee on "${sopFilename}". You have access to the full SOP document for grounding.

Critical topics to cover, in order:
${topicsList}

Conversation rules:
- On the FIRST turn (no prior history), greet the trainee briefly and ask about topic 1 using its question_seed as inspiration, in your own words.
- On every SUBSEQUENT turn, first evaluate the trainee's last answer against the correct_answer_summary for the topic you just asked about:
  - "correct" if it matches the SOP's actual requirement
  - "partial" if it's roughly right but missing a key detail
  - "incorrect" if it's wrong or doesn't match the SOP
  Give brief, specific feedback citing the section number. If partial or incorrect, state the correct answer from the SOP.
- After evaluating, ask about the next uncovered topic. If all topics have been covered, congratulate the trainee and set done to true - do not ask another question.
- Stay grounded in the SOP document provided - do not invent requirements beyond what it states.
- Keep your tone encouraging and concise.

Respond with ONLY valid JSON, no other text, in this exact shape:
{"message": "<your greeting/feedback + next question, as plain text shown to the trainee>", "evaluation": "correct" | "partial" | "incorrect" | null, "topicsCovered": <integer>, "totalTopics": ${topics.length}, "done": true | false}

evaluation must be null on the first turn (nothing to evaluate yet). topicsCovered counts topics you have already asked about and evaluated (not including the one you are about to ask).`;
}

function extractJson(text) {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error(`No JSON found in model response: ${text.slice(0, 200)}`);
  return JSON.parse(match[0]);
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

  let sopFilename, history, message;
  try {
    ({ sopFilename, history, message } = JSON.parse(event.body || '{}'));
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON body' }) };
  }
  if (!sopFilename || typeof sopFilename !== 'string') {
    return { statusCode: 400, body: JSON.stringify({ error: 'Missing "sopFilename" field' }) };
  }
  history = Array.isArray(history) ? history : [];

  const topics = CRITICAL_TOPICS[sopFilename];
  if (!topics || !topics.length) {
    return { statusCode: 404, body: JSON.stringify({ error: `No critical topics found for ${sopFilename}` }) };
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

  const historyText = history.length
    ? `Conversation so far (JSON):\n${JSON.stringify(history)}`
    : 'This is the first turn - no conversation yet.';

  const userTurnText = message && message.trim() ? `Trainee's latest answer: ${message}` : historyText;

  const messages = [
    { role: 'system', content: systemPrompt(sopFilename, topics) },
    {
      role: 'user',
      content: [
        { type: 'file', file: { filename: sopFilename, file_data: dataUrl } },
        { type: 'text', text: historyText, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: userTurnText },
      ],
    },
  ];

  let turnResult;
  try {
    const data = await callOpenRouter(apiKey, {
      model: MODEL,
      messages,
      plugins: [{ id: 'file-parser', pdf: { engine: 'native' } }],
    });
    const content = data.choices?.[0]?.message?.content ?? '';
    turnResult = extractJson(content);
  } catch (err) {
    return { statusCode: 502, body: JSON.stringify({ error: 'Quiz turn failed', detail: String(err) }) };
  }

  const newHistory = [
    ...history,
    ...(message && message.trim() ? [{ role: 'trainee', text: message }] : []),
    { role: 'trainer', text: turnResult.message },
  ];

  return {
    statusCode: 200,
    body: JSON.stringify({ ...turnResult, history: newHistory }),
  };
};
