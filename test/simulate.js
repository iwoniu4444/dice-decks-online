'use strict';
/**
 * 双人对局端到端模拟测试
 * 启动真实 server（PORT=3457，回合结算间隔 500ms），用两个真实 ws 客户端：
 * 建房、加入、打满 10 局、断线重连、结算、再来一局，全程断言。
 * 用法：npm test（需先 npm install）
 */
var spawn = require('child_process').spawn;
var path = require('path');
var WebSocket = require('ws');

var PORT = 3457;
var URL = 'ws://127.0.0.1:' + PORT;
var PROJECT = path.join(__dirname, '..');

var failures = [];
function check(name, cond, extra) {
  if (cond) console.log('PASS  ' + name);
  else {
    console.log('FAIL  ' + name + (extra ? ' :: ' + extra : ''));
    failures.push(name);
  }
}

// 独立的牌型判定（与服务器同一逻辑，用于交叉验证分数）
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
      straight = true; straightHigh = 5;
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
function handSig(hand) { return (hand || []).map(function (c) { return c.r + c.s; }).join(','); }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function makeClient(label) {
  var ws = new WebSocket(URL);
  var c = { label: label, ws: ws, queue: [], waiters: [] };
  ws.on('message', function (raw) {
    var msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    c.queue.push(msg);
    var idx = c.queue.length - 1;
    c.waiters = c.waiters.filter(function (w) {
      if (idx >= (w.from || 0) && w.pred(msg)) { clearTimeout(w.timer); w.resolve(msg); return false; }
      return true;
    });
  });
  ws.on('error', function () {});
  c.send = function (obj) { ws.send(JSON.stringify(obj)); };
  // mark() 返回当前消息队列长度；waitFor(pred, timeout, from) 只匹配 from 之后到达的消息
  c.mark = function () { return c.queue.length; };
  c.waitFor = function (pred, timeoutMs, from) {
    timeoutMs = timeoutMs || 10000;
    from = from || 0;
    for (var i = from; i < c.queue.length; i++) {
      if (pred(c.queue[i])) return Promise.resolve(c.queue[i]);
    }
    return new Promise(function (resolve, reject) {
      var w = { pred: pred, resolve: resolve, timer: null, from: from };
      w.timer = setTimeout(function () {
        c.waiters = c.waiters.filter(function (x) { return x !== w; });
        reject(new Error('timeout waiting for message (' + label + ')'));
      }, timeoutMs);
      c.waiters.push(w);
    });
  };
  c.lastState = function () {
    for (var i = c.queue.length - 1; i >= 0; i--) {
      if (c.queue[i].type === 'state') return c.queue[i];
    }
    return null;
  };
  c.open = new Promise(function (resolve, reject) {
    ws.on('open', resolve);
    ws.on('error', reject);
    setTimeout(function () { reject(new Error('connect timeout (' + label + ')')); }, 5000);
  });
  return c;
}

function startServer() {
  return new Promise(function (resolve, reject) {
    var child = spawn('node', ['server.js'], {
      cwd: PROJECT,
      env: Object.assign({}, process.env, { PORT: String(PORT), ROUND_END_DELAY_MS: '500' })
    });
    var out = '';
    var done = false;
    child.stdout.on('data', function (d) {
      out += d.toString();
      if (!done && out.indexOf('listening') !== -1) { done = true; resolve(child); }
    });
    child.stderr.on('data', function (d) { process.stderr.write('[server:err] ' + d); });
    child.on('error', reject);
    setTimeout(function () { if (!done) reject(new Error('server did not start: ' + out)); }, 8000);
  });
}

