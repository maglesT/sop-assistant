// Uploads every PDF in scripts/router-corpus/ to the Netlify Blobs store "sops".
// Run locally with the site's env vars available, e.g.:
//   node --env-file=.env scripts/upload-sops.js
const fs = require('fs');
const path = require('path');
const { getStore } = require('@netlify/blobs');

const CORPUS_DIR = path.join(__dirname, 'router-corpus');
const MAX_ATTEMPTS = 4;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

  const failed = [];
  for (const filename of files) {
    const buffer = fs.readFileSync(path.join(CORPUS_DIR, filename));
    try {
      await setWithRetry(store, filename, buffer);
      console.log(`Uploaded: ${filename}`);
    } catch (err) {
      console.error(`FAILED: ${filename} - ${err.message || err}`);
      failed.push(filename);
    }
  }

  if (failed.length) {
    console.error(`\n${failed.length} file(s) failed to upload:`);
    failed.forEach((f) => console.error(`  - ${f}`));
    process.exit(1);
  }

  console.log('\nAll files uploaded successfully.');
}

main();
