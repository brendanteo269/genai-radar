// POST /api/ask  {"question": "..."}  →  an answer with checked quotes, or a refusal. See api/_rag.js.
const { ask } = require('./_rag.js');

// ponytail: per-instance memory, so the limit resets on cold start and is not shared across instances.
// The real cost ceiling is a spend limit on the Anthropic key; move this to Vercel's firewall if traffic grows.
const hits = new Map(), LIMIT = 10, WINDOW = 60 * 60 * 1000;
function limited(ip) {
  const now = Date.now(), recent = (hits.get(ip) || []).filter(t => now - t < WINDOW);
  recent.push(now); hits.set(ip, recent);
  return recent.length > LIMIT;
}

const sameHost = (origin, host) => { try { return new URL(origin).host === host; } catch { return false; } };

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ status: 'invalid', message: 'Use POST.' });
  // Browsers always send Origin on a cross-site POST: only this site's own page may spend the key.
  const origin = req.headers.origin;
  if (origin && !sameHost(origin, req.headers.host)) return res.status(403).json({ status: 'invalid', message: 'Ask from the radar page.' });
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) return res.status(415).json({ status: 'invalid', message: 'Send JSON.' });
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (limited(ip)) return res.status(429).json({ status: 'invalid', message: 'That is 10 questions this hour. Try again later.' });
  try {
    const out = await ask(req.body?.question);
    delete out.usage;
    res.status(out.status === 'invalid' ? 400 : 200).json(out);
  } catch (e) {
    console.error(e);
    res.status(500).json({ status: 'error', message: 'Something went wrong. Try again in a minute.' });
  }
};
