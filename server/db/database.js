const path = require('path');
const { createClient } = require('@libsql/client');

// Local dev (no TURSO_* set): talk to the same on-disk SQLite file as before.
// Production (Vercel): TURSO_DATABASE_URL/TURSO_AUTH_TOKEN point at a Turso DB,
// since serverless functions have no persistent local disk.
const localDbPath = path.resolve(__dirname, 'magic_kingdom.db');
const url = process.env.TURSO_DATABASE_URL || `file:${localDbPath}`;
const authToken = process.env.TURSO_AUTH_TOKEN;

const client = createClient({ url, authToken, intMode: 'number' });

// Routes in this app call db.serialize(() => { db.run(...); db.run(...) })
// expecting statements to execute in the order issued (sqlite3's default
// serialized-connection behavior). @libsql/client has no such guarantee
// across separate execute() calls, so we chain every call through one queue.
//
// Routes also issue raw 'BEGIN IMMEDIATE TRANSACTION' / 'COMMIT' / 'ROLLBACK'
// as plain SQL text (the sqlite3 pattern). That works on a single persistent
// connection (local file), but @libsql/client's remote (Turso) transport has
// no such implicit connection to hold a transaction open across separate
// execute() calls -- COMMIT would silently apply to nothing. So we detect
// those three statements here and route them through @libsql/client's actual
// Transaction object instead, keeping every call site elsewhere unchanged.
let tail = Promise.resolve();
let activeTx = null;
// Set when the open transaction had to be abandoned (a statement in it timed
// out, or it was left open too long). The COMMIT that eventually arrives for
// it must fail instead of pretending the half-done work was saved.
let txAbandoned = false;
const EMPTY_RESULT = { rows: [], rowsAffected: 0, lastInsertRowid: undefined };

// Every request on an instance waits behind this one queue, so a single call
// that never answers (e.g. Turso waiting on a write lock some other instance
// is holding) used to hang the whole site forever. Each call now gives up
// after this long and the queue moves on.
const STATEMENT_TIMEOUT_MS = Number(process.env.DB_STATEMENT_TIMEOUT_MS) || 8000;
// A write transaction holds Turso's database-wide write lock. If one is ever
// left open (a route forgot to finish it, or the serverless function was
// frozen mid-way), every other write everywhere blocks. Cap its lifetime.
const TX_MAX_MS = Number(process.env.DB_TX_MAX_MS) || 15000;

function timeoutError(label) {
    const err = new Error(`DB call timed out after ${STATEMENT_TIMEOUT_MS}ms: ${label}`);
    err.code = 'DB_TIMEOUT';
    return err;
}

// Resolves/rejects like `promise`, but rejects after STATEMENT_TIMEOUT_MS.
// If the real result shows up after we gave up, it is handed to onLate (used
// to close a transaction nobody will ever finish).
function withTimeout(promise, label, onLate) {
    return new Promise((resolve, reject) => {
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            reject(timeoutError(label));
        }, STATEMENT_TIMEOUT_MS);
        timer.unref?.();
        promise.then(
            (value) => {
                if (timedOut) {
                    if (onLate) onLate(value);
                    return;
                }
                clearTimeout(timer);
                resolve(value);
            },
            (err) => {
                if (timedOut) return;
                clearTimeout(timer);
                reject(err);
            }
        );
    });
}

function closeQuietly(tx) {
    Promise.resolve()
        .then(() => tx.rollback())
        .catch(() => undefined)
        .finally(() => {
            try { tx.close(); } catch { /* ignore */ }
        });
}

function abandonActiveTx(reason) {
    const tx = activeTx;
    if (!tx) return;
    activeTx = null;
    txAbandoned = true;
    console.error(`Abandoning DB transaction: ${reason}`);
    closeQuietly(tx);
}

