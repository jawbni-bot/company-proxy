// شركة المساعدين — proxy صغير لـ Gemini
// المفتاح كيبقى فـ environment variable (GEMINI_KEY) وماشي فالكود.
const http = require('http');
const https = require('https');

const KEY = process.env.GEMINI_KEY || '';
const OR_KEY = process.env.OPENROUTER_KEY || '';
const GROQ_KEY = process.env.GROQ_KEY || '';
const OR_MODELS = ['google/gemma-4-31b-it:free', 'nvidia/nemotron-3-ultra-550b-a55b:free', 'nvidia/nemotron-3.5-lightning:free'];
const GROQ_MODELS = ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b'];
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

function toOpenAI(parsed) {
  var msgs = [];
  if (parsed.systemInstruction && parsed.systemInstruction.parts) {
    msgs.push({ role: 'system', content: parsed.systemInstruction.parts.map(function (x) { return x.text || ''; }).join('\n') });
  }
  var hasImage = typeof parsed.image === 'string' && parsed.image.indexOf('data:image/') === 0;
  (parsed.contents || []).forEach(function (c, idx) {
    var text = (c.parts || []).map(function (x) { return x.text || ''; }).join('\n');
    var isLastUser = c.role !== 'model' && idx === (parsed.contents || []).length - 1;
    if (hasImage && isLastUser) {
      msgs.push({ role: 'user', content: [{ type: 'text', text: text }, { type: 'image_url', image_url: { url: parsed.image } }] });
    } else {
      msgs.push({ role: c.role === 'model' ? 'assistant' : 'user', content: text });
    }
  });
  var maxTokens = (parsed.generationConfig && parsed.generationConfig.maxOutputTokens) || 800;
  return { messages: msgs, max_tokens: maxTokens };
}

function toGemini(text) {
  return JSON.stringify({ candidates: [{ content: { parts: [{ text: text }] }, finishReason: 'STOP' }] });
}

function openaiCall(hostname, path, key, model, parsed, cb) {
  var conv = toOpenAI(parsed);
  var payload = JSON.stringify({ model: model, messages: conv.messages, max_tokens: conv.max_tokens });
  var req2 = https.request({
    hostname: hostname, path: path, method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'Authorization': 'Bearer ' + key },
    timeout: 60000
  }, function (up) {
    var out = [];
    up.on('data', function (d) { out.push(d); });
    up.on('end', function () {
      var raw = Buffer.concat(out).toString('utf8');
      var status = up.statusCode || 502;
      if (status !== 200) { cb(status, null); return; }
      try {
        var j = JSON.parse(raw);
        var txt = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
        if (!txt) { cb(502, null); return; }
        cb(200, toGemini(txt));
      } catch (e) { cb(502, null); }
    });
  });
  req2.on('timeout', function () { req2.destroy(new Error('timeout')); });
  req2.on('error', function () { cb(502, null); });
  req2.write(payload);
  req2.end();
}

function fallback(parsed, cb) {
  var ors = OR_MODELS.slice();
  var grs = GROQ_MODELS.slice();
  function tryOR() {
    if (!OR_KEY || !ors.length) { tryGroq(); return; }
    openaiCall('openrouter.ai', '/api/v1/chat/completions', OR_KEY, ors.shift(), parsed, function (st, body) {
      if (st === 200) { cb(200, body, 'openrouter'); return; }
      tryOR();
    });
  }
  function tryGroq() {
    if (!GROQ_KEY || !grs.length) { cb(503, JSON.stringify({ error: 'all providers busy' }), 'none'); return; }
    openaiCall('api.groq.com', '/openai/v1/chat/completions', GROQ_KEY, grs.shift(), parsed, function (st, body) {
      if (st === 200) { cb(200, body, 'groq'); return; }
      tryGroq();
    });
  }
  tryOR();
}

