// Hidden Number: the server picks the number and draws the static.
// The browser only ever receives black-and-white frames.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const W = 160, H = 100, FRAMES = 100;
const NOISE = Number(process.env.NOISE ?? 0.10);   // 0 = clean, 0.6 = very hard
const ROUND_LIFE_MS = 60_000;

const FONT = {
  0:'01110 10001 10011 10101 11001 10001 01110', 1:'00100 01100 00100 00100 00100 00100 01110',
  2:'01110 10001 00001 00010 00100 01000 11111', 3:'11110 00001 00001 01110 00001 00001 11110',
  4:'00010 00110 01010 10010 11111 00010 00010', 5:'11111 10000 11110 00001 00001 10001 01110',
  6:'00110 01000 10000 11110 10001 10001 01110', 7:'11111 00001 00010 00100 01000 01000 01000',
  8:'01110 10001 10001 01110 10001 10001 01110', 9:'01110 10001 10001 01111 00001 00010 01100',
};

const rounds = new Map();   // id -> { answer, expires }
const hits = new Map();     // visitor -> request times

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
  for (const [k, t] of hits) if (!t.some(x => now - x < 60_000)) hits.delete(k);
}, 30_000).unref();

const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};

http.createServer((req, res) => {
  const visitor = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();

  if (req.method === 'GET' && req.url === '/') {
    return send(res, 200, fs.readFileSync(path.join(__dirname, 'index.html')), 'text/html; charset=utf-8');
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
    let body = '';
    req.on('data', d => { body += d; if (body.length > 500) req.destroy(); });
    req.on('end', () => {
      let data;
      try { data = JSON.parse(body) || {}; } catch { return send(res, 400, { error: 'Bad request' }); }
      const round = rounds.get(data.id);
      rounds.delete(data.id);                        // one guess per round
      if (!round || round.expires < Date.now()) return send(res, 410, { error: 'That round is over. Start a new one.' });
      send(res, 200, { correct: String(data.guess) === round.answer, answer: round.answer });
    });
    return;
  }

  send(res, 404, { error: 'Not found' });
}).listen(process.env.PORT || 3000, '0.0.0.0', () => console.log('Hidden Number is running'));