function enqueue(sql, params) {
    const label = sql.trim().slice(0, 60).replace(/\s+/g, ' ');
    const run = async () => {
        const trimmed = sql.trim();
        if (/^BEGIN\b/i.test(trimmed)) {
            if (activeTx) abandonActiveTx('a new BEGIN arrived while one was still open');
            txAbandoned = false;
            const tx = await withTimeout(
                client.transaction(/IMMEDIATE/i.test(trimmed) ? 'write' : 'deferred'),
                label,
                closeQuietly
            );
            activeTx = tx;
            const watchdog = setTimeout(() => {
                if (activeTx === tx) abandonActiveTx(`open for more than ${TX_MAX_MS}ms`);
            }, TX_MAX_MS);
            watchdog.unref?.();
            return EMPTY_RESULT;
        }
        if (/^COMMIT\b/i.test(trimmed)) {
            const tx = activeTx;
            activeTx = null;
            if (!tx) {
                if (txAbandoned) {
                    txAbandoned = false;
                    const err = new Error('Transaction was abandoned before COMMIT; nothing was saved.');
                    err.code = 'DB_TX_ABANDONED';
                    throw err;
                }
                return EMPTY_RESULT;
            }
            try {
                await withTimeout(tx.commit(), label);
            } catch (err) {
                closeQuietly(tx);
                throw err;
            }
            return EMPTY_RESULT;
        }
        if (/^ROLLBACK\b/i.test(trimmed)) {
            const tx = activeTx;
            activeTx = null;
            txAbandoned = false;
            if (tx) {
                try {
                    await withTimeout(tx.rollback(), label);
                } catch {
                    closeQuietly(tx);
                }
            }
            return EMPTY_RESULT;
        }
        const target = activeTx || client;
        try {
            return await withTimeout(target.execute({ sql, args: params }), label);
        } catch (err) {
            if (err.code === 'DB_TIMEOUT' && target === activeTx) abandonActiveTx('a statement inside it timed out');
            throw err;
        }
    };
    const result = tail.then(run, run);
    tail = result.then(() => undefined, () => undefined);
    return result;
}

// Runs an async job against the raw client as one slot in the queue, so
// everything enqueued after it waits for it (used by initDB).
function enqueueJob(label, job) {
    const run = () => job();
    const result = tail.then(run, run);
    tail = result.then(() => undefined, () => undefined);
    return result;
}

function normalizeArgs(params, cb) {
    if (typeof params === 'function') return { params: [], cb: params };
    return { params: params || [], cb };
}

// Adapter that mimics the subset of the sqlite3.Database callback API this
// app uses (get/all/run/serialize/close), backed by @libsql/client.
function reportUnhandled(sql, err) {
    console.error('Unhandled DB error on:', sql.slice(0, 120).replace(/\s+/g, ' '), '\n', err);
}

const db = {
    get(sql, params, cb) {
        const n = normalizeArgs(params, cb);
        enqueue(sql, n.params)
            .then((rs) => (n.cb ? n.cb(null, rs.rows[0]) : undefined))
            .catch((err) => (n.cb ? n.cb(err) : reportUnhandled(sql, err)));
    },
    all(sql, params, cb) {
        const n = normalizeArgs(params, cb);
        enqueue(sql, n.params)
            .then((rs) => (n.cb ? n.cb(null, rs.rows) : undefined))
            .catch((err) => (n.cb ? n.cb(err) : reportUnhandled(sql, err)));
    },
    run(sql, params, cb) {
        const n = normalizeArgs(params, cb);
        enqueue(sql, n.params)
            .then((rs) => {
                if (n.cb) n.cb.call({ lastID: Number(rs.lastInsertRowid ?? 0), changes: rs.rowsAffected }, null);
            })
            .catch((err) => {
                if (n.cb) n.cb.call({}, err);
                else reportUnhandled(sql, err);
            });
    },
    serialize(fn) {
        fn();
    },
    // Async because callers may enqueue writes right before closing (e.g.
    // seed.js); wait for the queue to drain so nothing gets dropped.
    close() {
        return tail.then(
            () => { try { client.close(); } catch { /* ignore */ } },
            () => { try { client.close(); } catch { /* ignore */ } }
        );
    },
};

