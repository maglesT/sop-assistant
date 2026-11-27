// Uploads every PDF in scripts/sop-corpus/ to the Netlify Blobs store "sops", and writes
// public/sops-manifest.json so the front end can render a searchable picker list.
// Run locally with the site's env vars available, e.g.:
//   node --env-file=.env scripts/upload-sops.js
const fs = require('fs');
const path = require('path');
const { getStore } = require('@netlify/blobs');

const CORPUS_DIR = path.join(__dirname, 'sop-corpus');
const MANIFEST_FILE = path.join(__dirname, '..', 'public', 'sops-manifest.json');
const MAX_ATTEMPTS = 4;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseSopMeta(filename) {
  const match = filename.match(/^(SOP\.[A-Z]+\.\d+)\s+REV\.(\d+)/i);
  return match ? { sopNumber: match[1], revision: match[2] } : { sopNumber: filename, revision: '??' };
}

async function setWithRetry(store, key, buffer) {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await store.set(key, buffer);
      return;
    } catch (err) {
      lastErr = err;
      const waitMs = 500 * 2 ** (attempt - 1);
      console.warn(`  attempt ${attempt} failed for ${key}: ${err.message || err} - retrying in ${waitMs}ms`);
      await sleep(waitMs);
    }
  }
  throw lastErr;
}

async function main() {
  const { NETLIFY_SITE_ID, NETLIFY_AUTH_TOKEN } = process.env;
  if (!NETLIFY_SITE_ID || !NETLIFY_AUTH_TOKEN) {
    console.error('Missing NETLIFY_SITE_ID or NETLIFY_AUTH_TOKEN in environment.');
    process.exit(1);
  }

  const store = getStore({ name: 'sops', siteID: NETLIFY_SITE_ID, token: NETLIFY_AUTH_TOKEN });

  const files = fs.readdirSync(CORPUS_DIR).filter((f) => f.toLowerCase().endsWith('.pdf'));
  console.log(`Found ${files.length} PDFs in ${CORPUS_DIR}`);

  const manifest = [];
  const failed = [];

  for (const filename of files) {
    const buffer = fs.readFileSync(path.join(CORPUS_DIR, filename));
    try {
      await setWithRetry(store, filename, buffer);
      const { sopNumber, revision } = parseSopMeta(filename);
      manifest.push({ filename, sopNumber, revision });
      console.log(`Uploaded: ${filename}`);
    } catch (err) {
      console.error(`FAILED: ${filename} - ${err.message || err}`);
      failed.push(filename);
    }
  }

  manifest.sort((a, b) => a.sopNumber.localeCompare(b.sopNumber));
  fs.writeFileSync(MANIFEST_FILE, JSON.stringify(manifest, null, 2));
  console.log(`\nWrote manifest with ${manifest.length} entries to ${MANIFEST_FILE}`);

  if (failed.length) {
    console.error(`\n${failed.length} file(s) failed to upload - re-run this script to retry them:`);
    failed.forEach((f) => console.error(`  - ${f}`));
    process.exit(1);
  }

  console.log('\nAll files uploaded successfully.');
}

main();
