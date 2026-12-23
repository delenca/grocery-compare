// Tiny allow-listed proxy for Grocery Compare.
// Deploy on Render (or any Node host) and paste the service URL into the app's
// Settings -> Coles proxy field. It only forwards requests to Coles hosts and
// keeps a short-lived in-memory cache so repeated searches don't hit Coles again.
import http from 'node:http';

const PORT = process.env.PORT || 3000;
const ALLOWED_HOSTS = new Set(['www.coles.com.au', 'coles.com.au']);
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0.0.0 Safari/537.36';

const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 50;
/** @type {Map<string, {status:number, body:string, contentType:string, storedAt:number}>} */
const cache = new Map();

function cacheGet(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.storedAt > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  // Refresh recency (simple LRU).
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function cacheSet(key, entry) {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  cache.set(key, { ...entry, storedAt: Date.now() });
}

/** Bot-protection interstitials must never be cached. */
function looksBlocked(body) {
  return /incapsula|captcha|access denied/i.test(body);
}

const server = http.createServer(async (req, res) => {
  const incoming = new URL(req.url, `http://${req.headers.host}`);

  if (incoming.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
    return;
  }
  if (incoming.pathname !== '/fetch') {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
    return;
  }

  let target;
  try {
    target = new URL(incoming.searchParams.get('url'));
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' }).end('bad url');
    return;
  }
  if (!ALLOWED_HOSTS.has(target.hostname)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' }).end('host not allowed');
    return;
  }

  const key = target.toString();
  const cached = cacheGet(key);
  if (cached) {
    res.writeHead(cached.status, {
      'Content-Type': cached.contentType,
      'Cache-Control': 'no-store',
      'X-Cache': 'HIT',
    });
    res.end(cached.body);
    return;
  }

  try {
    const upstream = await fetch(key, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-AU,en;q=0.9',
        'sec-ch-ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1',
        Referer: 'https://www.coles.com.au/',
      },
      redirect: 'follow',
    });
    const body = await upstream.text();
    const contentType = upstream.headers.get('content-type') || 'text/html; charset=utf-8';

    // Only cache successful, non-challenge pages.
    if (upstream.ok && !looksBlocked(body)) {
      cacheSet(key, { status: upstream.status, body, contentType });
    }

    res.writeHead(upstream.status, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'X-Cache': 'MISS',
    });
    res.end(body);
  } catch (error) {
    res.writeHead(502, { 'Content-Type': 'text/plain' }).end(`upstream error: ${error.message}`);
  }
});

server.listen(PORT, () => {
  console.log(`grocery proxy listening on :${PORT}`);
});
