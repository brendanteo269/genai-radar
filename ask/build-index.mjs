// Builds the search index for "Ask the radar".
// 1. Fetch every announcement the radar has read (cards + seen list) and keep its readable text in ask/corpus.json.
//    Pages already in the corpus are not fetched again.
// 2. Cut each page into overlapping chunks and embed them with bge-small (runs locally, no API key).
// 3. Write ask/index.json, which api/ask.js loads.
// Run after a radar run: node ask/build-index.mjs
import fs from 'node:fs';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { embedPassages, EMBED_MODEL } from '../api/_rag.js';

const here = new URL('.', import.meta.url).pathname;
const CORPUS = here + 'corpus.json', INDEX = here + 'index.json';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36';
const CHUNK_WORDS = 180, OVERLAP = 40, MAX_WORDS = 4000;

const radar = JSON.parse(fs.readFileSync(here + '../cards.json', 'utf8'));
const cardByUrl = Object.fromEntries(radar.cards.map(c => [c.url, c]));
const urls = [...new Set([...radar.cards.map(c => c.url), ...radar.seen])];
const corpus = fs.existsSync(CORPUS) ? JSON.parse(fs.readFileSync(CORPUS, 'utf8')) : {};

async function fetchPage(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const { document } = parseHTML(await res.text());
  const art = new Readability(document).parse();
  const text = (art?.textContent || '').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
  if (text.split(/\s+/).length < 60) throw new Error('too little text');
  return { title: (art.title || '').trim(), text };
}

const todo = urls.filter(u => !corpus[u]?.text);
console.log(`${urls.length} announcements, ${todo.length} to fetch`);
let failed = 0;
for (let i = 0; i < todo.length; i += 6) {   // 6 at a time
  await Promise.all(todo.slice(i, i + 6).map(async (url) => {
    try { corpus[url] = { ...(await fetchPage(url)), fetched: new Date().toISOString() }; }
    catch (e) { failed++; corpus[url] = { error: String(e.message || e), fetched: new Date().toISOString() }; }
  }));
  process.stdout.write(`\rfetched ${Math.min(i + 6, todo.length)}/${todo.length}, failed ${failed}`);
}
console.log();
fs.writeFileSync(CORPUS, JSON.stringify(corpus));

// Chunk: windows of CHUNK_WORDS words that overlap by OVERLAP, each prefixed with the page title for context.
const chunks = [];
for (const url of urls) {
  const page = corpus[url];
  if (!page?.text) continue;
  const card = cardByUrl[url];
  const words = page.text.split(/\s+/).slice(0, MAX_WORDS);
  for (let start = 0; start < words.length; start += CHUNK_WORDS - OVERLAP) {
    chunks.push({ id: chunks.length, url, title: card?.original_title || page.title, source: card?.source || new URL(url).hostname.replace(/^www\./, ''),
      date: card?.date || null, card: card ? card.title : null, text: words.slice(start, start + CHUNK_WORDS).join(' ') });
    if (start + CHUNK_WORDS >= words.length) break;
  }
}
console.log(`${chunks.length} chunks from ${new Set(chunks.map(c => c.url)).size} pages; embedding with ${EMBED_MODEL}`);
const vectors = await embedPassages(chunks.map(c => c.title + '\n' + c.text));
// Store vectors as int8 (unit vectors × 127): a quarter of the size, cosine order barely changes.
const q = Int8Array.from(vectors.flat(), v => Math.round(v * 127));
fs.writeFileSync(INDEX, JSON.stringify({ built: new Date().toISOString(), model: EMBED_MODEL, dims: vectors[0].length,
  chunks, vectors: Buffer.from(q.buffer).toString('base64') }));
console.log(`wrote ask/index.json (${(fs.statSync(INDEX).size / 1e6).toFixed(1)} MB)`);
