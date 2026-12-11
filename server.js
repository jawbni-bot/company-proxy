// شركة المساعدين — proxy صغير لـ Gemini
// المفتاح كيبقى فـ environment variable (GEMINI_KEY) وماشي فالكود.
const http = require('http');
const https = require('https');

const KEY = process.env.GEMINI_KEY || '';
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || 'https://jawbni-bot.github.io';
const PER_IP_HOUR = parseInt(process.env.PER_IP_HOUR || '150', 10);
const GLOBAL_DAY = parseInt(process.env.GLOBAL_DAY || '600', 10);
const MAX_BODY = 200 * 1024;

const hits = new Map();
let dayCount = 0;
let dayStamp = new Date().toISOString().slice(0, 10);

function corsHeaders(res, origin) {
  const ok = origin && (origin === ALLOWED_ORIGIN || origin === ALLOWED_ORIGIN.replace('https://', 'https://www.'));
  if (ok) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST,GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Max-Age', '600');
  return ok;
}

function ipOf(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function rateOk(ip) {
  const now = Date.now();
  const stamp = new Date(now).toISOString().slice(0, 10);
  if (stamp !== dayStamp) { dayStamp = stamp; dayCount = 0; }
  if (dayCount >= GLOBAL_DAY) return { ok: false, reason: 'global' };
  const list = (hits.get(ip) || []).filter((t) => now - t < 3600 * 1000);
  if (list.length >= PER_IP_HOUR) { hits.set(ip, list); return { ok: false, reason: 'ip' }; }
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  dayCount += 1;
  return { ok: true };
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const origin = req.headers.origin;
  const allowed = corsHeaders(res, origin);

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }
  if (req.method !== 'POST' || !req.url.startsWith('/gen')) { send(res, 404, { error: 'not found' }); return; }
  if (!allowed) { send(res, 403, { error: 'origin not allowed' }); return; }
  if (!KEY) { send(res, 500, { error: 'server has no key configured' }); return; }

  const model = (req.url.split('model=')[1] || '').split('&')[0];
  if (!/^[a-z0-9.\-]+$/i.test(model)) { send(res, 400, { error: 'bad model' }); return; }

  const ip = ipOf(req);
  const gate = rateOk(ip);
  if (!gate.ok) {
    send(res, 429, { error: gate.reason === 'global' ? 'daily cap reached' : 'too many requests from this address', proxyLimit: true });
    return;
  }

  let size = 0;
  const chunks = [];
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BODY) { req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    let parsed;
    try { parsed = JSON.parse(body); } catch (e) { send(res, 400, { error: 'bad json' }); return; }
    delete parsed.key;
    const payload = JSON.stringify(parsed);

    const upstream = https.request({
      hostname: 'generativelanguage.googleapis.com',
      path: '/v1beta/models/' + model + ':generateContent',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'x-goog-api-key': KEY
      },
      timeout: 90000
    }, (up) => {
      const out = [];
      up.on('data', (d) => out.push(d));
      up.on('end', () => {
        const text = Buffer.concat(out).toString('utf8');
        res.writeHead(up.statusCode || 502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(text);
      });
    });
    upstream.on('timeout', () => { upstream.destroy(new Error('timeout')); });
    upstream.on('error', (e) => { send(res, 502, { error: 'upstream: ' + e.message }); });
    upstream.write(payload);
    upstream.end();
  });
});

const port = process.env.PORT || 10000;
server.listen(port, () => console.log('listening on ' + port));
