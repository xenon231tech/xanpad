// GET/POST /api/comments — per-token comment threads for Xanpad.
//
// Storage: one public JSON file per token in the project's Vercel Blob
// store (xanpad-images, store_2eS0Svd0Ln7K9vkP), key
// `comments/<SYMBOL>.json`. Same Blob REST pattern as /api/upload:
// PUT to https://blob.vercel-storage.com/<key> with
// `authorization: Bearer <BLOB_READ_WRITE_TOKEN>`, `x-api-version: 7`,
// `access: public`, `x-add-random-suffix: 0`. Reads go to the store's
// public URL (no token needed — the store is public).
//
//   GET  /api/comments?token=XAN   -> { comments: [...] } (newest first)
//                                     an empty array when no file exists yet
//                                     (a 404 on first read is normal, not an error)
//   POST /api/comments { symbol, author, text } -> { ok: true, comments: [...] }
//
// Rules: symbol is 1-8 uppercase alphanumerics (validated server-side);
// author must look like a Gno bech32 address (g1...); text is 1-500
// chars. At most the newest 100 comments are kept per token.
//
// CAVEATS, stated plainly: comments are PUBLIC and UNMODERATED — there
// is no moderation tooling, no edit/delete, and no signature check on
// the author field (the browser cannot sign a comment without a wallet
// popup per comment, so the author is the connected wallet address as
// reported by the client). Anyone with the endpoint can post as any
// address. This is acceptable for a testnet toy, and the UI says so.
//
// RACE: POST is read-modify-write with no locking. Two simultaneous
// posts to the same token can lose one of them (last writer wins).
// Acceptable for testnet comment volume; keep it simple.
const MAX_COMMENTS = 100;
const MAX_TEXT = 500;
const MAX_BODY = 64 * 1024;
const BLOB_PUBLIC_BASE = 'https://2es0svd0ln7k9vkp.public.blob.vercel-storage.com';
const SYMBOL_RE = /^[A-Z0-9]{1,8}$/;
const AUTHOR_RE = /^g1[0-9a-z]{20,60}$/;

function blobKey(symbol) { return `comments/${symbol}.json`; }
function blobUrl(symbol) { return `${BLOB_PUBLIC_BASE}/${blobKey(symbol)}`; }

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Request body is too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readComments(symbol) {
  const res = await fetch(blobUrl(symbol), { method: 'GET' });
  if (res.status === 404) return []; // no comments yet — normal, not an error
  if (!res.ok) throw new Error('Could not read comments (' + res.status + ').');
  const data = await res.json().catch(() => null);
  if (!data || !Array.isArray(data.comments)) return [];
  return data.comments.filter((c) =>
    c && typeof c.author === 'string' && typeof c.text === 'string' &&
    Number.isFinite(c.ts)).slice(0, MAX_COMMENTS);
}

async function writeComments(symbol, comments, token) {
  const up = await fetch(`https://blob.vercel-storage.com/${blobKey(symbol)}`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${token}`,
      'x-api-version': '7',
      'x-content-type': 'application/json',
      access: 'public',
      'x-add-random-suffix': '0',
    },
    body: JSON.stringify({ symbol, comments }),
  });
  if (!up.ok) {
    const text = await up.text().catch(() => '');
    throw new Error('Blob write failed (' + up.status + '). ' + text.slice(0, 200));
  }
}

module.exports = async (req, res) => {
  if (req.method === 'GET') {
    const symbol = String((req.query && req.query.token) || '').toUpperCase();
    if (!SYMBOL_RE.test(symbol)) {
      res.status(400).json({ error: 'token must be 1-8 uppercase letters or digits.' });
      return;
    }
    try {
      const comments = await readComments(symbol);
      // Newest first for the UI; stored oldest-first on disk.
      res.status(200).json({ comments: [...comments].reverse() });
    } catch (e) {
      res.status(502).json({ error: e.message || 'Could not read comments.' });
    }
    return;
  }

  if (req.method === 'POST') {
    const token = process.env.BLOB_READ_WRITE_TOKEN;
    if (!token) {
      res.status(501).json({ error: 'Comments are not configured on this deployment.' });
      return;
    }
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message || 'Invalid JSON body.' });
      return;
    }
    const symbol = String(body.symbol || '').toUpperCase();
    const author = String(body.author || '');
    const text = String(body.text || '').trim();
    if (!SYMBOL_RE.test(symbol)) {
      res.status(400).json({ error: 'symbol must be 1-8 uppercase letters or digits.' });
      return;
    }
    if (!AUTHOR_RE.test(author)) {
      res.status(400).json({ error: 'author must be a Gno wallet address (g1...).' });
      return;
    }
    if (!text) {
      res.status(400).json({ error: 'Comment text is empty.' });
      return;
    }
    if (text.length > MAX_TEXT) {
      res.status(400).json({ error: `Comment is longer than ${MAX_TEXT} characters.` });
      return;
    }
    try {
      const comments = await readComments(symbol);
      comments.push({ author, text, ts: Date.now() });
      const kept = comments.slice(-MAX_COMMENTS);
      await writeComments(symbol, kept, token);
      res.status(200).json({ ok: true, comments: [...kept].reverse() });
    } catch (e) {
      res.status(502).json({ error: e.message || 'Could not save the comment.' });
    }
    return;
  }

  res.status(405).json({ error: 'Use GET ?token=X or POST {symbol, author, text}.' });
};
