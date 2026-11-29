'use strict';
/**
 * 骰子与牌局 · 双人连线对局版 —— 服务器
 * - HTTP: 静态 serving public/index.html（端口 process.env.PORT || 3000）
 * - WebSocket: 房间 + 对局，服务器全权裁决（发牌、掷骰、换牌、牌型判定、计分）
 * - 牌型判定与每日牌堆种子逻辑复用自单机版
 *   ~/workspace/twitter-ai-sites/2026-11-29/dice-and-decks-clone.html
 */
var http = require('http');
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var WebSocket = require('ws');

var PORT = parseInt(process.env.PORT || '3000', 10);
var ROUND_END_DELAY_MS = parseInt(process.env.ROUND_END_DELAY_MS || '5000', 10);
var ROOM_KEEP_MS = 10 * 60 * 1000; // 断线后房间保留 10 分钟
var TOTAL_ROUNDS = 10;

// ---------- 牌型判定与每日牌堆（复用单机版逻辑） ----------
var SUITS = ['♠', '♥', '♦', '♣'];

function todayKey() {
  var d = new Date();
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}
function hashStr(s) {
  var h = 2166136261;
  for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// 每日牌堆：同一天、同一份种子，所有人洗出的牌序相同
function buildDailyDeck() {
  var rng = mulberry32(hashStr('dice-decks-' + todayKey()));
  var deck = [];
  for (var s = 0; s < 4; s++) {
    for (var r = 2; r <= 14; r++) deck.push({ r: r, s: SUITS[s] });
  }
  for (var i = deck.length - 1; i > 0; i--) {
    var j = Math.floor(rng() * (i + 1));
    var t = deck[i]; deck[i] = deck[j]; deck[j] = t;
  }
  return { deck: deck, rng: rng };
}

function evaluateHand(hand) {
  var ranks = [], i;
  for (i = 0; i < hand.length; i++) ranks.push(hand[i].r);
  ranks.sort(function (a, b) { return b - a; });
  var flush = true;
  for (i = 1; i < hand.length; i++) { if (hand[i].s !== hand[0].s) flush = false; }
  var distinct = [];
  for (i = 0; i < ranks.length; i++) { if (distinct.indexOf(ranks[i]) === -1) distinct.push(ranks[i]); }
  var straight = false, straightHigh = 0;
  if (distinct.length === 5) {
    if (distinct[0] - distinct[4] === 4) { straight = true; straightHigh = distinct[0]; }
    else if (distinct[0] === 14 && distinct[1] === 5 && distinct[2] === 4 && distinct[3] === 3 && distinct[4] === 2) {
      straight = true; straightHigh = 5; // A-2-3-4-5 wheel
    }
  }
  var counts = {};
  for (i = 0; i < ranks.length; i++) counts[ranks[i]] = (counts[ranks[i]] || 0) + 1;
  var groups = [];
  for (var k in counts) groups.push(counts[k]);
  groups.sort(function (a, b) { return b - a; });

  if (flush && straight && straightHigh === 14) return { name: '皇家同花顺', points: 500 };
  if (flush && straight) return { name: '同花顺', points: 300 };
  if (groups[0] === 4) return { name: '四条', points: 200 };
  if (groups[0] === 3 && groups[1] === 2) return { name: '葫芦', points: 120 };
  if (flush) return { name: '同花', points: 90 };
  if (straight) return { name: '顺子', points: 75 };
  if (groups[0] === 3) return { name: '三条', points: 50 };
  if (groups[0] === 2 && groups[1] === 2) return { name: '两对', points: 25 };
  if (groups[0] === 2) return { name: '一对', points: 10 };
  return { name: '高牌', points: 0 };
}

// ---------- 房间与对局 ----------
var rooms = new Map();
var CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 去掉易混淆的 0/O/1/I/L

function newRoomCode() {
  var code;
  do {
    code = '';
    for (var i = 0; i < 4; i++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  } while (rooms.has(code));
  return code;
}
function newToken() { return crypto.randomBytes(8).toString('hex'); }
function cleanName(n) {
  if (typeof n !== 'string') return null;
  var t = n.trim().slice(0, 12);
  return t.length > 0 ? t : null;
}
function defaultName() { return '访客' + String(1000 + Math.floor(Math.random() * 9000)); }

// 每个玩家一份自己的牌堆副本：发牌按固定位置取（两人每局同手牌），
// 换牌从牌尾另取（两人换牌互不影响），用完重洗（rng 续跑）。
function newPlayerDeck() {
  var d = buildDailyDeck();
  return { deck: d.deck, rng: d.rng, dealIdx: 0, redrawPile: d.deck.slice().reverse() };
}
function dealHand(pd) {
  var hand = pd.deck.slice(pd.dealIdx, pd.dealIdx + 5);
  pd.dealIdx += 5;
  return hand;
}
function redrawCards(pd, hand, n) {
  var out = [];
  while (out.length < n) {
    if (pd.redrawPile.length === 0) {
      // 极端情况：重洗一份新牌堆（rng 续跑，牌序与之前不同）
      var fresh = [];
      for (var s = 0; s < 4; s++) {
        for (var r = 2; r <= 14; r++) fresh.push({ r: r, s: SUITS[s] });
      }
      for (var i = fresh.length - 1; i > 0; i--) {
        var j = Math.floor(pd.rng() * (i + 1));
        var t = fresh[i]; fresh[i] = fresh[j]; fresh[j] = t;
      }
      pd.redrawPile = fresh.reverse();
    }
    var c = pd.redrawPile.pop();
    var inHand = false;
    for (var k = 0; k < hand.length; k++) {
      if (hand[k].r === c.r && hand[k].s === c.s) { inHand = true; break; }
    }
    if (!inHand) out.push(c); // 跳过手里已有的牌，避免一手出现重牌
  }
  return out;
}

function newPlayer(seat, name) {
  return {
    seat: seat, name: name, token: newToken(), ws: null, connected: false,
    deckState: newPlayerDeck(),
    hand: [], die: 0, rolled: false, swapsLeft: 0, locked: false,
    total: 0, roundScore: 0, handName: '', bestHandName: '', bestHandPoints: 0
  };
}
function newRoom(code) {
  return {
    code: code, createdAt: Date.now(), lastActivity: Date.now(),
    players: [null, null],
    round: 0, phase: 'waiting', // waiting | active | roundEnd | over
    history: [], // {round, results:[{seat,hand,handName,die,roundScore}], winner}
    timer: null
  };
}
function roomTouch(room) { room.lastActivity = Date.now(); }
function otherSeat(seat) { return seat === 0 ? 1 : 0; }

function startRound(room) {
  room.round += 1;
  room.phase = 'active';
  room.players.forEach(function (p) {
    if (!p) return;
    p.hand = dealHand(p.deckState);
    p.die = 0; p.rolled = false; p.swapsLeft = 0; p.locked = false;
    p.roundScore = 0; p.handName = '';
  });
  roomTouch(room);
  broadcastState(room);
}

function evaluateRound(room) {
  room.phase = 'roundEnd';
  var results = room.players.map(function (p) {
    var res = evaluateHand(p.hand);
    var pts = res.points + (p.die === 6 ? 10 : 0);
    p.roundScore = pts;
    p.handName = res.name;
    p.total += pts;
    if (pts > p.bestHandPoints) { p.bestHandPoints = pts; p.bestHandName = res.name; }
    return { seat: p.seat, hand: p.hand.slice(), handName: res.name, die: p.die, roundScore: pts };
  });
  var winner = null;
  if (results[0].roundScore > results[1].roundScore) winner = 0;
  else if (results[1].roundScore > results[0].roundScore) winner = 1;
  var entry = { round: room.round, results: results, winner: winner };
  room.history.push(entry);
  roomTouch(room);
  sendToRoom(room, { type: 'roundResult', round: room.round, results: results, winner: winner, totals: [room.players[0].total, room.players[1].total] });
  broadcastState(room);
  if (room.round >= TOTAL_ROUNDS) {
    room.phase = 'over';
    var w = null;
    if (room.players[0].total > room.players[1].total) w = 0;
    else if (room.players[1].total > room.players[0].total) w = 1;
    sendToRoom(room, {
      type: 'gameOver', winner: w,
      totals: [room.players[0].total, room.players[1].total],
      bestHands: [
        { name: room.players[0].bestHandName, points: room.players[0].bestHandPoints },
        { name: room.players[1].bestHandName, points: room.players[1].bestHandPoints }
      ]
    });
    broadcastState(room);
    return;
  }
  room.timer = setTimeout(function () {
    room.timer = null;
    if (room.phase === 'roundEnd') startRound(room);
  }, ROUND_END_DELAY_MS);
}

function resetGame(room) {
  if (room.timer) { clearTimeout(room.timer); room.timer = null; }
  room.round = 0;
  room.history = [];
  room.phase = 'waiting';
  room.players.forEach(function (p) {
    if (!p) return;
    p.deckState = newPlayerDeck();
    p.hand = []; p.die = 0; p.rolled = false; p.swapsLeft = 0; p.locked = false;
    p.total = 0; p.roundScore = 0; p.handName = ''; p.bestHandName = ''; p.bestHandPoints = 0;
  });
  roomTouch(room);
  if (room.players[0] && room.players[1]) startRound(room);
  else broadcastState(room);
}

// ---------- 消息发送 ----------
function send(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch (e) { /* 忽略发送失败 */ }
  }
}
function sendToRoom(room, obj) {
  room.players.forEach(function (p) { if (p) send(p.ws, obj); });
}
// 每人只看到自己的手牌，对手的手牌在结算前保密
function stateFor(room, seat) {
  var me = room.players[seat];
  var opp = room.players[otherSeat(seat)];
  function pub(p, hideHand) {
    if (!p) return null;
    return {
      seat: p.seat, name: p.name, connected: p.connected,
      total: p.total, die: p.die, rolled: p.rolled, swapsLeft: p.swapsLeft,
      locked: p.locked, roundScore: p.roundScore, handName: p.handName,
      handCount: p.hand.length,
      hand: hideHand ? null : p.hand.slice()
    };
  }
  return {
    type: 'state', room: room.code, round: room.round, phase: room.phase,
    dateKey: todayKey(),
    you: me ? pub(me, false) : null,
    opponent: opp ? pub(opp, room.phase !== 'roundEnd' && room.phase !== 'over') : null,
    history: room.history
  };
}
function broadcastState(room) {
  room.players.forEach(function (p) {
    if (p && p.ws) send(p.ws, stateFor(room, p.seat));
  });
}
function sendError(ws, message) { send(ws, { type: 'error', message: message }); }

// ---------- HTTP 静态服务 ----------
var PUBLIC_DIR = path.join(__dirname, 'public');
var server = http.createServer(function (req, res) {
  var urlPath = req.url.split('?')[0];
  if (urlPath === '/' || urlPath === '/index.html') {
    fs.readFile(path.join(PUBLIC_DIR, 'index.html'), function (err, data) {
      if (err) { res.writeHead(500); res.end('server error'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
  } else {
    res.writeHead(404); res.end('not found');
  }
});

// ---------- WebSocket ----------
var wss = new WebSocket.Server({ server: server });

wss.on('connection', function (ws) {
  ws._room = null;
  ws._seat = null;

  ws.on('message', function (raw) {
    var msg;
    try { msg = JSON.parse(raw); } catch (e) { sendError(ws, '消息格式错误'); return; }
    if (!msg || typeof msg.type !== 'string') { sendError(ws, '消息格式错误'); return; }

    if (msg.type === 'create') {
      var code = newRoomCode();
      var room = newRoom(code);
      rooms.set(code, room);
      var name = cleanName(msg.name) || defaultName();
      var p0 = newPlayer(0, name);
      p0.ws = ws; p0.connected = true;
      room.players[0] = p0;
      ws._room = room; ws._seat = 0;
      roomTouch(room);
      send(ws, { type: 'joined', room: code, seat: 0, token: p0.token, name: name });
      broadcastState(room);
      return;
    }

    if (msg.type === 'join') {
      if (typeof msg.room !== 'string') { sendError(ws, '房间号无效'); return; }
      var jroom = rooms.get(msg.room.toUpperCase());
      if (!jroom) { sendError(ws, '房间不存在或已过期'); return; }
      // 凭 token 重连：回到原来的座位
      if (typeof msg.token === 'string') {
        for (var s = 0; s < 2; s++) {
          var sp = jroom.players[s];
          if (sp && sp.token === msg.token) {
            if (sp.ws && sp.ws !== ws && sp.ws.readyState === WebSocket.OPEN) sp.ws.close();
            sp.ws = ws; sp.connected = true;
            ws._room = jroom; ws._seat = s;
            roomTouch(jroom);
            send(ws, { type: 'joined', room: jroom.code, seat: s, token: sp.token, name: sp.name, rejoined: true });
            if (jroom.players[0] && jroom.players[1] && jroom.phase === 'waiting') startRound(jroom);
            else broadcastState(jroom);
            return;
          }
        }
      }
      var empty = jroom.players[0] ? (jroom.players[1] ? -1 : 1) : 0;
      if (empty === -1) { sendError(ws, '房间已满'); return; }
      var jname = cleanName(msg.name) || defaultName();
      var jp = newPlayer(empty, jname);
      jp.ws = ws; jp.connected = true;
      jroom.players[empty] = jp;
      ws._room = jroom; ws._seat = empty;
      roomTouch(jroom);
      send(ws, { type: 'joined', room: jroom.code, seat: empty, token: jp.token, name: jname });
      if (jroom.players[0] && jroom.players[1] && jroom.phase === 'waiting') startRound(jroom);
      else broadcastState(jroom);
      return;
    }

    // 以下操作都需要已在房间里
    var room = ws._room;
    var seat = ws._seat;
    if (!room || seat === null || seat === undefined || !room.players[seat]) {
      sendError(ws, '请先创建或加入房间'); return;
    }
    var me = room.players[seat];
    if (me.ws !== ws) { sendError(ws, '连接已失效，请重新加入'); return; }
    roomTouch(room);

    if (msg.type === 'roll') {
      if (room.phase !== 'active') { sendError(ws, '现在不能掷骰'); return; }
      if (me.rolled) { sendError(ws, '这局已经掷过骰了'); return; }
      me.die = 1 + Math.floor(Math.random() * 6);
      me.rolled = true;
      me.swapsLeft = Math.min(me.die, 5);
      send(ws, { type: 'rolled', die: me.die, swapsLeft: me.swapsLeft });
      broadcastState(room);
      return;
    }

    if (msg.type === 'discard') {
      if (room.phase !== 'active') { sendError(ws, '现在不能换牌'); return; }
      if (!me.rolled) { sendError(ws, '请先掷骰'); return; }
      if (me.locked) { sendError(ws, '你已锁定，不能再换牌'); return; }
      if (!Array.isArray(msg.indices)) { sendError(ws, '换牌数据无效'); return; }
      var idx = msg.indices;
      if (idx.length === 0 || idx.length > me.swapsLeft) { sendError(ws, '换牌张数不对'); return; }
      var seen = {};
      for (var i = 0; i < idx.length; i++) {
        if (typeof idx[i] !== 'number' || idx[i] < 0 || idx[i] > 4 || Math.floor(idx[i]) !== idx[i] || seen[idx[i]]) {
          sendError(ws, '换牌位置无效'); return;
        }
        seen[idx[i]] = true;
      }
      var fresh = redrawCards(me.deckState, me.hand, idx.length);
      idx.slice().sort(function (a, b) { return a - b; }).forEach(function (pos, k) {
        me.hand[pos] = fresh[k];
      });
      me.swapsLeft -= idx.length;
      send(ws, { type: 'redrawn', hand: me.hand.slice(), swapsLeft: me.swapsLeft });
      broadcastState(room);
      return;
    }

    if (msg.type === 'lock') {
      if (room.phase !== 'active') { sendError(ws, '现在不能锁定'); return; }
      if (me.locked) { sendError(ws, '你已经锁定了'); return; }
      me.locked = true;
      send(ws, { type: 'locked' });
      broadcastState(room);
      var opp = room.players[otherSeat(seat)];
      if (opp && opp.locked) evaluateRound(room);
      return;
    }

    if (msg.type === 'rematch') {
      if (room.phase !== 'over') { sendError(ws, '本局还没打完'); return; }
      resetGame(room);
      sendToRoom(room, { type: 'rematch', round: room.round });
      return;
    }

    sendError(ws, '未知操作');
  });

  ws.on('close', function () {
    var room = ws._room;
    if (!room) return;
    var p = room.players[ws._seat];
    if (p && p.ws === ws) {
      p.ws = null;
      p.connected = false;
      roomTouch(room);
      broadcastState(room);
    }
  });
  ws.on('error', function () { /* 连接错误按断线处理 */ });
});

// ---------- 房间回收：无人连接超过 10 分钟则删除 ----------
setInterval(function () {
  var now = Date.now();
  rooms.forEach(function (room, code) {
    var anyone = room.players.some(function (p) { return p && p.connected; });
    if (!anyone && now - room.lastActivity > ROOM_KEEP_MS) {
      if (room.timer) clearTimeout(room.timer);
      rooms.delete(code);
    }
  });
}, 60 * 1000);

server.listen(PORT, function () {
  console.log('dice-decks-online listening on port ' + PORT);
});