// Tables every route expects. All are CREATE TABLE IF NOT EXISTS, so running
// them is harmless -- but each one needs Turso's database-wide write lock.
const SCHEMA = [
    // Users Table
    `CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      parent_pin TEXT,
      gold INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    // User Inventory Table (owned items)
    `CREATE TABLE IF NOT EXISTS user_inventory (
      user_id INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      acquired_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, item_id),
      FOREIGN KEY(user_id) REFERENCES users(id)
    )`,

    // Quizzes Table (Content)
    `CREATE TABLE IF NOT EXISTS quizzes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject TEXT NOT NULL, -- 'korean', 'math', 'english'
      level INTEGER NOT NULL,
      question_data TEXT NOT NULL, -- JSON string
      answer TEXT NOT NULL
    )`,

    // User Progress Table
    `CREATE TABLE IF NOT EXISTS user_progress (
      user_id INTEGER,
      quiz_id INTEGER,
      is_correct BOOLEAN,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id),
      FOREIGN KEY(quiz_id) REFERENCES quizzes(id)
    )`,

    // User Settings Table
    `CREATE TABLE IF NOT EXISTS user_settings (
      user_id INTEGER PRIMARY KEY,
      daily_limit_minutes INTEGER DEFAULT 60,
      turns_per_minute INTEGER DEFAULT 10,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id)
    )`,

    // AI Messages Table
    `CREATE TABLE IF NOT EXISTS ai_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      role TEXT NOT NULL, -- 'user' | 'assistant'
      text TEXT NOT NULL,
      difficulty TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id)
    )`,

    // AI Usage Table (token accounting per assistant turn)
    `CREATE TABLE IF NOT EXISTS ai_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      provider TEXT NOT NULL, -- 'gemini' | 'openai'
      model TEXT,
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      total_tokens INTEGER,
      input_usd_per_m REAL,
      output_usd_per_m REAL,
      estimated_cost_usd REAL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id)
    )`,

    // Word meanings (cached per day)
    `CREATE TABLE IF NOT EXISTS ai_word_meanings (
      user_id INTEGER NOT NULL,
      day TEXT NOT NULL, -- YYYY-MM-DD
      word TEXT NOT NULL,
      meaning_kr TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, day, word),
      FOREIGN KEY(user_id) REFERENCES users(id)
    )`,

    // AI Daily Summary (for parent report)
    `CREATE TABLE IF NOT EXISTS ai_daily_summaries (
      user_id INTEGER NOT NULL,
      day TEXT NOT NULL, -- YYYY-MM-DD
      summary_kr TEXT NOT NULL,
      summary_en TEXT NOT NULL,
      new_words_json TEXT NOT NULL, -- JSON array
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, day),
      FOREIGN KEY(user_id) REFERENCES users(id)
    )`,

    // Daily Bonus Claim Table
    `CREATE TABLE IF NOT EXISTS daily_bonus_claims (
      user_id INTEGER NOT NULL,
      day TEXT NOT NULL, -- YYYY-MM-DD
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, day),
      FOREIGN KEY(user_id) REFERENCES users(id)
    )`,

    // My Room layout (one JSON document per user)
    `CREATE TABLE IF NOT EXISTS user_rooms (
      user_id INTEGER PRIMARY KEY,
      layout_json TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id)
    )`,
];

// Lightweight migrations for older DBs: [table, column, definition].
const ADDED_COLUMNS = [
    ['ai_usage', 'input_usd_per_m', 'REAL'],
    ['ai_usage', 'output_usd_per_m', 'REAL'],
    ['ai_usage', 'estimated_cost_usd', 'REAL'],
];

function tableNameOf(createSql) {
    return /CREATE TABLE IF NOT EXISTS\s+(\w+)/i.exec(createSql)[1];
}

async function ensureSchema() {
    const exec = (sql) => withTimeout(client.execute(sql), sql.trim().slice(0, 60).replace(/\s+/g, ' '));

    // Vercel starts a fresh instance often, and this used to run all ~15
    // CREATE/ALTER statements every time. Those need the write lock, so a cold
    // start had to wait for any write in flight anywhere -- and every request
    // queued behind it. Check first with plain reads; only write if needed.
    const tables = new Set((await exec("SELECT name FROM sqlite_master WHERE type='table'")).rows.map((r) => r.name));
    const missingTables = SCHEMA.filter((sql) => !tables.has(tableNameOf(sql)));

    const missingColumns = [];
    for (const [table, column, type] of ADDED_COLUMNS) {
        if (!tables.has(table)) continue; // created below with the column already in it
        const cols = (await exec(`PRAGMA table_info(${table})`)).rows.map((r) => r.name);
        if (!cols.includes(column)) missingColumns.push(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }

    for (const sql of missingTables) await exec(sql);
    for (const sql of missingColumns) {
        try {
            await exec(sql);
        } catch (err) {
            if (!String(err.message || '').includes('duplicate column name')) throw err;
        }
    }
    return missingTables.length + missingColumns.length;
}

// Runs as one slot at the head of the queue, so requests that arrive while it
// runs wait for the tables to exist (matters for a brand-new local DB).
const initDB = () => {
    const where = process.env.TURSO_DATABASE_URL ? 'Turso' : 'local file';
    return enqueueJob('initDB', ensureSchema).then(
        (changed) => console.log(`Database ready (${where}${changed ? `, applied ${changed} schema change(s)` : ''}).`),
        (err) => console.error(`Database schema check failed (${where}):`, err)
    );
};

module.exports = { db, initDB };
