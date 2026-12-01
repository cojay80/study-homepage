const express = require('express');
const router = express.Router();
const { db } = require('../db/database');
const { requireAuth } = require('../middleware/auth');

// The room layout (placed furniture, wallpaper, avatar, outfit...) used to
// live only in the browser's localStorage, so a room decorated on the phone
// never showed up on the PC and vanished when site data was cleared. It is
// now stored per user here; the client keeps localStorage only as a cache.

// A full room is a few KB; this cap only stops abuse, not real rooms.
const MAX_LAYOUT_BYTES = 64 * 1024;

function validateLayout(layout) {
  if (!layout || typeof layout !== 'object' || Array.isArray(layout)) return '방 정보가 올바르지 않아요.';
  if (layout.placedItems !== undefined && !Array.isArray(layout.placedItems)) return '가구 목록이 올바르지 않아요.';
  if (Array.isArray(layout.placedItems) && layout.placedItems.length > 500) return '가구가 너무 많아요.';
  return null;
}

router.get('/', requireAuth, (req, res) => {
  const userId = Number(req.auth.sub);
  db.get('SELECT layout_json, updated_at FROM user_rooms WHERE user_id = ?', [userId], (err, row) => {
    if (err) return res.status(500).json({ error: '방 정보를 불러오지 못했어요.' });
    if (!row) return res.json({ layout: null, updatedAt: null });
    let layout = null;
    try {
      layout = JSON.parse(row.layout_json);
    } catch {
      layout = null;
    }
    res.json({ layout, updatedAt: row.updated_at });
  });
});

router.put('/', requireAuth, (req, res) => {
  const userId = Number(req.auth.sub);
  const layout = req.body?.layout;

  const invalid = validateLayout(layout);
  if (invalid) return res.status(400).json({ error: invalid });

  const json = JSON.stringify(layout);
  if (Buffer.byteLength(json, 'utf8') > MAX_LAYOUT_BYTES) {
    return res.status(413).json({ error: '방 정보가 너무 커요.' });
  }

  db.run(
    `INSERT INTO user_rooms (user_id, layout_json, updated_at)
     VALUES (?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(user_id) DO UPDATE SET layout_json = excluded.layout_json, updated_at = CURRENT_TIMESTAMP`,
    [userId, json],
    (err) => {
      if (err) return res.status(500).json({ error: '방을 저장하지 못했어요.' });
      res.json({ ok: true });
    }
  );
});

module.exports = router;
