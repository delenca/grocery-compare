// Tiny allow-listed proxy + JSON API for Grocery Compare.
// Deploy on Render (or any Node host) and paste the service URL into the app's
// Settings -> Coles proxy field. It only forwards requests to Coles hosts.
//
// Endpoints:
//   GET /health
//   GET /fetch?url=<coles url>      -> raw page (used by the app's scraper)
//   GET /api/search?q=<query>       -> normalized JSON products
//
// Features: 10-minute LRU cache, upstream cookie jar, forwarded app cookies,
// 3-second upstream throttle, optional Playwright browser mode (USE_BROWSER=true).
import http from 'node:http';
import { parseColesSearch } from './coles.js';

const PORT = process.env.PORT || 3000;
const ALLOWED_HOSTS = new Set(['www.coles.com.au', 'coles.com.au']);
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0.0.0 Safari/537.36';

const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 50;
const MIN_UPSTREAM_INTERVAL_MS = 3000;
const BROWSER_TIMEOUT_MS = 60_000;
const USE_BROWSER = /^(1|true)$/i.test(process.env.USE_BROWSER || '');

/** @type {Map<string, {status:number, body:string, contentType:string, storedAt:number}>} */
const cache = new Map();

// ---------------------------------------------------------------- upstream cookies
/** @type {Map<string, string>} */
const upstreamCookies = new Map();

function parseCookieHeader(header) {
  const map = new Map();
  if (!header) return map;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) map.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return map;
}

function collectSetCookies(setCookieHeaders) {
  for (const raw of setCookieHeaders || []) {
    const pair = raw.split(';')[0];
    const eq = pair.indexOf('=');
    if (eq > 0) upstreamCookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

function mergedCookieHeader(clientCookieHeader) {
  const merged = new Map(upstreamCookies);
  for (const [name, value] of parseCookieHeader(clientCookieHeader)) merged.set(name, value);
  return [...merged].map(([name, value]) => `${name}=${value}`).join('; ');
}

// ---------------------------------------------------------------- polite throttle
let upstreamChain = Promise.resolve();
let lastUpstreamAt = 0;

function scheduleUpstream(task) {
  const run = upstreamChain.then(async () => {
    const waitMs = MIN_UPSTREAM_INTERVAL_MS - (Date.now() - lastUpstreamAt);
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    try {
      return await task();
    } finally {
      lastUpstreamAt = Date.now();
    }
  });
  upstreamChain = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------- fetching
const BROWSER_HEADERS = {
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
};

async function fetchWithHttp(url, clientCookieHeader) {
  const headers = { ...BROWSER_HEADERS };
  const cookie = mergedCookieHeader(clientCookieHeader);
  if (cookie) headers.Cookie = cookie;

  const response = await fetch(url, { headers, redirect: 'follow' });
  if (typeof response.headers.getSetCookie === 'function') {
    collectSetCookies(response.headers.getSetCookie());
  } else {
    const raw = response.headers.get('set-cookie');
    if (raw) collectSetCookies(raw.split(/,(?=\s*[^;=]+=)/));
  }
  const body = await response.text();
  return {
    status: response.status,
    body,
    contentType: response.headers.get('content-type') || 'text/html; charset=utf-8',
    mode: 'http',
  };
}

// Optional real-browser mode (Playwright). Falls back to HTTP when unavailable.
let browserContext = null;

async function ensureBrowserContext() {
  if (browserContext) return browserContext;
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  browserContext = await browser.newContext({
    userAgent: USER_AGENT,
    locale: 'en-AU',
    timezoneId: 'Australia/Sydney',
    viewport: { width: 1280, height: 900 },
  });
  return browserContext;
}

async function fetchWithBrowser(url, clientCookieHeader) {
  const context = await ensureBrowserContext();
  const cookieMap = new Map(upstreamCookies);
  for (const [name, value] of parseCookieHeader(clientCookieHeader)) cookieMap.set(name, value);
  if (cookieMap.size > 0) {
    await context.addCookies(
      [...cookieMap].map(([name, value]) => ({
        name,
        value,
        domain: '.coles.com.au',
        path: '/',
      })),
    );
  }

  const page = await context.newPage();
  try {
    const response = await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: BROWSER_TIMEOUT_MS,
    });
    // Give client-side challenges a moment to finish.
    await page.waitForTimeout(2500);
    const body = await page.content();
    for (const cookie of await context.cookies('https://www.coles.com.au')) {
      upstreamCookies.set(cookie.name, cookie.value);
    }
    return {
      status: response ? response.status() : 200,
      body,
      contentType: 'text/html; charset=utf-8',
      mode: 'browser',
    };
  } finally {
    await page.close();
  }
}

async function fetchUpstream(url, clientCookieHeader) {
  return scheduleUpstream(async () => {
    if (USE_BROWSER) {
      try {
        return await fetchWithBrowser(url, clientCookieHeader);
      } catch (error) {
        console.warn(`browser fetch failed, using HTTP: ${error.message}`);
      }
    }
    return fetchWithHttp(url, clientCookieHeader);
  });
}

// ---------------------------------------------------------------- cache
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

/** Cached upstream page for a Coles URL. */
async function getPage(targetUrl, clientCookieHeader) {
  const cached = cacheGet(targetUrl);
  if (cached) return { ...cached, cache: 'HIT' };

  const result = await fetchUpstream(targetUrl, clientCookieHeader);
  if (result.status >= 200 && result.status < 300 && !looksBlocked(result.body)) {
    cacheSet(targetUrl, {
      status: result.status,
      body: result.body,
      contentType: result.contentType,
    });
  }
  return {
    status: result.status,
    body: result.body,
    contentType: result.contentType,
    cache: 'MISS',
  };
}

// ---------------------------------------------------------------- server
const server = http.createServer(async (req, res) => {
  const incoming = new URL(req.url, `http://${req.headers.host}`);

  if (incoming.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
    return;
  }

  if (incoming.pathname === '/api/search') {
    const query = (incoming.searchParams.get('q') || '').trim();
    if (!query) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: 'missing q' }));
      return;
    }
    const target = `https://www.coles.com.au/search/products?q=${encodeURIComponent(query)}`;
    try {
      const page = await getPage(target, req.headers.cookie);
      const products = parseColesSearch(page.body);
      if (products === null) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: 'Could not read Coles page',
          blocked: looksBlocked(page.body),
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Cache': page.cache });
      res.end(JSON.stringify({ query, store: 'COLES', products }));
    } catch (error) {
      res.writeHead(502, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: error.message }));
    }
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

  try {
    const page = await getPage(target.toString(), req.headers.cookie);
    res.writeHead(page.status, {
      'Content-Type': page.contentType,
      'Cache-Control': 'no-store',
      'X-Cache': page.cache,
    });
    res.end(page.body);
  } catch (error) {
    res.writeHead(502, { 'Content-Type': 'text/plain' }).end(`upstream error: ${error.message}`);
  }
});

server.listen(PORT, () => {
  console.log(`grocery proxy listening on :${PORT} (browser mode: ${USE_BROWSER})`);
});
