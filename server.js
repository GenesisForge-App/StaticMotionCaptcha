// Hidden Number: the server picks the number and draws the static.
// The browser only ever receives black-and-white frames.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const W = 160, H = 100, FRAMES = 100;
const NOISE = Number(process.env.NOISE ?? 0.10);   // 0 = clean, 0.6 = very hard
const ROUND_LIFE_MS = 120_000;
const PASS_LIFE_MS = 15 * 60_000;   // time to send the form after solving
const FORWARD_URL = process.env.FORWARD_URL || '';   // where checked messages go
const ALLOWED = (process.env.ALLOWED_ORIGINS || 'https://genesisforge.app,https://www.genesisforge.app')
  .split(',').map(o => o.trim().replace(/\/$/, ''));

const FONT = {
  0:'01110 10001 10011 10101 11001 10001 01110', 1:'00100 01100 00100 00100 00100 00100 01110',
  2:'01110 10001 00001 00010 00100 01000 11111', 3:'11110 00001 00001 01110 00001 00001 11110',
  4:'00010 00110 01010 10010 11111 00010 00010', 5:'11111 10000 11110 00001 00001 10001 01110',
  6:'00110 01000 10000 11110 10001 10001 01110', 7:'11111 00001 00010 00100 01000 01000 01000',
  8:'01110 10001 10001 01110 10001 10001 01110', 9:'01110 10001 10001 01111 00001 00010 01100',
};

const rounds = new Map();   // id -> { answer, expires }
const hits = new Map();     // visitor -> request times
const passes = new Map();   // proof of a solved puzzle -> expiry

function makeMask(answer) {
  const mask = new Uint8Array(W * H);
  const s = 9 + crypto.randomInt(3);                 // size varies each round
  const left = crypto.randomInt(4, W - s * 11 - 4);  // so does position
  const top = crypto.randomInt(4, H - s * 7 - 4);
  [...answer].forEach((digit, n) => {
    FONT[digit].split(' ').forEach((row, r) => {
      [...row].forEach((on, c) => {
        if (on !== '1') return;
        for (let y = 0; y < s; y++)
          for (let x = 0; x < s; x++)
            mask[(top + r * s + y) * W + left + n * s * 6 + c * s + x] = 1;
      });
    });
  });
  return mask;
}

const noiseSheet = () => Uint8Array.from(crypto.randomBytes(W * H), v => v & 1);

// Inside the number the static slides right; outside it slides left.
function makeFrames(answer) {
  const mask = makeMask(answer), a = noiseSheet(), b = noiseSheet();
  const out = Buffer.alloc(FRAMES * W * H / 8);
  for (let f = 0; f < FRAMES; f++) {
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const k = y * W + x;
        let v = mask[k] ? a[y * W + ((x - f) % W + W) % W] : b[y * W + (x + f) % W];
        if (Math.random() < NOISE) v = Math.random() < 0.5 ? 0 : 1;
        if (v) { const bit = f * W * H + k; out[bit >> 3] |= 1 << (bit & 7); }
      }
    }
  }
  return out;
}

function tooMany(key, limit) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter(t => now - t < 60_000);
  if (recent.length >= limit) { hits.set(key, recent); return true; }
  recent.push(now); hits.set(key, recent);
  return false;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, r] of rounds) if (r.expires < now) rounds.delete(id);
  for (const [p, expires] of passes) if (expires < now) passes.delete(p);
  for (const [k, t] of hits) if (!t.some(x => now - x < 60_000)) hits.delete(k);
}, 30_000).unref();

const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};

// Reads a small JSON request body, then calls done(data).
function readJson(req, res, limit, done) {
  let body = '';
  req.on('data', d => { body += d; if (body.length > limit) req.destroy(); });
  req.on('end', () => {
    let data;
    try { data = JSON.parse(body) || {}; } catch { return send(res, 400, { error: 'Bad request' }); }
    done(data);
  });
}

