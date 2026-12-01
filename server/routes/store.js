const express = require('express');
const router = express.Router();
const { db } = require('../db/database');
const { requireAuth } = require('../middleware/auth');

const { STORE_CATALOG } = require('../data/storeCatalog');

const CATALOG_BY_ID = new Map(STORE_CATALOG.map((i) => [i.id, i]));

function ensureDefaultInventory(userId, cb) {
  const defaults = STORE_CATALOG.filter((i) => i.price === 0).map((i) => i.id);
  if (defaults.length === 0) return cb(null);

  db.serialize(() => {
    for (const itemId of defaults) {
      db.run(
        'INSERT OR IGNORE INTO user_inventory (user_id, item_id, quantity) VALUES (?, ?, 1)',
        [userId, itemId]
      );
    }
    cb(null);
  });
}

function getMePayload(userId, cb) {
  db.get('SELECT gold FROM users WHERE id = ?', [userId], (err, user) => {
    if (err) return cb(err);
    if (!user) return cb(Object.assign(new Error('사용자를 찾을 수 없어요.'), { status: 404 }));

    db.all(
      'SELECT item_id as itemId, quantity FROM user_inventory WHERE user_id = ? ORDER BY acquired_at ASC',
      [userId],
      (err2, rows) => {
        if (err2) return cb(err2);
        cb(null, { gold: Number(user.gold || 0), inventory: rows || [] });
      }
    );
  });
}

router.get('/items', requireAuth, (req, res) => {
  res.json({ items: STORE_CATALOG });
});

router.get('/me', requireAuth, (req, res) => {
  const userId = Number(req.auth.sub);

  ensureDefaultInventory(userId, (err) => {
    if (err) return res.status(500).json({ error: '가방을 불러오지 못했어요.' });
    getMePayload(userId, (err2, payload) => {
      if (err2?.status) return res.status(err2.status).json({ error: err2.message });
      if (err2) return res.status(500).json({ error: '내 정보를 불러오지 못했어요.' });
      res.json(payload);
    });
  });
});

router.post('/buy', requireAuth, (req, res) => {
  const userId = Number(req.auth.sub);
  const itemId = String(req.body?.itemId || '').trim();

  const item = CATALOG_BY_ID.get(itemId);
  if (!item) return res.status(400).json({ error: '없는 물건이에요.' });
  if (item.price < 0) return res.status(400).json({ error: '살 수 없는 물건이에요.' });

  db.serialize(() => {
    db.run('BEGIN IMMEDIATE TRANSACTION');

    db.get('SELECT gold FROM users WHERE id = ?', [userId], (err, user) => {
      if (err || !user) {
        db.run('ROLLBACK');
        return res.status(500).json({ error: '내 정보를 불러오지 못했어요.' });
      }

      const gold = Number(user.gold || 0);
      if (gold < item.price) {
        db.run('ROLLBACK');
        return res.status(400).json({ error: '골드가 부족해요. 공부해서 골드를 모아 봐요!' });
      }

      db.get(
        'SELECT quantity FROM user_inventory WHERE user_id = ? AND item_id = ?',
        [userId, itemId],
        (err2, ownedRow) => {
          if (err2) {
            db.run('ROLLBACK');
            return res.status(500).json({ error: '가방을 확인하지 못했어요.' });
          }

          if (ownedRow) {
            db.run('ROLLBACK');
            return res.status(400).json({ error: '이미 갖고 있는 물건이에요.' });
          }

          db.run('UPDATE users SET gold = gold - ? WHERE id = ?', [item.price, userId], (err3) => {
            if (err3) {
              db.run('ROLLBACK');
              return res.status(500).json({ error: '골드를 저장하지 못했어요.' });
            }

            db.run(
              'INSERT INTO user_inventory (user_id, item_id, quantity) VALUES (?, ?, 1)',
              [userId, itemId],
              (err4) => {
                if (err4) {
                  db.run('ROLLBACK');
                  return res.status(500).json({ error: '물건을 저장하지 못했어요.' });
                }

                db.run('COMMIT', (err5) => {
                  if (err5) return res.status(500).json({ error: '사지 못했어요. 다시 해 주세요.' });
                  getMePayload(userId, (err6, payload) => {
                    if (err6) return res.status(500).json({ error: '샀어요! 화면을 새로고침해 주세요.' });
                    res.json({ ...payload, purchased: { itemId } });
                  });
                });
              }
            );
          });
        }
      );
    });
  });
});

module.exports = router;

