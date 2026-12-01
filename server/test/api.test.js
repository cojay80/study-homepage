// API tests for the parts of the app where real things are at stake: gold,
// purchases, the daily bonus, the saved room, and parent PIN handling.
//
// SAFETY: server/.env points at the production Turso database. These tests
// never load dotenv; they point the DB layer at a throwaway SQLite file in the
// OS temp folder *before* anything requires it.
const os = require('os');
const path = require('path');
const fs = require('fs');

const dbFile = path.join(os.tmpdir(), `mlk-test-${process.pid}-${Date.now()}.db`);
process.env.TURSO_DATABASE_URL = `file:${dbFile}`;
delete process.env.TURSO_AUTH_TOKEN;
process.env.JWT_SECRET = 'test-secret';
// Short so the abandoned-transaction test below doesn't have to wait 15s.
process.env.DB_TX_MAX_MS = '400';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const bcrypt = require('bcryptjs');

const { db, initDB } = require('../db/database');
const { signUserToken } = require('../middleware/auth');

const q = (method, sql, params = []) =>
  new Promise((resolve, reject) => {
    db[method](sql, params, function cb(err, row) {
      if (err) return reject(err);
      resolve(method === 'run' ? this : row);
    });
  });

let server;
let base;
let pricedItem; // cheapest item that costs gold

async function makeUser(name, gold, pin) {
  const pinHash = pin ? bcrypt.hashSync(pin, 4) : null;
  const r = await q('run', 'INSERT INTO users (username, password_hash, parent_pin, gold) VALUES (?, ?, ?, ?)', [
    name,
    bcrypt.hashSync('pw', 4),
    pinHash,
    gold,
  ]);
  const user = { id: r.lastID, username: name };
  return { ...user, token: signUserToken(user) };
}

function api(token) {
  return async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, body: json };
  };
}

const goldOf = async (id) => Number((await q('get', 'SELECT gold FROM users WHERE id = ?', [id])).gold);

before(async () => {
  initDB();
  await q('get', 'SELECT 1'); // queue is serialized: this resolves after the CREATE TABLEs

  const app = express();
  app.use(express.json({ limit: '200kb' }));
  app.use('/api/v1/store', require('../routes/store'));
  app.use('/api/v1/rewards', require('../routes/rewards'));
  app.use('/api/v1/room', require('../routes/room'));
  app.use('/api/v1/parent', require('../routes/parent'));

  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;

  const probe = await makeUser('probe', 0);
  const items = (await api(probe.token)('GET', '/api/v1/store/items')).body.items;
  pricedItem = items.filter((i) => i.price > 0).sort((a, b) => a.price - b.price)[0];
  assert.ok(pricedItem, 'catalog should have at least one priced item');
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.close();
  try { fs.unlinkSync(dbFile); } catch { /* ignore */ }
});

test('요청에 로그인 토큰이 없으면 401', async () => {
  const r = await api(null)('GET', '/api/v1/store/me');
  assert.equal(r.status, 401);
});

test('구매하면 골드가 차감되고 가방에 들어간다', async () => {
  const u = await makeUser('buyer', pricedItem.price + 50);
  const r = await api(u.token)('POST', '/api/v1/store/buy', { itemId: pricedItem.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.gold, 50);
  assert.ok(r.body.inventory.some((x) => x.itemId === pricedItem.id));
  assert.equal(await goldOf(u.id), 50);
});

test('골드가 부족하면 못 사고 골드도 그대로', async () => {
  const u = await makeUser('poor', pricedItem.price - 1);
  const r = await api(u.token)('POST', '/api/v1/store/buy', { itemId: pricedItem.id });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /골드가 부족/);
  assert.equal(await goldOf(u.id), pricedItem.price - 1);
});

test('이미 가진 물건은 다시 사도 골드가 빠지지 않는다', async () => {
  const u = await makeUser('twice', pricedItem.price * 3);
  const call = api(u.token);
  assert.equal((await call('POST', '/api/v1/store/buy', { itemId: pricedItem.id })).status, 200);
  const again = await call('POST', '/api/v1/store/buy', { itemId: pricedItem.id });
  assert.equal(again.status, 400);
  assert.equal(await goldOf(u.id), pricedItem.price * 2);
});

test('같은 물건을 동시에 두 번 눌러도 한 번만 결제된다', async () => {
  const u = await makeUser('doubletap', pricedItem.price * 3);
  const call = api(u.token);
  const results = await Promise.all([
    call('POST', '/api/v1/store/buy', { itemId: pricedItem.id }),
    call('POST', '/api/v1/store/buy', { itemId: pricedItem.id }),
  ]);
  const ok = results.filter((r) => r.status === 200).length;
  assert.equal(ok, 1, `성공은 1번이어야 함: ${JSON.stringify(results.map((r) => r.status))}`);
  assert.equal(await goldOf(u.id), pricedItem.price * 2);
});

