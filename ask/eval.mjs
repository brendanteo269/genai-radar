// Tests "Ask the radar" against ask/eval.json.
//   node ask/eval.mjs retrieval   no API key needed: compares keyword, meaning, hybrid and hybrid+re-rank search
//   node ask/eval.mjs answers     needs ANTHROPIC_API_KEY: runs the full pipeline and checks every answer
// Results go to ask/eval-results.json.
import fs from 'node:fs';
import rag from '../api/_rag.js';

const here = new URL('.', import.meta.url).pathname;
const { questions } = JSON.parse(fs.readFileSync(here + 'eval.json', 'utf8'));
const isGold = (q, url) => q.gold.some(g => url.includes(g));
const pct = (n, d) => `${n}/${d} (${Math.round(100 * n / d)}%)`;
const what = process.argv[2] || 'retrieval';
const results = fs.existsSync(here + 'eval-results.json') ? JSON.parse(fs.readFileSync(here + 'eval-results.json', 'utf8')) : {};

if (what === 'retrieval') {
  const answerable = questions.filter(q => q.gold.length);
  const table = {};
  for (const mode of ['bm25', 'dense', 'hybrid', 'hybrid+rerank']) {
    let r1 = 0, r6 = 0, mrr = 0; const misses = [];
    for (const q of answerable) {
      const got = await rag.retrieve(q.q, { mode });
      const rank = got.findIndex(p => isGold(q, p.url)) + 1;
      if (rank === 1) r1++;
      if (rank) { r6++; mrr += 1 / rank; } else misses.push(q.q);
    }
    table[mode] = { 'found first': pct(r1, answerable.length), 'in top 6': pct(r6, answerable.length), MRR: +(mrr / answerable.length).toFixed(3), misses };
    console.log(mode.padEnd(14), 'first:', pct(r1, answerable.length).padEnd(10), 'top 6:', pct(r6, answerable.length).padEnd(10), 'MRR:', (mrr / answerable.length).toFixed(3));
  }
  // Re-rank score of the best passage: should separate answerable questions from the rest. Sets MIN_RERANK.
  const tops = [];
  for (const q of questions) tops.push({ q: q.q, answerable: !!q.gold.length, top: (await rag.retrieve(q.q))[0].score });
  const lo = Math.min(...tops.filter(t => t.answerable).map(t => t.top));
  const hi = tops.filter(t => !t.answerable).sort((a, b) => b.top - a.top);
  console.log(`\nbest-passage score: lowest answerable ${lo.toFixed(3)}; unanswerable max ${hi[0].top.toFixed(3)}; threshold ${rag.MIN_RERANK}`);
  console.log('unanswerable questions the threshold lets through to Claude:', hi.filter(t => t.top >= rag.MIN_RERANK).map(t => `${t.q} (${t.top.toFixed(3)})`));
  console.log('answerable questions the threshold would wrongly refuse:', tops.filter(t => t.answerable && t.top < rag.MIN_RERANK).map(t => t.q));
  results.retrieval = { run: new Date().toISOString(), table, tops };
}

if (what === 'answers') {
  const rows = [];
  for (const q of questions) {
    const t0 = Date.now();
    const r = await rag.ask(q.q);
    const ms = Date.now() - t0;
    const shouldAnswer = q.gold.length > 0;
    const row = { q: q.q, near: !!q.near, should: shouldAnswer ? 'answer' : 'refuse', status: r.status, ms,
      answer: r.answer || r.message, top: r.top_score, dropped: r.dropped?.length ?? r.dropped ?? 0,
      cited: (r.citations || []).map(c => c.url), in: r.usage?.input_tokens || 0, out: r.usage?.output_tokens || 0 };
    row.statusOk = shouldAnswer ? r.status === 'answered' : r.status !== 'answered';
    row.correct = shouldAnswer && r.status === 'answered' && new RegExp(q.expect, 'i').test(r.answer);
    row.citedGold = shouldAnswer && row.cited.some(u => isGold(q, u));
    rows.push(row);
    console.log(`${row.statusOk ? 'ok ' : 'BAD'} ${r.status.padEnd(10)} ${String(ms).padStart(5)}ms  ${q.q}\n      ${(row.answer || '').slice(0, 160)}`);
  }
  const A = rows.filter(r => r.should === 'answer'), U = rows.filter(r => r.should === 'refuse');
  const inTok = rows.reduce((s, r) => s + r.in, 0), outTok = rows.reduce((s, r) => s + r.out, 0);
  const summary = {
    'answerable: answered': pct(A.filter(r => r.status === 'answered').length, A.length),
    'answerable: answer has the expected fact': pct(A.filter(r => r.correct).length, A.length),
    'answerable: cites the right page': pct(A.filter(r => r.citedGold).length, A.length),
    'unanswerable: refused': pct(U.filter(r => r.statusOk).length, U.length),
    'near-miss: refused': pct(U.filter(r => r.near && r.statusOk).length, U.filter(r => r.near).length),
    'refused before calling Claude': rows.filter(r => !r.in).length,
    'quotes dropped by the check': rows.reduce((s, r) => s + r.dropped, 0),
    'median seconds': +(rows.map(r => r.ms).sort((a, b) => a - b)[rows.length >> 1] / 1000).toFixed(1),
    'Claude tokens in / out': `${inTok} / ${outTok}`,
  };
  console.log('\n', summary);
  results.answers = { run: new Date().toISOString(), summary, rows };
}

fs.writeFileSync(here + 'eval-results.json', JSON.stringify(results, null, 1));
