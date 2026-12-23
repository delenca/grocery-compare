// Tiny allow-listed proxy for Grocery Compare.
// Deploy on Render (or any Node host) and paste the service URL into the app's
// Settings -> Coles proxy field. It only forwards requests to Coles hosts.
import http from 'node:http';

const PORT = process.env.PORT || 3000;
const ALLOWED_HOSTS = new Set(['www.coles.com.au', 'coles.com.au']);
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0.0.0 Safari/537.36';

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

  try {
    const upstream = await fetch(target.toString(), {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-AU,en;q=0.9',
        Referer: 'https://www.coles.com.au/',
      },
      redirect: 'follow',
    });
    const body = await upstream.text();
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch (error) {
    res.writeHead(502, { 'Content-Type': 'text/plain' }).end(`upstream error: ${error.message}`);
  }
});

server.listen(PORT, () => {
  console.log(`grocery proxy listening on :${PORT}`);
});