async function main() {
  var server = await startServer();
  console.log('server up on port ' + PORT);
  var A = null, B = null;
  try {
    A = makeClient('A');
    B = makeClient('B');
    await A.open;
    await B.open;

    // --- 建房与加入 ---
    A.send({ type: 'create', name: '小明' });
    var joinedA = await A.waitFor(function (m) { return m.type === 'joined'; });
    check('A 建房拿到 4 位房间号', /^[A-Z0-9]{4}$/.test(joinedA.room), joinedA.room);
    check('A 是 0 号座位', joinedA.seat === 0);
    var code = joinedA.room;
    var tokenA = joinedA.token;
    check('A 拿到 token', typeof tokenA === 'string' && tokenA.length >= 8);

    B.send({ type: 'join', room: code, name: '小红' });
    var joinedB = await B.waitFor(function (m) { return m.type === 'joined'; });
    check('B 加入同一房间', joinedB.room === code);
    check('B 是 1 号座位', joinedB.seat === 1);
    var tokenB = joinedB.token;

    // --- 第 1 局开局：两人手牌相同 ---
    var stA1 = await A.waitFor(function (m) { return m.type === 'state' && m.phase === 'active' && m.round === 1; });
    var stB1 = await B.waitFor(function (m) { return m.type === 'state' && m.phase === 'active' && m.round === 1; });
    check('第 1 局两人手牌相同（同一副牌）', handSig(stA1.you.hand) === handSig(stB1.you.hand),
      handSig(stA1.you.hand) + ' vs ' + handSig(stB1.you.hand));
    check('每人 5 张牌', stA1.you.hand.length === 5 && stB1.you.hand.length === 5);

    // --- 非法操作：没掷骰就换牌 ---
    B.send({ type: 'discard', indices: [0] });
    var errMsg = await B.waitFor(function (m) { return m.type === 'error'; });
    check('没掷骰就换牌被服务器拒绝', /掷骰/.test(errMsg.message), errMsg.message);

    var roundScores = { A: [], B: [] };
    var totals = { A: 0, B: 0 };

    for (var round = 1; round <= 10; round++) {
      // 等待本局 active 状态
      await A.waitFor(function (m) { return m.type === 'state' && m.phase === 'active' && m.round === round; });
      await B.waitFor(function (m) { return m.type === 'state' && m.phase === 'active' && m.round === round; });

      // 各自掷骰（用带局数限定的 state 断言，避免读到上一局的旧消息）
      A.send({ type: 'roll' });
      B.send({ type: 'roll' });
      var stRollA = await A.waitFor(function (m) { return m.type === 'state' && m.phase === 'active' && m.round === round && m.you.die > 0; });
      var stRollB = await B.waitFor(function (m) { return m.type === 'state' && m.phase === 'active' && m.round === round && m.you.die > 0; });
      var rollA = { die: stRollA.you.die };
      var rollB = { die: stRollB.you.die };
      check('第 ' + round + ' 局双方骰子 1-6', rollA.die >= 1 && rollA.die <= 6 && rollB.die >= 1 && rollB.die <= 6,
        'A=' + rollA.die + ' B=' + rollB.die);

      // 各换 min(骰子,2) 张牌；注意：骰子 6 点时可换数封顶为 5（与单机版一致）
      var nA = Math.min(rollA.die, 2);
      var nB = Math.min(rollB.die, 2);
      var swA = Math.min(rollA.die, 5), swB = Math.min(rollB.die, 5);
      var idxA = [], idxB = [], i;
      for (i = 0; i < nA; i++) idxA.push(i);
      for (i = 0; i < nB; i++) idxB.push(i);
      A.send({ type: 'discard', indices: idxA });
      B.send({ type: 'discard', indices: idxB });
      var postDiscardA = await A.waitFor(function (m) {
        return m.type === 'state' && m.phase === 'active' && m.round === round &&
          m.you.rolled && m.you.swapsLeft === swA - nA;
      });
      var postDiscardB = await B.waitFor(function (m) {
        return m.type === 'state' && m.phase === 'active' && m.round === round &&
          m.you.rolled && m.you.swapsLeft === swB - nB;
      });
      check('第 ' + round + ' 局换牌后剩余次数正确', postDiscardA.you.swapsLeft === swA - nA && postDiscardB.you.swapsLeft === swB - nB);

      // 第 3 局：B 在锁定前断线，用 token 重连，断言座位与手牌恢复
      if (round === 3) {
        var preHand = handSig(postDiscardB.you.hand);
        var preDie = postDiscardB.you.die;
        B.ws.close();
        await sleep(300);
        var B2 = makeClient('B-rejoin');
        await B2.open;
        B2.send({ type: 'join', room: code, name: '小红', token: tokenB });
        var rejoin = await B2.waitFor(function (m) { return m.type === 'joined'; });
        check('B 断线后凭 token 重连回 1 号座位', rejoin.seat === 1 && rejoin.rejoined === true);
        var reState = await B2.waitFor(function (m) { return m.type === 'state' && m.phase === 'active' && m.round === 3; });
        check('B 重连后手牌与断线前一致', handSig(reState.you.hand) === preHand, preHand + ' vs ' + handSig(reState.you.hand));
        check('B 重连后骰子与断线前一致', reState.you.die === preDie, String(preDie) + ' vs ' + String(reState.you.die));
        B = B2;
      }

      // 双方锁定
      A.send({ type: 'lock' });
      B.send({ type: 'lock' });
      var resA = await A.waitFor(function (m) { return m.type === 'roundResult' && m.round === round; });
      var resB = await B.waitFor(function (m) { return m.type === 'roundResult' && m.round === round; });
      check('第 ' + round + ' 局双方都收到 roundResult', !!resA && !!resB);

      // 独立验算分数
      var ra = resA.results[0], rb = resA.results[1];
      var expA = evaluateHand(ra.hand).points + (ra.die === 6 ? 10 : 0);
      var expB = evaluateHand(rb.hand).points + (rb.die === 6 ? 10 : 0);
      check('第 ' + round + ' 局 A 分数与独立验算一致 (' + ra.handName + ')', ra.roundScore === expA,
        'server=' + ra.roundScore + ' expected=' + expA);
      check('第 ' + round + ' 局 B 分数与独立验算一致 (' + rb.handName + ')', rb.roundScore === expB,
        'server=' + rb.roundScore + ' expected=' + expB);
      var expWinner = expA > expB ? 0 : (expB > expA ? 1 : null);
      check('第 ' + round + ' 局胜负判定正确', resA.winner === expWinner,
        'server=' + resA.winner + ' expected=' + expWinner);
      roundScores.A.push(expA);
      roundScores.B.push(expB);
      totals.A += expA;
      totals.B += expB;
    }

    // --- 终局 ---
    var overA = await A.waitFor(function (m) { return m.type === 'gameOver'; });
    var overB = await B.waitFor(function (m) { return m.type === 'gameOver'; });
    check('双方都收到 gameOver', !!overA && !!overB);
    check('总分 = 各局分数之和', overA.totals[0] === totals.A && overA.totals[1] === totals.B,
      JSON.stringify(overA.totals) + ' vs [' + totals.A + ',' + totals.B + ']');
    var expGameWinner = totals.A > totals.B ? 0 : (totals.B > totals.A ? 1 : null);
    check('总冠军判定正确', overA.winner === expGameWinner,
      'server=' + overA.winner + ' expected=' + expGameWinner);
    console.log('FINAL  A 总分 ' + totals.A + ' · B 总分 ' + totals.B + ' · 胜者 ' + (expGameWinner === null ? '平局' : (expGameWinner === 0 ? 'A' : 'B')));

    // --- 再来一局（用 mark 只匹配新消息，避免读到上一局第 1 局的旧 state） ---
    var markA = A.mark(), markB = B.mark();
    A.send({ type: 'rematch' });
    await A.waitFor(function (m) { return m.type === 'rematch'; }, 10000, markA);
    await B.waitFor(function (m) { return m.type === 'rematch'; }, 10000, markB);
    var stNew = await A.waitFor(function (m) { return m.type === 'state' && m.phase === 'active' && m.round === 1; }, 10000, markA);
    var stNewB = await B.waitFor(function (m) { return m.type === 'state' && m.phase === 'active' && m.round === 1; }, 10000, markB);
    check('再来一局：同一房间重新开局（第 1 局）', stNew.round === 1 && stNewB.round === 1);
    check('再来一局：总分清零', stNew.you.total === 0 && stNewB.you.total === 0);
    check('再来一局：首局手牌与上一局相同（同一副每日牌）',
      handSig(stNew.you.hand) === handSig(stA1.you.hand),
      handSig(stNew.you.hand) + ' vs ' + handSig(stA1.you.hand));

    // --- 加入不存在的房间 ---
    var C = makeClient('C');
    await C.open;
    C.send({ type: 'join', room: 'ZZZZ', name: '路人' });
    var errC = await C.waitFor(function (m) { return m.type === 'error'; });
    check('加入不存在的房间被拒绝', /不存在/.test(errC.message), errC.message);
    try { C.ws.close(); } catch (e) {}
  } catch (e) {
    console.log('FAIL  测试异常中断: ' + (e && e.message));
    failures.push('exception: ' + (e && e.message));
  } finally {
    try { if (A) A.ws.close(); } catch (e) {}
    try { if (B) B.ws.close(); } catch (e) {}
    server.kill();
  }

  console.log('---');
  if (failures.length === 0) {
    console.log('ALL TESTS PASSED');
    process.exit(0);
  } else {
    console.log('FAILED (' + failures.length + '): ' + failures.join(' | '));
    process.exit(1);
  }
}

main().catch(function (e) {
  console.log('FAIL  ' + (e && e.message));
  process.exit(1);
});
