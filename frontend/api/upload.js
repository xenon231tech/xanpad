// POST /api/upload — accepts a raw image body, stores it in the project's
// public Vercel Blob store (xanpad-images) and returns { url }.
// The launch form uploads here directly: no third-party hosts, no URL typing.
// The Blob token lives server-side (BLOB_READ_WRITE_TOKEN env var) and is
// never sent to the browser. Hobby function request limit is 4.5 MB, so
// images are capped at 4 MB.
//
// Same upload pattern as the earlier launchpad endpoint, with the store
// name changed to xanpad-images. The store (store_2eS0Svd0Ln7K9vkP, public,
// iad1) must be connected to the xanpad Vercel project at deploy time —
// there is no xanpad Vercel project yet, so that connection is a
// deploy-time step; until then this endpoint returns 501.
const MAX_BYTES = 4 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BYTES) {
        reject(Object.assign(new Error('Image is bigger than 4 MB.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Use POST with an image body.' });
    return;
  }
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    res.status(501).json({ error: 'Image uploads are not configured on this deployment.' });
    return;
  }
  const contentType = req.headers['content-type'] || '';
  if (!contentType.startsWith('image/')) {
    res.status(400).json({ error: 'That file is not an image.' });
    return;
  }
  const rawName = (req.query && req.query.filename ? String(req.query.filename) : 'image.png')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 80) || 'image.png';
  const ext = (rawName.match(/\.(png|jpe?g|webp|gif|avif)$/i) || [null, 'png'])[1].toLowerCase();
  const key = `tokens/${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  try {
    const body = await readBody(req);
    if (!body.length) {
      res.status(400).json({ error: 'Empty image.' });
      return;
    }
    const up = await fetch(`https://blob.vercel-storage.com/${key}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'x-api-version': '7',
        'x-content-type': contentType,
        access: 'public',
        'x-add-random-suffix': '0',
      },
      body,
    });
    if (!up.ok) {
      const text = await up.text().catch(() => '');
      res.status(502).json({ error: 'Blob upload failed (' + up.status + '). ' + text.slice(0, 200) });
      return;
    }
    const data = await up.json();
    res.status(200).json({ url: data.url });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'Upload failed.' });
  }
};