const server = http.createServer((req, res) => {
  const origin = req.headers.origin;
  const allowed = corsHeaders(res, origin);

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok gemini=' + (KEY ? '1' : '0') + ' openrouter=' + (OR_KEY ? '1' : '0') + ' groq=' + (GROQ_KEY ? '1' : '0'));
    return;
  }
  if (req.method === 'POST' && req.url.startsWith('/transcribe')) {
    if (!allowed) { send(res, 403, { error: 'origin not allowed' }); return; }
    if (!GROQ_KEY) { send(res, 503, { error: 'no transcription provider' }); return; }
    var gateT = rateOk(ipOf(req));
    if (!gateT.ok) { send(res, 429, { error: 'too many requests from this address', proxyLimit: true }); return; }
    var sizeT = 0, chunksT = [];
    req.on('data', function (c) { sizeT += c.length; if (sizeT > 8 * 1024 * 1024) { req.destroy(); return; } chunksT.push(c); });
    req.on('end', function () {
      var payload;
      try { payload = JSON.parse(Buffer.concat(chunksT).toString('utf8')); } catch (e) { send(res, 400, { error: 'bad json' }); return; }
      if (!payload.audio) { send(res, 400, { error: 'no audio' }); return; }
      var audioBuf = Buffer.from(payload.audio, 'base64');
      var mime = payload.mime || 'audio/webm';
      var ext = mime.indexOf('mp4') > -1 ? 'mp4' : (mime.indexOf('mpeg') > -1 ? 'mp3' : (mime.indexOf('wav') > -1 ? 'wav' : 'webm'));
      var boundary = '----csproxy' + Date.now();
      var pre = Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-large-v3-turbo\r\n--' + boundary + '\r\nContent-Disposition: form-data; name="language"\r\n\r\nar\r\n--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="voice.' + ext + '"\r\nContent-Type: ' + mime + '\r\n\r\n');
      var post = Buffer.from('\r\n--' + boundary + '--\r\n');
      var bodyBuf = Buffer.concat([pre, audioBuf, post]);
      var up = https.request({
        hostname: 'api.groq.com', path: '/openai/v1/audio/transcriptions', method: 'POST',
        headers: { 'Authorization': 'Bearer ' + GROQ_KEY, 'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': bodyBuf.length },
        timeout: 60000
      }, function (r2) {
        var out2 = [];
        r2.on('data', function (d) { out2.push(d); });
        r2.on('end', function () {
          var t2 = Buffer.concat(out2).toString('utf8');
          var code2 = r2.statusCode || 502;
          res.writeHead(code2, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(t2);
        });
      });
      up.on('timeout', function () { up.destroy(new Error('timeout')); });
      up.on('error', function () { send(res, 502, { error: 'transcription failed' }); });
      up.write(bodyBuf);
      up.end();
    });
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

    function geminiCall(done) {
      const gbody = JSON.parse(JSON.stringify(parsed));
      if (typeof gbody.image === 'string' && gbody.image.indexOf('data:image/') === 0 && gbody.contents && gbody.contents.length) {
        var mm = gbody.image.match(/^data:([^;]+);base64,(.*)$/);
        if (mm) {
          var last = gbody.contents[gbody.contents.length - 1];
          last.parts = (last.parts || []).concat([{ inline_data: { mime_type: mm[1], data: mm[2] } }]);
        }
      }
      delete gbody.image;
      const payload = JSON.stringify(gbody);
      const upstream = https.request({
        hostname: 'generativelanguage.googleapis.com',
        path: '/v1beta/models/' + model + ':generateContent',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'x-goog-api-key': KEY
        },
        timeout: 60000
      }, (up) => {
        const out = [];
        up.on('data', (d) => out.push(d));
        up.on('end', () => done(up.statusCode || 502, Buffer.concat(out).toString('utf8')));
      });
      upstream.on('timeout', () => { upstream.destroy(new Error('timeout')); });
      upstream.on('error', () => done(502, ''));
      upstream.write(payload);
      upstream.end();
    }

    function finish(st, bodyText, provider) {
      res.writeHead(st, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Provider': provider });
      res.end(bodyText);
    }

    function tryGemini() {
      if (!KEY) { tryOpenRouter(); return; }
      geminiCall((st, text) => {
        if (st === 200) { finish(200, text, 'gemini'); return; }
        tryOpenRouter();
      });
    }

    function tryOpenRouter() {
      if (!OR_KEY) { send(res, 503, { error: 'all providers busy' }); return; }
      fallback(parsed, (st, text, provider) => {
        if (st === 200) { finish(200, text, provider); return; }
        send(res, 503, { error: 'all providers busy' });
      });
    }

    if (GROQ_KEY) {
      fallback(parsed, (st, text, provider) => {
        if (st === 200) { finish(200, text, provider); return; }
        tryGemini();
      });
      return;
    }
    tryGemini();
  });
});

const port = process.env.PORT || 10000;
server.listen(port, () => console.log('listening on ' + port));
