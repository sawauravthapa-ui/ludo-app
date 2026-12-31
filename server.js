const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const BOT_MS = +process.env.BOT_MS || 900, AWAY_MS = +process.env.AWAY_MS || 20000;
const rooms = new Map();
const START = [0, 13, 26, 39], SAFE = [0, 8, 13, 21, 26, 34, 39, 47];

const id = n => crypto.randomBytes(n).toString('hex');
const clean = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);

function addPlayer(room, name, bot) {
  const seat = [0, 2, 1, 3].find(s => !room.players.some(p => p.seat === s));
  const p = { seat, name: clean(name, 16) || 'Player', key: id(12), bot, tokens: [-1, -1, -1, -1], streams: new Set(), lastChat: 0 };
  room.players.push(p);
  room.players.sort((a, b) => a.seat - b.seat);
  return p;
}
const view = room => ({
  code: room.code, started: room.started, turn: room.turn, die: room.die, rolled: room.rolled,
  movable: room.movable, winner: room.winner, log: room.log, host: room.host, chat: room.chat,
  players: room.players.map(p => ({ seat: p.seat, name: p.name, bot: p.bot, tokens: p.tokens, online: p.bot || p.streams.size > 0 }))
});
function push(room) {
  const data = `data: ${JSON.stringify(view(room))}\n\n`;
  room.players.forEach(p => p.streams.forEach(r => r.write(data)));
  room.touched = Date.now();
}
const current = room => room.players.find(p => p.seat === room.turn);

const canMove = (pos, die) => pos === -1 ? die === 6 : pos + die <= 56;

function nextTurn(room) {
  const seats = room.players.map(p => p.seat);
  room.turn = seats[(seats.indexOf(room.turn) + 1) % seats.length];
  room.rolled = false; room.movable = []; room.sixes = 0;
}
function roll(room) {
  const p = current(room);
  room.die = crypto.randomInt(1, 7);
  room.sixes = room.die === 6 ? room.sixes + 1 : 0;
  room.log = `${p.name} rolled ${room.die}`;
  if (room.sixes === 3) { room.log += '. Three sixes, turn lost'; return nextTurn(room); }
  room.movable = [0, 1, 2, 3].filter(i => canMove(p.tokens[i], room.die));
  if (room.movable.length) { room.rolled = true; return; }
  room.log += '. No move';
  if (room.die !== 6) nextTurn(room);
}
function move(room, i) {
  const p = current(room);
  const pos = p.tokens[i] === -1 ? 0 : p.tokens[i] + room.die;
  p.tokens[i] = pos;
  let bonus = room.die === 6;
  if (pos <= 50) {
    const square = (START[p.seat] + pos) % 52;
    if (!SAFE.includes(square)) {
      room.players.filter(o => o !== p).forEach(o => o.tokens.forEach((t, j) => {
        if (t >= 0 && t <= 50 && (START[o.seat] + t) % 52 === square) {
          o.tokens[j] = -1; bonus = true; room.log = `${p.name} captured ${o.name}!`;
        }
      }));
    }
  }
  if (pos === 56) { bonus = true; room.log = `${p.name} got a token home`; }
  room.rolled = false; room.movable = [];
  if (p.tokens.every(t => t === 56)) { room.winner = p.seat; room.log = `${p.name} wins!`; return; }
  if (!bonus) nextTurn(room);
}
// Plays for computer players, and for people who have been disconnected for a while.
function schedule(room) {
  clearTimeout(room.timer);
  if (!room.started || room.winner !== null) return;
  if (!room.players.some(p => p.streams.size)) return;   // nobody watching
  const p = current(room);
  if (!p.bot && p.streams.size) return;
  room.timer = setTimeout(() => {
    if (!room.rolled) roll(room);
    else move(room, room.movable.reduce((a, b) => p.tokens[b] > p.tokens[a] ? b : a));
    push(room); schedule(room);
  }, p.bot ? BOT_MS : AWAY_MS);
}

function action(room, p, b) {
  if (b.type === 'chat') {
    const text = clean(b.text, 200);
    if (!text || Date.now() - p.lastChat < 500) return;
    p.lastChat = Date.now();
    room.chat.push({ n: ++room.chatN, seat: p.seat, name: p.name, text });
    room.chat = room.chat.slice(-50);
    return push(room);
  }
  if (b.type === 'bot' && p.seat === room.host && !room.started && room.players.length < 4)
    addPlayer(room, 'Computer ' + room.players.length, true);
  else if (b.type === 'start' && p.seat === room.host && room.players.length > 1 && (!room.started || room.winner !== null)) {
    room.players.forEach(x => x.tokens = [-1, -1, -1, -1]);
    Object.assign(room, { started: true, winner: null, turn: room.players[0].seat, rolled: false, movable: [], die: 0, sixes: 0, log: 'Game on. Roll a 6 to leave home.' });
  } else if (room.started && room.winner === null && room.turn === p.seat) {
    if (b.type === 'roll' && !room.rolled) roll(room);
    else if (b.type === 'move' && room.rolled && room.movable.includes(b.token)) move(room, b.token);
    else return;
  } else return;
  push(room); schedule(room);
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.js': 'text/javascript', '.png': 'image/png' };
const FILES = ['index.html', 'manifest.json', 'sw.js', 'icon-192.png', 'icon-512.png'];
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/events') {
    const room = rooms.get(url.searchParams.get('room'));
    const p = room && room.players.find(x => x.key === url.searchParams.get('key'));
    if (!p) return json(res, 404, { error: 'Room not found' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    p.streams.add(res); push(room); schedule(room);
    const beat = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(beat); p.streams.delete(res); push(room); schedule(room); });
    return;
  }
  if (req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
    req.on('end', () => {
      let b; try { b = JSON.parse(body) || {}; } catch { return json(res, 400, { error: 'Bad request' }); }
      if (url.pathname === '/create') {
        if (rooms.size >= 500) return json(res, 503, { error: 'Server is full, try later' });
        const room = { code: id(3).toUpperCase(), players: [], chat: [], chatN: 0, started: false, turn: 0, die: 0, rolled: false, movable: [], winner: null, host: 0, log: 'Invite your friends', sixes: 0, touched: Date.now() };
        rooms.set(room.code, room);
        const p = addPlayer(room, b.name);
        return json(res, 200, { room: room.code, key: p.key, seat: p.seat });
      }
      const room = rooms.get(String(b.room || '').toUpperCase());
      if (!room) return json(res, 404, { error: 'Room not found. Ask your friend for a new link.' });
      if (url.pathname === '/join') {
        if (room.started) return json(res, 409, { error: 'That game has already started' });
        if (room.players.length >= 4) return json(res, 409, { error: 'That room is full' });
        const p = addPlayer(room, b.name); push(room);
        return json(res, 200, { room: room.code, key: p.key, seat: p.seat });
      }
      const p = room.players.find(x => x.key === b.key);
      if (url.pathname !== '/action' || !p) return json(res, 403, { error: 'Not allowed' });
      action(room, p, b); json(res, 200, { ok: true });
    });
    return;
  }
  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  if (!FILES.includes(file)) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] });
  fs.createReadStream(path.join(__dirname, file)).pipe(res);
}).listen(PORT, () => console.log('Ludo running on http://localhost:' + PORT));

setInterval(() => rooms.forEach((r, c) => {
  if (Date.now() - r.touched > 6 * 3600e3 && !r.players.some(p => p.streams.size)) rooms.delete(c);
}), 600e3).unref();