test('없는 물건은 살 수 없다', async () => {
  const u = await makeUser('ghost', 9999);
  const r = await api(u.token)('POST', '/api/v1/store/buy', { itemId: 'no_such_item' });
  assert.equal(r.status, 400);
  assert.equal(await goldOf(u.id), 9999);
});

test('오늘의 선물은 하루에 한 번만 받는다', async () => {
  const u = await makeUser('bonus', 0);
  const call = api(u.token);
  const first = await call('POST', '/api/v1/rewards/daily-bonus');
  const second = await call('POST', '/api/v1/rewards/daily-bonus');
  assert.equal(first.body.alreadyClaimed, false);
  assert.equal(second.body.alreadyClaimed, true);
  assert.equal(await goldOf(u.id), 100);
});

test('방 배치: 처음엔 비어 있고, 저장한 그대로 다시 불러온다', async () => {
  const u = await makeUser('roomie', 0);
  const call = api(u.token);
  assert.deepEqual((await call('GET', '/api/v1/room')).body.layout, null);

  const layout = {
    placedItems: [{ id: 'a', itemId: 'starter_chair', x: 10, y: 20 }],
    wallpaperId: null,
    avatarId: 'char_girl',
    avatarPos: { x: 5, y: 6 },
    equippedIds: [],
  };
  assert.equal((await call('PUT', '/api/v1/room', { layout })).status, 200);
  assert.deepEqual((await call('GET', '/api/v1/room')).body.layout, layout);

  // 덮어쓰기
  const moved = { ...layout, avatarPos: { x: 99, y: 1 } };
  await call('PUT', '/api/v1/room', { layout: moved });
  assert.deepEqual((await call('GET', '/api/v1/room')).body.layout, moved);
});

test('방 배치: 다른 사람의 방은 보이지 않는다', async () => {
  const a = await makeUser('roomA', 0);
  const b = await makeUser('roomB', 0);
  await api(a.token)('PUT', '/api/v1/room', { layout: { placedItems: [{ id: 'x', itemId: 'bed_pink', x: 1, y: 1 }] } });
  assert.equal((await api(b.token)('GET', '/api/v1/room')).body.layout, null);
});

test('방 배치: 잘못된 데이터는 거부한다', async () => {
  const u = await makeUser('badroom', 0);
  const call = api(u.token);
  assert.equal((await call('PUT', '/api/v1/room', { layout: 'nope' })).status, 400);
  assert.equal((await call('PUT', '/api/v1/room', { layout: { placedItems: 'nope' } })).status, 400);
  const huge = { placedItems: [], junk: 'x'.repeat(70 * 1024) };
  assert.equal((await call('PUT', '/api/v1/room', { layout: huge })).status, 413);
});

test('부모 PIN을 틀려도 로그아웃(401)되지 않고 403이 온다', async () => {
  const u = await makeUser('parentish', 0, '1234');
  const wrong = await api(u.token)('POST', '/api/v1/parent/verify-pin', { pin: '0000' });
  assert.equal(wrong.status, 403);
  const right = await api(u.token)('POST', '/api/v1/parent/verify-pin', { pin: '1234' });
  assert.equal(right.status, 200, JSON.stringify(right.body));
});

test('끝내지 않은 트랜잭션은 자동으로 버려지고, 그 COMMIT은 실패한다', async () => {
  // A transaction left open holds the database-wide write lock; on Turso
  // that froze every cold start (and so the whole site). It must be dropped.
  const u = await makeUser('orphan', 50);
  await q('run', 'BEGIN IMMEDIATE TRANSACTION');
  await q('run', 'UPDATE users SET gold = 999 WHERE id = ?', [u.id]);
  await new Promise((r) => setTimeout(r, 700)); // > DB_TX_MAX_MS

  await assert.rejects(q('run', 'COMMIT'), (err) => err.code === 'DB_TX_ABANDONED');
  assert.equal(await goldOf(u.id), 50); // the half-done write was not saved

  // ...and normal writes work again afterwards.
  await q('run', 'UPDATE users SET gold = 60 WHERE id = ?', [u.id]);
  assert.equal(await goldOf(u.id), 60);
});

test('상점: 골드가 부족해 취소된 뒤에도 바로 다음 구매가 된다', async () => {
  // The "not enough gold" reply used to go out before its ROLLBACK ran.
  const u = await makeUser('poorthenrich', 0);
  const call = api(u.token);
  assert.equal((await call('POST', '/api/v1/store/buy', { itemId: pricedItem.id })).status, 400);
  await q('run', 'UPDATE users SET gold = ? WHERE id = ?', [pricedItem.price, u.id]);
  const ok = await call('POST', '/api/v1/store/buy', { itemId: pricedItem.id });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(await goldOf(u.id), 0);
});