async function deliver(message) {
  if (!FORWARD_URL) { console.log('Contact message (FORWARD_URL not set):', JSON.stringify(message)); return false; }
  const r = await fetch(FORWARD_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw new Error('Forwarding failed with status ' + r.status);
  return true;
}

http.createServer((req, res) => {
  const visitor = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();

  // Let your own website talk to this server.
  if (ALLOWED.includes(req.headers.origin)) {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type' });
    return res.end();
  }

  if (req.method === 'GET' && req.url === '/') {
    return send(res, 200, fs.readFileSync(path.join(__dirname, 'index.html')), 'text/html; charset=utf-8');
  }

  if (req.method === 'GET' && req.url.split('?')[0] === '/embed') {
    return send(res, 200, fs.readFileSync(path.join(__dirname, 'embed.html')), 'text/html; charset=utf-8');
  }

  // Other websites' servers call this to confirm a visitor solved the puzzle. Each pass works once.
  if (req.method === 'POST' && req.url === '/api/verify') {
    return readJson(req, res, 500, data => {
      const expires = passes.get(data.pass);
      passes.delete(data.pass);
      send(res, 200, { success: Boolean(expires && expires > Date.now()) });
    });
  }

  if (req.method === 'POST' && req.url === '/api/round') {
    // Per-visitor limit, plus an overall one to protect the monthly data allowance.
    if (tooMany(visitor, 10) || tooMany('everyone', 60)) return send(res, 429, { error: 'Too many rounds. Wait a minute.' });
    const answer = String(crypto.randomInt(10, 100));
    const id = crypto.randomUUID();
    rounds.set(id, { answer, expires: Date.now() + ROUND_LIFE_MS });
    return send(res, 200, { id, w: W, h: H, count: FRAMES, frames: makeFrames(answer).toString('base64') });
  }

  if (req.method === 'POST' && req.url === '/api/guess') {
    return readJson(req, res, 500, data => {
      const round = rounds.get(data.id);
      rounds.delete(data.id);                        // one guess per round
      if (!round || round.expires < Date.now()) return send(res, 410, { error: 'That round is over. Start a new one.' });
      const correct = String(data.guess) === round.answer;
      let pass;
      if (correct) { pass = crypto.randomUUID(); passes.set(pass, Date.now() + PASS_LIFE_MS); }
      send(res, 200, { correct, answer: round.answer, pass });
    });
  }

  if (req.method === 'POST' && req.url === '/api/contact') {
    if (tooMany('contact:' + visitor, 5) || tooMany('contact:everyone', 20)) return send(res, 429, { error: 'Too many messages. Wait a minute.' });
    return readJson(req, res, 20_000, async data => {
      const expires = passes.get(data.pass);
      if (!expires || expires < Date.now()) return send(res, 403, { error: 'Please solve the puzzle again.' });
      const text = (v, max) => String(v || '').trim().slice(0, max);
      const message = {
        name: text(data.name, 100), email: text(data.email, 200), teamSize: text(data.teamSize, 50),
        topic: text(data.topic, 100), message: text(data.message, 4000),
      };
      if (!message.name || !/^\S+@\S+\.\S+$/.test(message.email) || !message.message)
        return send(res, 400, { error: 'Please fill in your name, a valid email and a message.' });
      passes.delete(data.pass);                      // one message per solved puzzle
      if (text(data.website_url, 100)) return send(res, 200, { delivered: true });   // hidden trap field: a bot
      try {
        send(res, 200, { delivered: await deliver(message) });
      } catch (e) {
        console.error(e.message);
        passes.set(data.pass, expires);              // let them try sending again
        send(res, 502, { error: 'Could not send right now. Please try again shortly.' });
      }
    });
  }

  send(res, 404, { error: 'Not found' });
}).listen(process.env.PORT || 3000, '0.0.0.0', () => console.log('Hidden Number is running'));
