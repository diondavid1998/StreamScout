'use strict';

/**
 * createApp(db) — returns a configured Express app without starting the server.
 * This allows integration tests to inject an in-memory / temp SQLite instance.
 */

require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const nodemailer = require('nodemailer');
const {
  ensureScopeSynced,
  getPersonTitlesOnPlatforms,
  readCachedCatalog,
  normalizeRatingFilter,
  meetsRatingFilter,
  getWatchlistItemsWithAvailability,
  hydrateSavedTitleRatings,
  buildScopeKey,
  syncScope,
  withTransaction,
  invalidateWatchlistAvailability,
} = require('./catalogCache');
const { getTitleDetails, ensureAnalyticsDetails, PAYLOAD_SENTINEL_KEY } = require('./titleCache');
const ai = require('./ai');
const { tonightPicks, askTonight } = require('./tonight');
const { ensureWatchmodeTables, getWatchmodeDetails } = require('./watchmode');
const {
  ensureDiscoveryTables, buildDiscoveryQueue, recordSwipe, forgetSwipe,
} = require('./discovery');
const {
  listCurrentlyWatching,
  addToCurrentlyWatching,
  removeFromCurrentlyWatching,
  clearCurrentlyWatching,
  markCaughtUp,
  refreshSeriesSchedules,
  ensureSeriesDetails,
  seriesTmdbId,
} = require('./currentlyWatching');
const { readExport, filmKey } = require('./letterboxd');
const {
  claimForList,
  claimForImport,
  alreadyWatched,
  finaliseWatchlistImport,
} = require('./lists');
const { computeAnalytics, parseFilters, invalidateDiary, readDiary, personHistory, ratingsByMovie } = require('./analytics');
const {
  searchTitleOnTmdb, searchCatalog, isTmdbUnavailable, TmdbUnavailableError,
  normalizePlatformKeys,
} = require('./movieService');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error('FATAL: JWT_SECRET environment variable must be set');
}
const DEFAULT_REGION = 'US';
// Password reset codes: how long one works, how many wrong guesses it survives,
// and how many an account can ask for in an hour.
const RESET_CODE_TTL_MS = 15 * 60 * 1000;
const MAX_RESET_ATTEMPTS = 5;
const MAX_RESET_CODES_PER_HOUR = 5;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// In-flight TMDB searches during an import. TMDB's published ceiling is well
// above this; the limit is here so a large import cannot starve the catalog
// sync running alongside it.
const IMPORT_LOOKUP_CONCURRENCY = 8;

// Titles accepted per /import/letterboxd call. Raised from 50 now that lookups
// run in parallel: the per-request overhead (auth, round trip) is paid once per
// batch, and halving the number of batches halves it.
const MAX_IMPORT_BATCH = 100;

// How long a failed title lookup stays cached.
//
// A resolved title is correct forever, so hits never expire. A miss is only
// evidence that TMDB had nothing *at the time* — the service may have been
// down, rate-limited, or simply not carrying the title yet. Caching those
// permanently meant a row that failed once could never resolve on any future
// import, however many times the list was re-uploaded. Two weeks is long
// enough that repeat imports stay cheap and short enough that a title added
// to TMDB gets picked up.
const NEGATIVE_LOOKUP_TTL_MS = 14 * 24 * 60 * 60 * 1000;

// ── Small promise wrappers over the sqlite3 callback API ────────────────────

function getRow(db, sql, params = []) {
  return new Promise((resolve, reject) =>
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)))
  );
}

function getRows(db, sql, params = []) {
  return new Promise((resolve, reject) =>
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])))
  );
}

function runSql(db, sql, params = []) {
  return new Promise((resolve, reject) =>
    db.run(sql, params, function onRun(err) { err ? reject(err) : resolve(this); })
  );
}

/**
 * Mint a session token. `tokenVersion` is compared against the stored column on
 * every authenticated request — bumping it in the database invalidates every
 * token issued before, which is how a password change ends other sessions.
 */
function signUserToken({ id, username, tokenVersion = 0 }) {
  return jwt.sign({ id, username, tokenVersion: tokenVersion || 0 }, JWT_SECRET, {
    expiresIn: '30d',
  });
}

/**
 * Kick rating hydration for a user's saved titles without blocking the response.
 * Locked per user and a no-op once cached, so calling it speculatively is cheap.
 *
 * Its first query runs before it returns, as every statement does (see ./db),
 * so a route calls it once its response has gone out, not before.
 */
function warmSavedRatings(db, userId) {
  hydrateSavedTitleRatings(db, userId).catch((e) =>
    console.error(`[ratings] saved-title hydration failed for user ${userId}:`, e.message)
  );
}

/** Run `mapper` over `items`, never more than `concurrency` in flight. */
async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const i = nextIndex;
      nextIndex += 1;
      results[i] = await mapper(items[i], i);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker())
  );
  return results;
}

/** Stable cache key for a Letterboxd row. */
function lookupKeyFor(name, year) {
  return `${String(name).toLowerCase().replace(/\s+/g, ' ').trim()}|${year}`;
}

/**
 * Resolve a batch of Letterboxd rows to TMDB items.
 *
 * Reads every already-resolved row out of `title_lookup_cache` in one query,
 * searches TMDB only for what is left — in parallel, since each lookup is an
 * independent network call — then writes the new results back in one
 * transaction. The previous version searched strictly one title at a time and
 * slept 125ms between them, so a 50-title batch could not finish in under six
 * seconds no matter how fast TMDB answered.
 *
 * Resolved titles are cached forever; a definitive "no such film" only for
 * NEGATIVE_LOOKUP_TTL_MS. A title TMDB could not be reached for is cached under
 * neither rule — it comes back as LOOKUP_UNAVAILABLE so callers can leave it
 * outstanding and ask again rather than recording an outage as an answer.
 */
/**
 * Stands in for a match when TMDB could not be reached, so a failed call is
 * never mistaken for the film not existing.
 */
const LOOKUP_UNAVAILABLE = Symbol('lookup-unavailable');

async function resolveImportBatch(db, batch) {
  const keys = batch.map(({ name, year }) => lookupKeyFor(name, year));
  const uniqueKeys = [...new Set(keys)];

  const resolved = new Map();
  if (uniqueKeys.length) {
    const placeholders = uniqueKeys.map(() => '?').join(',');
    const cachedRows = await getRows(
      db,
      `SELECT lookup_key, item_id, media_type, title, poster_url
         FROM title_lookup_cache
        WHERE lookup_key IN (${placeholders})
          AND (item_id IS NOT NULL OR resolved_at > ?)`,
      [...uniqueKeys, new Date(Date.now() - NEGATIVE_LOOKUP_TTL_MS).toISOString()]
    );
    for (const row of cachedRows) {
      resolved.set(
        row.lookup_key,
        row.item_id
          ? { itemId: row.item_id, mediaType: row.media_type, title: row.title, posterUrl: row.poster_url }
          : null
      );
    }
  }

  const misses = batch.filter((item, i) => !resolved.has(keys[i]));
  const seen = new Set();
  const toSearch = misses.filter(({ name, year }) => {
    const key = lookupKeyFor(name, year);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  if (toSearch.length) {
    const found = await mapWithConcurrency(toSearch, IMPORT_LOOKUP_CONCURRENCY, async ({ name, year }) => {
      try {
        return await searchTitleOnTmdb(name, year);
      } catch {
        // Any throw at all. A search that simply found nothing returns null, so
        // an exception only ever means the answer never arrived.
        return LOOKUP_UNAVAILABLE;
      }
    });

    const now = new Date().toISOString();
    await withTransaction(db, async () => {
      for (let i = 0; i < toSearch.length; i++) {
        const key = lookupKeyFor(toSearch[i].name, toSearch[i].year);
        if (found[i] === LOOKUP_UNAVAILABLE) {
          // Deliberately not written to the cache: there is nothing to record.
          resolved.set(key, LOOKUP_UNAVAILABLE);
          continue;
        }
        const hit = found[i] || null;
        resolved.set(key, hit);
        await runSql(
          db,
          `INSERT OR REPLACE INTO title_lookup_cache
             (lookup_key, item_id, media_type, title, poster_url, resolved_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [key, hit?.itemId ?? null, hit?.mediaType ?? null, hit?.title ?? null, hit?.posterUrl ?? null, now]
        );
      }
    });
  }

  return keys.map((key) => resolved.get(key) ?? null);
}

/** Split a comma-separated query parameter into a clean list of values. */
function parseCsvParam(value) {
  return String(value || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * Comparator for the in-memory watchlist view. Mirrors buildSortExpression in
 * catalogCache.js so the same sort option means the same thing whether the
 * results come from the cached catalog or from the watchlist path.
 */
function compareWatchlistItems(sortBy) {
  // Same reason as buildSortExpression's trailing tmdb_id: a comparator that
  // returns 0 for two rows leaves their order to the sort's own stability, and
  // this list is re-sorted per request. `itemId` is unique, so every comparison
  // below falls through to it and the order is the same every time.
  const stable = (a, b) => String(a.itemId || '').localeCompare(String(b.itemId || ''));
  const then = (cmp) => (a, b) => cmp(a, b) || stable(a, b);
  const byPopularity = (a, b) => (b.popularity || 0) - (a.popularity || 0);
  const byRating = (key) => (a, b) => {
    const delta = (b.sortableRatings?.[key] || 0) - (a.sortableRatings?.[key] || 0);
    return delta !== 0 ? delta : byPopularity(a, b);
  };

  switch (sortBy) {
    case 'title':
      return then((a, b) => String(a.title || '').localeCompare(String(b.title || '')));
    case 'release_date':
      return then((a, b) => String(b.releaseDate || '').localeCompare(String(a.releaseDate || '')));
    case 'release_date_asc':
      return then((a, b) => {
        // Undated titles sort last, matching the SQL CASE expression.
        const left = a.releaseDate || '';
        const right = b.releaseDate || '';
        if (!left && !right) return 0;
        if (!left) return 1;
        if (!right) return -1;
        return left.localeCompare(right);
      });
    case 'recently_added':
      return then((a, b) => String(b.addedAt || '').localeCompare(String(a.addedAt || '')));
    case 'runtime':
      // Shortest first; unknown lengths last, as in the SQL sort.
      return then((a, b) => {
        const left = a.runtime > 0 ? a.runtime : Infinity;
        const right = b.runtime > 0 ? b.runtime : Infinity;
        if (left === right) return byPopularity(a, b);
        return left < right ? -1 : 1;
      });
    case 'tmdb':
      return then(byRating('tmdb'));
    case 'imdb':
      return then(byRating('imdb'));
    case 'rotten_tomatoes':
      return then(byRating('rottenTomatoes'));
    case 'metacritic':
      return then(byRating('metacritic'));
    case 'popularity':
    default:
      return then(byPopularity);
  }
}

function createEmailTransporter() {
  if (!process.env.EMAIL_FROM || !process.env.EMAIL_PASS) return null;
  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.EMAIL_FROM, pass: process.env.EMAIL_PASS },
  });
}

async function sendResetEmail(toEmail, username, code) {
  const transporter = createEmailTransporter();
  if (!transporter) {
    if (process.env.NODE_ENV === 'production') {
      // Never the code itself: anyone who can read the logs could use it.
      console.error('[reset] no email sent: EMAIL_FROM and EMAIL_PASS are not set');
      return;
    }
    console.log(`[DEV] Password reset code for ${toEmail}: ${code}`);
    return;
  }
  await transporter.sendMail({
    from: `"WhatsOn" <${process.env.EMAIL_FROM}>`,
    to: toEmail,
    subject: 'WhatsOn — Password Reset Code',
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:auto">
        <h2 style="color:#e50914">WhatsOn</h2>
        <p>Hi ${username},</p>
        <p>Your password reset code is:</p>
        <h1 style="letter-spacing:8px;font-size:40px;color:#e50914;text-align:center">${code}</h1>
        <p>This code expires in <strong>15 minutes</strong>.</p>
        <p style="color:#999;font-size:12px">If you didn't request this, you can safely ignore this email.</p>
      </div>`,
  });
}

function createApp(db, { disableRateLimit = false, rateLimitMax = null } = {}) {
  const app = express();

  app.set('trust proxy', 1);

  // Modest value here, and worth being honest about why: this server answers
  // JSON to a native client and renders no HTML, so the headers that matter
  // most in helmet's set — CSP, and the framing and XSS protections — have no
  // page to protect. What it does buy is the rest: no `X-Powered-By` banner
  // advertising the stack, HSTS on the TLS the app is served over, and
  // `nosniff` on every response. `contentSecurityPolicy` is left off rather
  // than shipped as a default nothing here is written against.
  app.use(helmet({ contentSecurityPolicy: false }));

  const allowedOrigins = (process.env.FRONTEND_URL || 'http://localhost:3000')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  app.use(
    cors({
      origin: (origin, callback) => {
        const normalised = (origin || '').replace(/\/+$/, '');
        if (!origin || allowedOrigins.includes(normalised)) {
          callback(null, true);
        } else {
          // Tagged so the error handler can answer 403 rather than 500. A
          // misconfigured FRONTEND_URL is the most common deploy mistake here,
          // and it should read as a rejection, not a server fault.
          const error = new Error(`CORS: origin ${origin} not allowed`);
          error.status = 403;
          callback(error);
        }
      },
      credentials: true,
    })
  );
  // The diary upload carries a whole Letterboxd export as JSON — five CSVs,
  // which for a five-figure watch history runs past 2 MB before escaping. This
  // parser is mounted first and scoped to that one path; express.json marks the
  // request as read, so the global 2 MB parser below skips a body it already
  // consumed and every other route keeps the smaller ceiling.
  app.use('/letterboxd/diary', express.json({ limit: '16mb' }));
  app.use(express.json({ limit: '2mb' }));

  const authLimiter = disableRateLimit
    ? (_req, _res, next) => next()
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 20,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many attempts. Please try again later.' },
      });
  const catalogLimiter = disableRateLimit
    ? (_req, _res, next) => next()
    : rateLimit({
        windowMs: 60 * 1000,
        max: 120,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many catalog requests. Please try again later.' },
      });
  // Search fans out to TMDB — one search plus a detail request for each of up
  // to twenty results — so a client typing without a debounce could spend a
  // few thousand TMDB calls a minute and trip the breaker every other screen
  // depends on. Its own budget so a burst of typing cannot lock the reader
  // out of the catalog itself.
  const searchLimiter = disableRateLimit
    ? (_req, _res, next) => next()
    : rateLimit({
        windowMs: 60 * 1000,
        max: rateLimitMax ?? 40,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many searches. Please wait a moment and try again.' },
      });
  // Its own budget rather than a share of the catalog's, because the two
  // protect different things and would otherwise starve each other: a full
  // lookup run is a couple of hundred POSTs to /analytics/resolve, and if those
  // drew down the same counter, finishing a lookup would leave the reader
  // rate-limited out of the very page it was for.
  const analyticsLimiter = disableRateLimit
    ? (_req, _res, next) => next()
    : rateLimit({
        windowMs: 60 * 1000,
        // Overridable so a test can reach the ceiling in a handful of requests.
        // One that had to send a hundred and thirty would be slow enough to
        // change the timing of every suite running beside it, which is how a
        // test starts failing for reasons that have nothing to do with the code.
        max: rateLimitMax ?? 120,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many analytics requests. Please try again later.' },
      });

  // ── Health check ──────────────────────────────────────────────────────────
  app.get('/', (_req, res) => res.send('Backend is running'));

  // ── Register ──────────────────────────────────────────────────────────────
  app.post('/register', authLimiter, async (req, res) => {
    const { username, password, email } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password required' });
    }
    if (typeof username !== 'string' || username.trim().length < 3 || username.trim().length > 32) {
      return res.status(400).json({ error: 'Username must be 3–32 characters' });
    }
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
      return res.status(400).json({ error: 'Password must be 6–128 characters' });
    }
    const cleanUsername = username.trim().toLowerCase();
    const cleanEmail = email ? email.trim().toLowerCase() : null;
    if (cleanEmail && !EMAIL_PATTERN.test(cleanEmail)) {
      return res.status(400).json({ error: 'Invalid email address' });
    }
    const hash = await bcrypt.hash(password, 10);
    db.run(
      'INSERT INTO users (username, password, email) VALUES (?, ?, ?)',
      [cleanUsername, hash, cleanEmail],
      function (err) {
        if (err) {
          if (err.message && err.message.includes('UNIQUE')) {
            // Both username and email are unique; say which one collided so the
            // user can act on it. Password reset resolves an account by email,
            // so a shared address would make that flow ambiguous.
            return res.status(400).json({
              error: /email/i.test(err.message)
                ? 'An account already uses that email address'
                : 'Username already exists',
            });
          }
          return res.status(500).json({ error: 'Registration failed' });
        }
        const token = signUserToken({ id: this.lastID, username: cleanUsername, tokenVersion: 0 });
        res.json({ token });
      }
    );
  });

  // ── Login ─────────────────────────────────────────────────────────────────
  app.post('/login', authLimiter, (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password required' });
    }
    if (typeof username !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Invalid credentials' });
    }
    db.get('SELECT * FROM users WHERE username = ?', [username.trim().toLowerCase()], async (err, user) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      if (!user) {
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      const match = await bcrypt.compare(password, user.password);
      if (!match) {
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      const token = signUserToken({
        id: user.id,
        username: user.username,
        tokenVersion: user.token_version || 0,
      });
      res.json({ token });
    });
  });

  // ── Auth middleware ───────────────────────────────────────────────────────
  async function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) {
      return res.status(401).json({ error: 'Missing authentication token' });
    }

    // Verified synchronously: an async callback passed to jwt.verify returns a
    // promise the library ignores, so anything thrown inside it would surface
    // as an unhandled rejection instead of a response.
    let user;
    try {
      user = jwt.verify(token, JWT_SECRET);
    } catch {
      // 401, not 403: this means "authenticate", and it is what both clients
      // key their sign-out-and-retry behaviour off.
      return res.status(401).json({ error: 'Invalid or expired authentication token' });
    }

    // A valid signature alone isn't enough — a token minted before a password
    // change must stop working. Compare the version it carries with the stored
    // one, which also catches tokens for accounts that have since been deleted.
    let row;
    try {
      row = await getRow(db, 'SELECT token_version FROM users WHERE id = ?', [user.id]);
    } catch {
      return res.status(500).json({ error: 'Database error' });
    }
    if (!row) {
      return res.status(401).json({ error: 'Account no longer exists. Sign in again.' });
    }
    if ((user.tokenVersion || 0) !== (row.token_version || 0)) {
      return res.status(401).json({ error: 'Session ended. Sign in again.' });
    }

    req.user = user;
    next();
  }

  // ── Account GET ───────────────────────────────────────────────────────────
  app.get('/account', authenticateToken, (req, res) => {
    db.get('SELECT id, username, email, profile_pic FROM users WHERE id = ?', [req.user.id], (err, row) => {
      if (err || !row) return res.status(500).json({ error: 'Database error' });
      res.json({
        id: row.id,
        username: row.username,
        email: row.email || '',
        profilePic: row.profile_pic || null,
      });
    });
  });

  /** Whether `password` is this account's. False, never a throw, for anything that isn't text. */
  async function passwordMatches(userId, password) {
    if (typeof password !== 'string' || !password) return false;
    const row = await getRow(db, 'SELECT password FROM users WHERE id = ?', [userId]);
    return row ? bcrypt.compare(password, row.password) : false;
  }

  // ── Account DELETE ────────────────────────────────────────────────────────
  // A POST because it carries the password, which some proxies drop from the
  // body of a DELETE. A wrong password answers 400: the app reads 401 and 403
  // as a dead session and would sign the reader out.
  app.post('/account/delete', authLimiter, authenticateToken, async (req, res) => {
    const userId = req.user.id;
    try {
      if (!(await passwordMatches(userId, req.body?.password))) {
        return res.status(400).json({ error: 'That password is incorrect' });
      }
      await withTransaction(db, async () => {
        // Found rather than listed, so a table added later is not forgotten.
        const tables = await getRows(
          db,
          `SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c
            WHERE m.type = 'table' AND c.name = 'user_id'`
        );
        for (const { name } of tables) {
          // What AI calls cost stays, without the account, so that deleting an
          // account does not hand its share of the monthly budget back.
          const sql = name === 'ai_usage'
            ? 'UPDATE ai_usage SET user_id = NULL WHERE user_id = ?'
            : `DELETE FROM "${name}" WHERE user_id = ?`;
          await runSql(db, sql, [userId]);
        }
        await runSql(db, 'DELETE FROM users WHERE id = ?', [userId]);
      });
      invalidateDiary(db, userId);
      res.json({ success: true });
    } catch (e) {
      console.error('[account] delete failed:', e.message);
      res.status(500).json({ error: 'Your account could not be deleted. Please try again.' });
    }
  });

  // ── Account PUT ───────────────────────────────────────────────────────────
  app.put('/account', authenticateToken, async (req, res) => {
    const { username, email, profilePic, currentPassword } = req.body || {};
    // The app sends `newPassword`. Reading only `password` meant changing it
    // there answered "Saved" and changed nothing.
    const password = req.body?.newPassword ?? req.body?.password;
    const updates = [];
    const values = [];
    let usernameChangedTo = null;
    // Set when the password changes: every previously issued token carries the
    // old value and stops verifying, so changing a password ends other sessions.
    let nextTokenVersion = null;

    if (username !== undefined) {
      const cleaned = String(username).trim().toLowerCase();
      if (cleaned.length < 3 || cleaned.length > 32) {
        return res.status(400).json({ error: 'Username must be 3–32 characters' });
      }
      updates.push('username = ?');
      values.push(cleaned);
      usernameChangedTo = cleaned;
    }

    if (email !== undefined) {
      if (email && !EMAIL_PATTERN.test(email)) {
        return res.status(400).json({ error: 'Invalid email address' });
      }
      updates.push('email = ?');
      values.push(email ? email.trim().toLowerCase() : null);
    }

    if (profilePic !== undefined) {
      if (profilePic && !profilePic.startsWith('data:image/')) {
        return res.status(400).json({ error: 'Profile picture must be a valid image data URI' });
      }
      updates.push('profile_pic = ?');
      values.push(profilePic || null);
    }

    if (password !== undefined) {
      if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
        return res.status(400).json({ error: 'Password must be 6–128 characters' });
      }
      if (!(await passwordMatches(req.user.id, currentPassword))) {
        return res.status(400).json({ error: 'Your current password is incorrect' });
      }
      const hash = await bcrypt.hash(password, 10);
      updates.push('password = ?');
      values.push(hash);

      let current;
      try {
        current = await getRow(db, 'SELECT token_version FROM users WHERE id = ?', [req.user.id]);
      } catch {
        return res.status(500).json({ error: 'Update failed' });
      }
      if (!current) {
        return res.status(401).json({ error: 'Account no longer exists. Sign in again.' });
      }
      nextTokenVersion = (current.token_version || 0) + 1;
      updates.push('token_version = ?');
      values.push(nextTokenVersion);
    }

    if (!updates.length) {
      return res.status(400).json({ error: 'No fields to update' });
    }
    values.push(req.user.id);

    db.run(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, values, function (err) {
      if (err) {
        if (err.message && err.message.includes('UNIQUE')) {
          return res.status(400).json({
            error: /email/i.test(err.message)
              ? 'An account already uses that email address'
              : 'Username already taken',
          });
        }
        return res.status(500).json({ error: 'Update failed' });
      }
      if (this.changes === 0) {
        return res.status(401).json({ error: 'Account no longer exists. Sign in again.' });
      }
      const response = { success: true };
      // Re-issue whenever a claim this token carries has changed, so the caller
      // isn't logged out by the change it just made.
      if (usernameChangedTo || nextTokenVersion !== null) {
        response.token = signUserToken({
          id: req.user.id,
          username: usernameChangedTo || req.user.username,
          tokenVersion: nextTokenVersion !== null ? nextTokenVersion : req.user.tokenVersion,
        });
      }
      res.json(response);
    });
  });

  // ── Platforms GET ─────────────────────────────────────────────────────────
  app.get('/platforms', authenticateToken, (req, res) => {
    db.get('SELECT platforms, languages FROM users WHERE id = ?', [req.user.id], (err, row) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      if (!row) {
        return res.status(401).json({ error: 'Account no longer exists. Sign in again.' });
      }
      let stored = [];
      let languages = [];
      try { stored = JSON.parse(row.platforms); } catch { stored = []; }
      try { languages = JSON.parse(row.languages || '[]'); } catch { languages = []; }

      // Answered canonically, because the clients write whatever comes back
      // straight into their own saved selection — so handing back a key this
      // server no longer recognises is how a stale one survives a migration.
      const platforms = normalizePlatformKeys(stored);
      if (platforms.length !== stored.length || platforms.some((k, i) => k !== stored[i])) {
        // Healed on read rather than by a one-off repair: a repair marks itself
        // done, and anything that writes the column afterwards puts the bad key
        // straight back. This is the path every launch takes.
        db.run(
          'UPDATE users SET platforms = ? WHERE id = ?',
          [JSON.stringify(platforms), req.user.id],
          (updateErr) => {
            if (updateErr) {
              console.warn('[platforms] could not rewrite a stale selection:', updateErr.message);
            }
          }
        );
      }
      res.json({ platforms, languages });
    });
  });

  // ── Platforms PUT ─────────────────────────────────────────────────────────
  app.put('/platforms', authenticateToken, (req, res) => {
    const { platforms, languages } = req.body || {};
    if (!Array.isArray(platforms)) {
      return res.status(400).json({ error: 'Platforms must be an array' });
    }
    if (languages !== undefined && !Array.isArray(languages)) {
      return res.status(400).json({ error: 'Languages must be an array' });
    }
    // Stored canonically. Without this the column is whatever the client sent:
    // an older build still naming VOD `pvod` wrote a key that no provider list,
    // no catalog scope and no service filter recognises, and the selection then
    // looked saved while matching nothing at all.
    const storedPlatforms = normalizePlatformKeys(platforms);

    // What was picked before, to tell an addition from a removal below.
    db.get('SELECT platforms FROM users WHERE id = ?', [req.user.id], (readErr, before) => {
      let previous = [];
      try { previous = normalizePlatformKeys(JSON.parse(before?.platforms || '[]')); } catch { previous = []; }
      const added = storedPlatforms.some((key) => !previous.includes(key));

      // UPDATE, not upsert: a token for a deleted account must not recreate it.
      db.run(
        'UPDATE users SET platforms = ?, languages = ? WHERE id = ?',
        [
          JSON.stringify(storedPlatforms),
          JSON.stringify(Array.isArray(languages) ? languages : []),
          req.user.id,
        ],
        function (err) {
          if (err) return res.status(500).json({ error: 'Update failed' });
          if (this.changes === 0) {
            return res.status(401).json({ error: 'Account no longer exists. Sign in again.' });
          }
          // A saved title's availability is computed against the selection — "on
          // Netflix" only means something to someone who has Netflix — so changing
          // the selection makes every cached row an answer to the wrong question.
          //
          // Marked rather than deleted, and the re-fetch is lazy on the next read,
          // so saving your services never blocks on a walk of the whole watchlist.
          //
          // Only an added service needs it. Reads trim every row to the current
          // selection, so a removal is right at once; re-asking TMDB about the
          // whole list for one made the next read slow enough that the widget
          // gave up and kept showing the service just removed.
          if (added || readErr) {
            invalidateWatchlistAvailability(db, req.user.id)
              .catch((e) => console.error('[platforms] could not invalidate availability:', e.message));
          }
          res.json({ success: true });
        }
      );
    });
  });

  // ── Title details (cast, crew, etc.) ─────────────────────────────────────
  /**
   * The title sheet's payload, in the shape the app decodes.
   *
   * The cache keeps people as `{ id, name }` — the analytics page groups a
   * history by who someone is, and a name is not an identity. But the app's
   * `TitleDetails` declares `directors: [String]?`, and a Swift optional only
   * forgives a missing key: an array of objects throws, and the throw takes the
   * cast, genres, runtime and tagline down with it. Every sheet said "Could not
   * load cast & details." from the moment payloads started being cached with ids.
   *
   * Translated here rather than in the cache so analytics keeps its ids, and so
   * builds already on people's phones work without an update. Both shapes are
   * accepted, because payloads cached before the change are still served.
   */
  async function readDetailRatings(details) {
    const ratings = {
      tmdb: typeof details?.voteAverage === 'number' && details.voteAverage > 0 ? details.voteAverage : null,
      imdb: null,
      rottenTomatoes: null,
      metacritic: null,
    };
    const imdbId = details?.imdbId;
    if (!imdbId) return ratings;
    try {
      const row = await getRow(
        db,
        'SELECT rating_imdb, rating_rt, rating_meta FROM title_ratings WHERE imdb_id = ?',
        [imdbId]
      );
      const clean = (value) => (value && value !== 'N/A' ? value : null);
      ratings.imdb = clean(row?.rating_imdb);
      ratings.rottenTomatoes = clean(row?.rating_rt);
      ratings.metacritic = clean(row?.rating_meta);
    } catch (e) {
      console.warn('[details] ratings lookup failed:', e.message);
    }
    return ratings;
  }

  const toClientDetails = (details) => {
    if (!details || !Array.isArray(details.directors)) return details;
    const directors = details.directors
      .map((d) => (typeof d === 'string' ? d : d?.name))
      .filter((name) => typeof name === 'string' && name);
    return { ...details, directors };
  };

  app.get('/titles/:mediaType/:tmdb_id/details', authenticateToken, async (req, res) => {
    const { mediaType } = req.params;
    if (!['movie', 'tv'].includes(mediaType)) {
      return res.status(400).json({ error: 'mediaType must be movie or tv' });
    }
    // This value becomes a path segment in the outbound TMDB URL. Express
    // decodes %2F in route params and the URL parser then resolves `..`, so an
    // unvalidated id lets a caller steer the request to another TMDB endpoint.
    const tmdb_id = parseInt(req.params.tmdb_id, 10);
    if (!Number.isInteger(tmdb_id) || tmdb_id <= 0 || String(tmdb_id) !== req.params.tmdb_id) {
      return res.status(400).json({ error: 'tmdb_id must be a positive integer' });
    }
    try {
      // Served from title_details_cache whenever it has been fetched before —
      // which, after the first open, is always. TMDB is only asked again when
      // the refresh button explicitly asks it to be.
      const details = await getTitleDetails(db, mediaType, tmdb_id);

      // Watchmode rides along on the one screen where a per-title call is
      // affordable. Its quota is a lifetime figure, so it is asked only about
      // titles someone has actually opened, and never in a loop over a library.
      // A null answer — no entry, no key, quota spent — must not stop the sheet
      // opening, so it is attached only when there is something to attach.
      let watchmode = null;
      try {
        watchmode = await getWatchmodeDetails(db, mediaType, tmdb_id);
      } catch (e) {
        console.warn('[watchmode] lookup failed:', e.message);
      }

      // Every score the server already holds for this title, so the sheet can
      // show them however it was opened. It used to show only the ratings the
      // screen that opened it happened to carry — which for a recommendation
      // card, a Tonight pick or a person page was none. Read from the shared
      // ratings cache only: opening a title never spends an OMDB request.
      const payload = { ...toClientDetails(details), ratings: await readDetailRatings(details) };
      res.json(watchmode ? { ...payload, watchmode } : payload);
    } catch (e) {
      res.status(500).json({ error: 'Failed to fetch title details', details: e.message });
    }
  });

  // ── Person filmography on streaming ──────────────────────────────────────
  //
  // `:person` is a TMDB id, or one of the identity keys the analytics page
  // uses — `p:<id>` where the import resolved one, `n:<name>` where it did not.
  // `?role=director` asks for that person's directing work specifically, which
  // is the difference between the Directors lens answering with what someone
  // directed and answering with the cameos they turned up in.
  app.get('/titles/person/:person', catalogLimiter, authenticateToken, async (req, res) => {
    const person = String(req.params.person || '').trim();
    if (!person) return res.status(400).json({ error: 'Invalid person' });

    const role = typeof req.query.role === 'string' ? req.query.role.toLowerCase() : null;
    const region = req.query.region || DEFAULT_REGION;

    let row;
    try {
      row = await getRow(db, 'SELECT platforms, languages FROM users WHERE id = ?', [req.user.id]);
    } catch {
      return res.status(500).json({ error: 'Database error' });
    }
    if (!row) return res.status(401).json({ error: 'Account no longer exists. Sign in again.' });

    let platforms = [];
    let languages = [];
    try { platforms = normalizePlatformKeys(JSON.parse(row.platforms || '[]')); } catch { platforms = []; }
    try { languages = JSON.parse(row.languages || '[]'); } catch { languages = []; }

    // Your own history with them: what you've seen of theirs and how you rated
    // it, in the role they were opened in, and your rating on any streaming
    // title you've already seen. Read from the diary the stats page uses, so
    // the counts agree with the lens the name was tapped in. A failure here
    // costs the extra, never the page.
    let diary = null;
    try { diary = await readDiary(db, req.user.id); } catch { diary = null; }
    const refId = /^p:(\d+)$/.exec(person)?.[1] || (/^\d+$/.test(person) ? person : null);
    const refName = person.startsWith('n:') ? person.slice(2) : null;
    const seenWith = (personId, personName) => (diary
      ? personHistory(diary, { personId: personId || refId, name: refName || personName, role })
      : null);

    // Nothing selected is not an empty filmography, and saying "not on your
    // services" when there are no services is the wrong sentence.
    if (!platforms.length) {
      return res.json({ items: [], personId: null, personName: null, noPlatforms: true, watched: seenWith(null, null) });
    }

    try {
      const result = await getPersonTitlesOnPlatforms(db, {
        person, role, platforms, languages, region,
      });
      const mine = diary ? ratingsByMovie(diary) : new Map();
      const seenIds = new Set(diary
        ? diary.filter((r) => /^movie-\d+$/.test(r.itemId || '')).map((r) => Number(r.itemId.slice(6)))
        : []);
      const items = (result.items || []).map((item) => (item.mediaType === 'movie' && seenIds.has(Number(item.tmdbId))
        ? { ...item, seen: true, myRating: mine.has(Number(item.tmdbId)) ? mine.get(Number(item.tmdbId)) : null }
        : item));
      res.json({ ...result, items, watched: seenWith(result.personId, result.personName) });
    } catch (e) {
      if (e instanceof TmdbUnavailableError || isTmdbUnavailable()) {
        return res.status(503).json({ error: 'TMDB is not answering right now. Try again shortly.' });
      }
      res.status(500).json({ error: 'Failed to fetch person titles', details: e.message });
    }
  });

  // ── Catalog status ────────────────────────────────────────────────────────
  app.get('/catalog-status', catalogLimiter, authenticateToken, (req, res) => {
    db.get('SELECT platforms, languages FROM users WHERE id = ?', [req.user.id], (err, row) => {
      if (err || !row) return res.status(500).json({ error: 'Database error' });
      let platforms = [];
      let languages = [];
      try { platforms = normalizePlatformKeys(JSON.parse(row.platforms || '[]')); } catch { /* ignore */ }
      try { languages = JSON.parse(row.languages || '[]'); } catch { /* ignore */ }
      const scopeKey = buildScopeKey(platforms, DEFAULT_REGION, languages);
      db.get(
        'SELECT last_synced_at, item_count FROM catalog_cache_state WHERE scope_key = ?',
        [scopeKey],
        (err2, state) => {
          if (err2) return res.status(500).json({ error: 'Database error' });
          res.json({
            lastSyncedAt: state?.last_synced_at || null,
            itemCount: state?.item_count || 0,
          });
        }
      );
    });
  });

  // ── Catalog force-refresh ─────────────────────────────────────────────────
  app.post('/catalog/refresh', catalogLimiter, authenticateToken, (req, res) => {
    db.get('SELECT platforms, languages FROM users WHERE id = ?', [req.user.id], (err, row) => {
      if (err || !row) return res.status(500).json({ error: 'Database error' });
      let platforms = [], languages = [];
      try { platforms = normalizePlatformKeys(JSON.parse(row.platforms || '[]')); } catch { /* ignore */ }
      try { languages = JSON.parse(row.languages || '[]'); } catch { /* ignore */ }
      if (platforms.length === 0) {
        return res.status(400).json({ error: 'No streaming services configured. Add services first.' });
      }
      const scopeKey = buildScopeKey(platforms, DEFAULT_REGION, languages);
      // Invalidate cache so syncScope treats it as stale, then fire in background
      db.run(
        'UPDATE catalog_cache_state SET last_synced_at = NULL WHERE scope_key = ?',
        [scopeKey],
        (err2) => {
          if (err2) return res.status(500).json({ error: 'Database error' });
          // This button is now the only thing in the app that calls TMDB for
          // data it already has. So it has to refresh everything that can go
          // stale, not just the catalog: the saved-title availability rows and
          // the schedules behind Currently Watching go with it.
          const userId = req.user.id;
          Promise.all([
            syncScope(db, { platforms, languages, region: DEFAULT_REGION, forceRatingsRefresh: true }),
            invalidateWatchlistAvailability(db, userId),
            refreshSeriesSchedules(db, userId),
          ]).catch((e) => console.error('[catalog/refresh] background sync failed:', e));
          res.json({ success: true, message: 'Catalog refresh started' });
        }
      );
    });
  });

  // ── Watched list GET ──────────────────────────────────────────────────────
  app.get('/watched', authenticateToken, (req, res) => {
    db.all(
      'SELECT * FROM watched_items WHERE user_id = ? ORDER BY watched_at DESC',
      [req.user.id],
      (err, rows) => {
        if (err) return res.status(500).json({ error: 'Database error' });
        res.json({
          items: (rows || []).map((r) => ({
            itemId: r.item_id,
            mediaType: r.media_type,
            title: r.title,
            posterUrl: r.poster_url,
            watchedAt: r.watched_at,
          })),
        });
      }
    );
  });

  // ── Watched list POST ─────────────────────────────────────────────────────
  app.post('/watched', authenticateToken, async (req, res) => {
    const { itemId, mediaType, title, posterUrl } = req.body || {};
    if (!itemId) return res.status(400).json({ error: 'itemId required' });
    try {
      let added = false;
      let movedFrom = [];
      await withTransaction(db, async () => {
        const result = await runSql(
          db,
          'INSERT OR IGNORE INTO watched_items (user_id, item_id, media_type, title, poster_url) VALUES (?, ?, ?, ?, ?)',
          [req.user.id, itemId, mediaType || null, title || null, posterUrl || null]
        );
        added = result.changes > 0;
        // Seen it. That supersedes both meaning to see it and being part-way
        // through it, so the title leaves whichever of those it was in.
        movedFrom = await claimForList(db, req.user.id, itemId, 'watched');
      });
      res.json({ success: true, added, movedFrom });
    } catch {
      res.status(500).json({ error: 'Database error' });
    }
  });

  // ── Watched list CLEAR ────────────────────────────────────────────────────
  // Registered before the /:item_id route so "/watched" is not read as an item.
  app.delete('/watched', authenticateToken, (req, res) => {
    db.run('DELETE FROM watched_items WHERE user_id = ?', [req.user.id], function (err) {
      if (err) return res.status(500).json({ error: 'Database error' });
      res.json({ success: true, removed: this.changes });
    });
  });

  // ── Watched list DELETE ───────────────────────────────────────────────────
  app.delete('/watched/:item_id', authenticateToken, (req, res) => {
    const itemId = decodeURIComponent(req.params.item_id);
    db.run(
      'DELETE FROM watched_items WHERE user_id = ? AND item_id = ?',
      [req.user.id, itemId],
      function (err) {
        if (err) return res.status(500).json({ error: 'Database error' });
        res.json({ success: true });
      }
    );
  });

  /**
   * Fill in `item_id` for diary rows whose film is already known.
   *
   * `title_lookup_cache` is shared across every user and never expires for a
   * hit, so a film someone has resolved once never needs resolving again — but
   * an import writes fresh rows with a NULL `item_id`, which made every
   * re-upload look like a full backfill. Re-uploading a 1,782-film export
   * reported 1,782 films to look up when only the handful added since the last
   * export were actually unknown.
   *
   * The cost was never TMDB calls — those were already served from cache — it
   * was thirty round trips of pure database work and a progress bar implying
   * the whole history was being fetched again.
   *
   * Pure SQL, no network. Safe to call as often as you like.
   */
  async function adoptCachedResolutions(db, userId) {
    // Watchlist rows are included. They were excluded when the only thing an
    // id was good for was the analytics page, which does not report on them —
    // but an id is also what puts a saved film on the actual watchlist, and a
    // cache hit costs nothing.
    const unresolved = await getRows(
      db,
      `SELECT DISTINCT film_key, name, year FROM letterboxd_entries
        WHERE user_id = ? AND item_id IS NULL`,
      [userId]
    );
    if (!unresolved.length) return 0;

    // film_key and the lookup key are built by different functions, so the two
    // are mapped here rather than joined on in SQL.
    const byLookupKey = new Map();
    for (const row of unresolved) byLookupKey.set(lookupKeyFor(row.name, row.year), row.film_key);

    const keys = [...byLookupKey.keys()];
    const known = [];
    const freshMisses = new Date(Date.now() - NEGATIVE_LOOKUP_TTL_MS).toISOString();
    // SQLite's default parameter ceiling is 999; a large history needs chunking.
    for (let i = 0; i < keys.length; i += 500) {
      const chunk = keys.slice(i, i + 500);
      const rows = await getRows(
        db,
        `SELECT lookup_key, item_id FROM title_lookup_cache
          WHERE lookup_key IN (${chunk.map(() => '?').join(',')})
            AND (item_id IS NOT NULL OR resolved_at > ?)`,
        [...chunk, freshMisses]
      );
      known.push(...rows);
    }
    if (!known.length) return 0;

    // A recent miss is adopted too, as the empty-string marker. A re-import
    // rewrites every row with a null id, so without this the films the database
    // has nothing for come back as pending each time and the page offers a
    // lookup that can only fail again. The cache's TTL still governs when they
    // are genuinely retried.
    await withTransaction(db, async () => {
      for (const row of known) {
        await runSql(
          db,
          'UPDATE letterboxd_entries SET item_id = ? WHERE user_id = ? AND film_key = ?',
          [row.item_id ?? '', userId, byLookupKey.get(row.lookup_key)]
        );
      }
    });
    // Those UPDATEs changed the rows a cached diary was built from.
    invalidateDiary(db, userId);
    // Only real matches count as "already known" — a remembered miss is not
    // work the user gets to skip, and reporting it as such overstates the import.
    return known.filter((row) => row.item_id).length;
  }

  // ── Letterboxd diary ──────────────────────────────────────────────────────
  //
  // The whole export in one upload. The client hands over every CSV it found;
  // this merges them, and the merged result *replaces* the user's diary, because
  // a fresh export is the complete truth about their history and anything left
  // from a previous upload is by definition stale.

  app.post('/letterboxd/diary', authenticateToken, async (req, res) => {
    const { files } = req.body || {};
    if (!Array.isArray(files) || !files.length) {
      return res.status(400).json({ error: 'files array required' });
    }
    if (files.length > 20) {
      return res.status(400).json({ error: 'Too many files — a Letterboxd export has fewer than twenty' });
    }

    let parsed;
    try {
      parsed = readExport(files);
    } catch (e) {
      return res.status(400).json({ error: 'Could not read those CSVs', details: e.message });
    }
    if (!parsed.entries.length && !parsed.watchlist.length) {
      return res.status(400).json({
        error: 'No films found. Upload the folder from your Letterboxd export, not a single file.',
        files: parsed.files,
      });
    }

    try {
      await withTransaction(db, async () => {
        await runSql(db, 'DELETE FROM letterboxd_entries WHERE user_id = ?', [req.user.id]);
        for (const entry of parsed.entries) {
          await runSql(
            db,
            `INSERT INTO letterboxd_entries
               (user_id, name, year, film_key, rating, watched_on, is_rewatch, tags_json, uri, source,
                has_review, is_liked)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              req.user.id, entry.name, entry.year, filmKey(entry.name, entry.year),
              entry.rating, entry.watchedOn, entry.isRewatch,
              JSON.stringify(entry.tags), entry.uri, entry.source,
              entry.hasReview ? 1 : 0, entry.isLiked ? 1 : 0,
            ]
          );
        }
        // watchlist.csv used to be parsed, counted in the response, and then
        // dropped on the floor. It is the only file that says what the user
        // *means* to watch, so it is stored too — under its own source, which
        // every watched-history query excludes.
        for (const entry of parsed.watchlist) {
          await runSql(
            db,
            `INSERT INTO letterboxd_entries
               (user_id, name, year, film_key, uri, source)
             VALUES (?, ?, ?, ?, ?, 'watchlist')`,
            [req.user.id, entry.name, entry.year, filmKey(entry.name, entry.year), entry.uri]
          );
        }
      });
      // The history this user's cached diary was built from no longer exists.
      invalidateDiary(db, req.user.id);
    } catch (e) {
      console.error('[letterboxd] diary import failed:', e.message);
      return res.status(500).json({ error: 'Could not save your diary' });
    }

    // Before answering, adopt every resolution the shared cache already holds,
    // so `pending` counts films genuinely new to the service rather than films
    // new to this row.
    let adopted = 0;
    try {
      adopted = await adoptCachedResolutions(db, req.user.id);
    } catch (e) {
      // Not fatal: the resolve step would pick these up anyway, just slower.
      console.warn('[letterboxd] could not adopt cached resolutions:', e.message);
    }

    res.json({ success: true, ...parsed.stats, alreadyKnown: adopted, files: parsed.files });
  });

  // No date range. It filtered on watched_on while keeping undated rows, so
  // "2024 in review" would have answered with every undated film in the history
  // alongside the 2024 ones — and on a real export all but a few dozen films are
  // undated. A filter that silently keeps almost everything is worse than none.
  // Rate limited like the catalog routes, and for a stronger reason: building
  // the page is the most expensive thing this server does, and the work is
  // synchronous, so an unthrottled caller does not just slow itself down — it
  // holds the event loop and every other request behind it.
  app.get('/analytics', analyticsLimiter, authenticateToken, async (req, res) => {
    try {
      // One endpoint, two knobs. `dimension` picks the lens; the rest of the
      // query string narrows the history, and drilling into a director is just
      // that filter being added — so there is no separate drill-down route to
      // keep in step.
      res.json(await computeAnalytics(db, req.user.id, {
        dimension: req.query.dimension,
        filters: parseFilters(req.query),
        // How the lens is ordered, and how much evidence an entry needs before
        // it is ranked at all. Both are validated inside computeAnalytics.
        sort: req.query.sort,
        minFilms: req.query.minFilms,
      }));
    } catch (e) {
      console.error('[analytics] failed:', e.message);
      res.status(500).json({ error: 'Could not build your analytics', details: e.message });
    }
  });

  /**
   * A film is outstanding until its *details* are cached, not merely until it
   * has a TMDB id.
   *
   * The distinction is the whole point of the lookup: genres, directors and
   * cast live in `title_details_cache`, and an id on its own contributes
   * nothing to the page. Ids arrive by two routes that skip the details — a
   * watched-list import, which caches ids as a side effect, and adoption of
   * another account's earlier work — so a history can be fully "resolved" by
   * id while every section that needs TMDB is still empty.
   *
   * Excluded are the films the lookup has already answered on for good: the
   * empty-string marker for a name TMDB has nothing under, and a `tv-` id,
   * which the film details cache will never hold. Both would otherwise be
   * retried on every batch forever.
   */
  const PENDING_FILM_FILTER = `
       FROM letterboxd_entries e
       -- Joined on the integer id rather than a string built from it, so this
       -- can seek the primary key instead of scanning the whole details cache
       -- once per diary row. See the note in analytics.js readDiary.
       LEFT JOIN title_details_cache d
              ON d.media_type = 'movie'
             AND e.item_id LIKE 'movie-%'
             AND d.tmdb_id = CAST(SUBSTR(e.item_id, 7) AS INTEGER)
      WHERE e.user_id = ?
        -- Outstanding means "details this page can use", which is not the same
        -- as "any details at all". A row cached before the crew, keywords and
        -- reach fields were kept is complete for the detail sheet and blank for
        -- half the analytics page, and nothing sweeps the cache — so unless the
        -- queue treats it as work, a library resolved before today would never
        -- pick those fields up. Matched on the stored text because this runs per
        -- row in SQL and cannot parse the blob; see PAYLOAD_SENTINEL_KEY.
        AND (d.tmdb_id IS NULL OR d.payload_json NOT LIKE '%"' || ? || '"%')
        AND (e.item_id IS NULL OR e.item_id LIKE 'movie-%')
        -- Watchlist rows share this table but are not watched history. Counting
        -- them here would make the lookup offer to resolve a queue the page
        -- never reports on, on top of the films it does.
        AND (e.source IS NULL OR e.source <> 'watchlist')`;

  /**
   * Watchlist rows still waiting on a title search.
   *
   * They need far less than a diary row does — an id, and nothing else. The
   * analytics page never reports on them, so genres, crew and keywords would be
   * fetched for nothing. What the id is for is putting the film on the actual
   * watchlist, which is what `syncWatchlistFromExport` does with it.
   *
   * The empty string is the marker for a name TMDB has nothing under, so a row
   * carrying it is finished, not pending.
   */
  const PENDING_WATCHLIST_FILTER = `
       FROM letterboxd_entries e
      WHERE e.user_id = ?
        AND e.source = 'watchlist'
        AND e.item_id IS NULL`;

  async function countPendingFilms(userId) {
    const [{ pending = 0 } = {}] = await getRows(
      db,
      `SELECT COUNT(*) AS pending FROM (
         SELECT e.film_key ${PENDING_FILM_FILTER} GROUP BY e.film_key
       )`,
      [userId, PAYLOAD_SENTINEL_KEY]
    );
    return pending;
  }

  async function countPendingWatchlist(userId) {
    const [{ pending = 0 } = {}] = await getRows(
      db,
      `SELECT COUNT(*) AS pending FROM (
         SELECT e.film_key ${PENDING_WATCHLIST_FILTER} GROUP BY e.film_key
       )`,
      [userId]
    );
    return pending;
  }

  /**
   * Put the resolved half of an imported watchlist onto the actual watchlist.
   *
   * `watchlist.csv` used to reach `letterboxd_entries` and stop there. It was
   * counted in the import's response, so the import looked like it had worked,
   * but the rows were never searched and never reached `watchlist_items` — the
   * table the Watchlist tab reads and the table For You excludes against. A
   * user who imported their whole export got a watchlist stat on the analytics
   * page and an empty Watchlist tab, and kept being recommended films they had
   * already saved.
   *
   * Idempotent, and safe to call after every batch: it inserts whatever is
   * resolved and not yet there.
   *
   * Two rules, both deliberate:
   *
   *  - Films only. Letterboxd has nothing else, so a `tv-` id here is a
   *    mis-resolution rather than a television programme someone saved.
   *  - A film already watched, or already part-watched, is skipped rather than
   *    moved. This is a bulk restatement — nobody pressed anything for these
   *    titles — and a stale export naming a thousand films you have since seen
   *    must not delete a thousand rows of history. See `claimForImport`.
   *
   * The insert is additive: a re-import adds what is new and leaves titles the
   * user saved by hand alone. Replacing is what the per-file import in Settings
   * is for, and it asks first.
   */
  async function syncWatchlistFromExport(db, userId) {
    const { changes: added } = await runSql(
      db,
      `INSERT OR IGNORE INTO watchlist_items (user_id, item_id, media_type, title, poster_url)
       SELECT DISTINCT e.user_id, e.item_id, c.media_type, c.title, c.poster_url
         FROM letterboxd_entries e
         JOIN title_lookup_cache c ON c.item_id = e.item_id
        WHERE e.user_id = ?
          AND e.source = 'watchlist'
          AND e.item_id LIKE 'movie-%'
          AND NOT EXISTS (
            SELECT 1 FROM watched_items w
             WHERE w.user_id = e.user_id AND w.item_id = e.item_id)
          AND NOT EXISTS (
            SELECT 1 FROM currently_watching cw
             WHERE cw.user_id = e.user_id AND cw.item_id = e.item_id)`,
      [userId]
    );

    // Reported rather than silently dropped: "12 of these are already in your
    // watched history" is information, and its absence is what made the old
    // behaviour feel like a bug.
    const [{ skipped = 0 } = {}] = await getRows(
      db,
      `SELECT COUNT(DISTINCT e.item_id) AS skipped
         FROM letterboxd_entries e
        WHERE e.user_id = ?
          AND e.source = 'watchlist'
          AND e.item_id LIKE 'movie-%'
          AND EXISTS (
            SELECT 1 FROM watched_items w
             WHERE w.user_id = e.user_id AND w.item_id = e.item_id)`,
      [userId]
    );
    return { added, skippedAlreadyWatched: skipped };
  }

  /**
   * Search one batch of imported watchlist rows, then sync what resolved.
   *
   * Split out from the diary batch below because the two want different work:
   * a diary row needs genres, crew and keywords before the analytics page can
   * say anything about it, and a saved film needs an id and nothing else.
   */
  async function resolveWatchlistBatch(userId, limit) {
    const rows = await getRows(
      db,
      `SELECT e.film_key, MIN(e.name) AS name, MIN(e.year) AS year
         ${PENDING_WATCHLIST_FILTER}
        GROUP BY e.film_key
        LIMIT ?`,
      [userId, limit]
    );

    if (rows.length) {
      const matches = await resolveImportBatch(db, rows.map(({ name, year }) => ({ name, year })));
      await withTransaction(db, async () => {
        for (let i = 0; i < rows.length; i++) {
          // An outage leaves the row NULL so the next batch tries again. Writing
          // the miss marker here would retire a film over a dropped connection.
          if (matches[i] === LOOKUP_UNAVAILABLE) continue;
          await runSql(
            db,
            `UPDATE letterboxd_entries SET item_id = ?
              WHERE user_id = ? AND film_key = ? AND source = 'watchlist'`,
            [matches[i]?.itemId || '', userId, rows[i].film_key]
          );
        }
      });
    }

    // Run even when this batch searched nothing: rows resolved by an earlier
    // batch, or adopted from another user's lookup, still need putting on the
    // list.
    const synced = await syncWatchlistFromExport(db, userId);
    return { resolved: synced.added, skippedAlreadyWatched: synced.skippedAlreadyWatched };
  }

  /**
   * Fill in genre and people data for films the diary has never resolved.
   *
   * Deliberately batched and resumable rather than one long request: a large
   * history is thousands of films, and the client shows progress by calling
   * this until `pending` reaches zero. Nothing here runs on a timer — it only
   * happens because someone pressed the button.
   */
  app.post('/analytics/resolve', catalogLimiter, authenticateToken, async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.body?.limit, 10) || 60, 1), 200);
    try {
      // Another user may have resolved some of these since the import.
      await adoptCachedResolutions(db, req.user.id);

      const pendingRows = await getRows(
        db,
        `SELECT e.film_key, e.name, e.year, MAX(e.item_id) AS item_id
           ${PENDING_FILM_FILTER}
          GROUP BY e.film_key
          LIMIT ?`,
        [req.user.id, PAYLOAD_SENTINEL_KEY, limit]
      );
      // The watchlist half of the backlog. Cheaper than a diary row — a search
      // and nothing more — so it rides along with every batch rather than
      // needing a queue of its own.
      const savedProgress = await resolveWatchlistBatch(req.user.id, limit);

      if (!pendingRows.length) {
        return res.json({
          resolved: savedProgress.resolved,
          failed: 0,
          pending: (await countPendingFilms(req.user.id)) + (await countPendingWatchlist(req.user.id)),
          watchlist: savedProgress,
          unavailable: isTmdbUnavailable(),
        });
      }

      // Rows that already carry an id skip the search and go straight to the
      // details fetch — that is the half of the work they are missing.
      const needsSearch = pendingRows.filter((row) => !row.item_id);
      const matches = needsSearch.length
        ? await resolveImportBatch(db, needsSearch.map(({ name, year }) => ({ name, year })))
        : [];

      // One transaction for the batch. Standalone UPDATEs each committed on
      // their own, so a full batch paid up to two hundred separate commits to
      // record what is logically a single step of the lookup.
      await withTransaction(db, async () => {
        for (let i = 0; i < needsSearch.length; i++) {
          const match = matches[i];
          // An outage is not an answer. Leaving the id NULL keeps the film in
          // the next batch instead of writing it off over a network blip.
          if (match === LOOKUP_UNAVAILABLE) continue;
          // A film TMDB genuinely has nothing for is marked with the empty
          // string so later batches move past it rather than retrying forever.
          await runSql(
            db,
            'UPDATE letterboxd_entries SET item_id = ? WHERE user_id = ? AND film_key = ?',
            [match?.itemId || '', req.user.id, needsSearch[i].film_key]
          );
        }
      });

      // Now the details behind every id in this batch, freshly searched or
      // adopted. Shared across every user, so a popular film is fetched once
      // for the whole service.
      const tmdbIds = new Set();
      const collectId = (itemId) => {
        const [type, id] = String(itemId || '').split('-');
        if (type === 'movie' && Number.isInteger(parseInt(id, 10))) tmdbIds.add(parseInt(id, 10));
      };
      for (const match of matches) {
        if (match && match !== LOOKUP_UNAVAILABLE && match.mediaType === 'movie') collectId(match.itemId);
      }
      for (const row of pendingRows) collectId(row.item_id);

      await mapWithConcurrency([...tmdbIds], IMPORT_LOOKUP_CONCURRENCY, async (tmdbId) => {
        try { await ensureAnalyticsDetails(db, tmdbId); } catch { /* one miss must not stop the batch */ }
      });

      // Both halves of this batch changed what a diary reads: the ids above,
      // and these details. The details are shared between users, so every
      // cached diary in this database is dropped rather than just this user's —
      // a film resolved here is a film resolved for everyone who has seen it.
      invalidateDiary(db);

      // Counted from the database rather than from the calls, so `resolved`
      // means what the page will actually be able to show.
      const keys = pendingRows.map((row) => row.film_key);
      const [{ done = 0 } = {}] = await getRows(
        db,
        `SELECT COUNT(DISTINCT e.film_key) AS done
           FROM letterboxd_entries e
           JOIN title_details_cache d
             ON d.media_type = 'movie'
            AND e.item_id LIKE 'movie-%'
            AND d.tmdb_id = CAST(SUBSTR(e.item_id, 7) AS INTEGER)
          WHERE e.user_id = ?
            -- Same test the queue applies, so "done" and "pending" cannot
            -- disagree: a stale row that failed to refetch is still work.
            AND d.payload_json LIKE '%"' || ? || '"%'
            AND e.film_key IN (${keys.map(() => '?').join(',')})`,
        [req.user.id, PAYLOAD_SENTINEL_KEY, ...keys]
      );

      // Told apart from an ordinary failed batch so the page can say what is
      // actually wrong. Everything below reads as "those films could not be
      // found", which points at the titles; when the breaker is open the truth
      // is that nobody is answering, and that is worth waiting out rather than
      // pressing again.
      // `pending` is the whole backlog, films and saved titles together,
      // because the client's loop drives on this one number. Split out under
      // `watchlist` for anything that wants to say which is which.
      res.json({
        resolved: done + savedProgress.resolved,
        failed: keys.length - done,
        pending: (await countPendingFilms(req.user.id)) + (await countPendingWatchlist(req.user.id)),
        watchlist: savedProgress,
        unavailable: isTmdbUnavailable(),
      });
    } catch (e) {
      console.error('[analytics/resolve] failed:', e.message);
      res.status(500).json({ error: 'Could not resolve titles', details: e.message });
    }
  });

  // ── Currently Watching ────────────────────────────────────────────────────
  // A third list, series only. Unlike the other two it has an opinion about
  // each row: what day new episodes land, and whether one has landed since the
  // user last said they were caught up.

  app.get('/currently-watching', authenticateToken, async (req, res) => {
    try {
      const onlyNew = req.query.new === '1' || req.query.new === 'true';
      res.json({ items: await listCurrentlyWatching(db, req.user.id, { onlyNew }) });
    } catch (e) {
      res.status(500).json({ error: 'Database error', details: e.message });
    }
  });

  app.post('/currently-watching', authenticateToken, async (req, res) => {
    const { itemId, title, posterUrl } = req.body || {};
    if (!itemId || typeof itemId !== 'string') {
      return res.status(400).json({ error: 'itemId required' });
    }
    // Series only. A film has no next episode, so every column this list adds
    // would be dead weight on one — and the copy would have nothing to say.
    const tmdbId = seriesTmdbId(itemId);
    if (tmdbId === null) {
      return res.status(400).json({ error: 'Currently Watching is for TV series only' });
    }
    try {
      const added = await addToCurrentlyWatching(db, req.user.id, { itemId, title, posterUrl });
      // First fetch for a show nobody has looked at yet — the "never fetched"
      // case, not a refresh. Deliberately not awaited: the row is already in
      // the list, and the schedule line fills in on the next read.
      if (added) {
        ensureSeriesDetails(db, tmdbId).catch((e) =>
          console.warn(`[currently-watching] could not load tv-${tmdbId}: ${e.message}`)
        );
      }
      res.json({ success: true, added });
    } catch (e) {
      res.status(500).json({ error: 'Database error', details: e.message });
    }
  });

  // Registered before the /:item_id route so "/currently-watching" is not read
  // as an item id.
  app.delete('/currently-watching', authenticateToken, async (req, res) => {
    try {
      res.json({ success: true, removed: await clearCurrentlyWatching(db, req.user.id) });
    } catch (e) {
      res.status(500).json({ error: 'Database error', details: e.message });
    }
  });

  app.delete('/currently-watching/:item_id', authenticateToken, async (req, res) => {
    try {
      await removeFromCurrentlyWatching(db, req.user.id, decodeURIComponent(req.params.item_id));
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ error: 'Database error', details: e.message });
    }
  });

  // "I am caught up." Clears the badge until something airs after today.
  app.post('/currently-watching/:item_id/caught-up', authenticateToken, async (req, res) => {
    try {
      const updated = await markCaughtUp(db, req.user.id, decodeURIComponent(req.params.item_id));
      if (!updated) return res.status(404).json({ error: 'Not in Currently Watching' });
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ error: 'Database error', details: e.message });
    }
  });

  // ── Forgot password ───────────────────────────────────────────────────────
  app.post('/auth/forgot-password', authLimiter, async (req, res) => {
    const { email } = req.body || {};
    if (!email || typeof email !== 'string') return res.status(400).json({ error: 'Email required' });
    // Respond immediately to prevent email enumeration
    res.json({ success: true, message: 'If an account with that email exists, a reset code has been sent.' });
    try {
      const user = await getRow(db, 'SELECT * FROM users WHERE email = ?', [email.trim().toLowerCase()]);
      if (!user) return;

      // Each code allows a few guesses, so the number of codes is limited too.
      // Counted per account: a guesser can change address, not the account.
      await runSql(db, "DELETE FROM reset_tokens WHERE created_at < datetime('now', '-1 day')");
      const recent = await getRow(
        db,
        "SELECT COUNT(*) AS n FROM reset_tokens WHERE user_id = ? AND created_at > datetime('now', '-1 hour')",
        [user.id]
      );
      if (recent.n >= MAX_RESET_CODES_PER_HOUR) {
        console.warn(`[reset] too many codes requested for user ${user.id}`);
        return;
      }

      const code = String(crypto.randomInt(100000, 1000000));
      const hash = await bcrypt.hash(code, 8);
      const expiresAt = new Date(Date.now() + RESET_CODE_TTL_MS).toISOString();
      // Only the newest code works.
      await runSql(db, 'UPDATE reset_tokens SET used = 1 WHERE user_id = ?', [user.id]);
      await runSql(
        db,
        'INSERT INTO reset_tokens (user_id, token_hash, email, expires_at) VALUES (?, ?, ?, ?)',
        [user.id, hash, user.email, expiresAt]
      );
      await sendResetEmail(user.email, user.username, code);
    } catch (e) {
      console.error('Forgot password error:', e.message);
    }
  });

  // ── Reset password ────────────────────────────────────────────────────────
  app.post('/auth/reset-password', authLimiter, async (req, res) => {
    const { email, code, newPassword } = req.body || {};
    if (!email || typeof email !== 'string' || !code || !newPassword) {
      return res.status(400).json({ error: 'Email, code, and new password are required' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 6 || newPassword.length > 128) {
      return res.status(400).json({ error: 'Password must be 6–128 characters' });
    }
    const invalid = () => res.status(400).json({ error: 'Invalid or expired reset code' });
    try {
      const user = await getRow(db, 'SELECT * FROM users WHERE email = ?', [email.trim().toLowerCase()]);
      if (!user) return invalid();

      // expires_at is an ISO timestamp, so it is compared with one. Against
      // datetime('now'), which puts a space where ISO has a "T", every code
      // stayed valid until midnight UTC instead of for fifteen minutes.
      const tokenRow = await getRow(
        db,
        `SELECT * FROM reset_tokens
          WHERE user_id = ? AND used = 0 AND expires_at > ?
          ORDER BY id DESC LIMIT 1`,
        [user.id, new Date().toISOString()]
      );
      if (!tokenRow) return invalid();

      // The guess is counted before it is checked, so guesses sent at the same
      // moment cannot all slip in under the limit.
      const guess = await runSql(
        db,
        'UPDATE reset_tokens SET attempts = attempts + 1 WHERE id = ? AND used = 0 AND attempts < ?',
        [tokenRow.id, MAX_RESET_ATTEMPTS]
      );
      if (guess.changes === 0) return invalid();

      const codeMatch = await bcrypt.compare(String(code), tokenRow.token_hash);
      if (!codeMatch) return invalid();

      // Atomically mark token as used BEFORE updating the password to prevent
      // race conditions where two concurrent requests both succeed.
      const claimed = await runSql(db, 'UPDATE reset_tokens SET used = 1 WHERE id = ? AND used = 0', [tokenRow.id]);
      if (claimed.changes === 0) return invalid();

      const hash = await bcrypt.hash(newPassword, 10);
      // Bump token_version in the same statement: a reset is the one moment we
      // are most sure the user wants every other session terminated.
      await runSql(
        db,
        'UPDATE users SET password = ?, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?',
        [hash, user.id]
      );
      res.json({ success: true, message: 'Password has been reset successfully.' });
    } catch (e) {
      console.error('Reset password error:', e.message);
      res.status(500).json({ error: 'Reset failed. Please try again.' });
    }
  });

  // ── Discovery (swipe) ────────────────────────────────────────────────────
  //
  // The expensive one. Scoring runs over the whole catalog slice in memory, and
  // ── AI groundwork ─────────────────────────────────────────────────────────
  // No feature calls the model yet; these let the app learn whether AI is
  // available and let a reader opt in or out. Everything that will call the
  // model goes through ./ai, which holds the key, the budget and the breaker.
  //
  // Keyed on the account, after auth, rather than on the address: what this
  // protects is the monthly budget, and one reader on a shared network must
  // not spend another's share.
  const aiLimiter = disableRateLimit
    ? (_req, _res, next) => next()
    : rateLimit({
        windowMs: 60 * 1000,
        max: rateLimitMax ?? 20,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: (req) => `user:${req.user.id}`,
        message: { error: 'Too many AI requests. Please wait a moment.' },
      });

  app.get('/ai/status', authenticateToken, aiLimiter, async (req, res) => {
    try {
      res.json(await ai.status(db, req.user.id));
    } catch (e) {
      console.error('[ai] status failed:', e.message);
      res.status(500).json({ error: 'Could not read AI status' });
    }
  });

  app.post('/ai/consent', authenticateToken, aiLimiter, async (req, res) => {
    try {
      await ai.grantConsent(db, req.user.id);
      res.json(await ai.status(db, req.user.id));
    } catch (e) {
      console.error('[ai] consent failed:', e.message);
      res.status(500).json({ error: 'Could not save that choice' });
    }
  });

  app.delete('/ai/consent', authenticateToken, aiLimiter, async (req, res) => {
    try {
      await ai.revokeConsent(db, req.user.id);
      res.json(await ai.status(db, req.user.id));
    } catch (e) {
      console.error('[ai] consent revoke failed:', e.message);
      res.status(500).json({ error: 'Could not save that choice' });
    }
  });

  // ── Tonight ───────────────────────────────────────────────────────────────
  // "What should we watch?" from the reader's own services. The slate works
  // without a model; Ask turns a sentence into the same slate and lets the
  // model choose among what it found (see tonight.js).

  async function tonightScope(userId) {
    const row = await getRow(db, 'SELECT platforms, languages FROM users WHERE id = ?', [userId]);
    if (!row) return null;
    let platforms = [];
    let languages = [];
    try { platforms = normalizePlatformKeys(JSON.parse(row.platforms || '[]')); } catch { platforms = []; }
    try { languages = JSON.parse(row.languages || '[]'); } catch { languages = []; }
    return { platforms, scopeKey: buildScopeKey(platforms, DEFAULT_REGION, languages) };
  }

  const excludeList = (value) => (Array.isArray(value)
    ? value.filter((id) => typeof id === 'string').slice(0, 200)
    : []);

  app.post('/tonight', catalogLimiter, authenticateToken, async (req, res) => {
    try {
      const scope = await tonightScope(req.user.id);
      if (!scope) return res.status(401).json({ error: 'Account no longer exists. Sign in again.' });
      const body = req.body || {};
      res.json(await tonightPicks(db, req.user.id, {
        ...scope,
        slate: body.slate || {},
        hideWatched: body.hideWatched !== false,
        exclude: excludeList(body.exclude),
        surprise: body.surprise === true,
      }));
    } catch (e) {
      console.error('[tonight] failed:', e.message);
      res.status(500).json({ error: 'Could not find picks for tonight' });
    }
  });

  app.post('/tonight/ask', authenticateToken, aiLimiter, async (req, res) => {
    try {
      const scope = await tonightScope(req.user.id);
      if (!scope) return res.status(401).json({ error: 'Account no longer exists. Sign in again.' });
      const body = req.body || {};
      res.json(await askTonight(db, req.user.id, {
        ...scope,
        text: body.text,
        hideWatched: body.hideWatched !== false,
        exclude: excludeList(body.exclude),
      }));
    } catch (e) {
      if (e instanceof ai.AiError) {
        const status = e.code === 'invalid_input' ? 400 : ai.httpStatusFor(e);
        return res.status(status).json({ error: e.message, code: e.code });
      }
      console.error('[tonight/ask] failed:', e.message);
      res.status(500).json({ error: 'Could not answer that' });
    }
  });

  // tier 2 can spend up to forty TMDB calls on a cold cache, so it gets the
  // analytics budget rather than the catalog's — the two would starve each
  // other otherwise.
  app.get('/discovery', analyticsLimiter, authenticateToken, async (req, res) => {
    try {
      const row = await getRow(db, 'SELECT platforms, languages FROM users WHERE id = ?', [req.user.id]);
      if (!row) return res.status(401).json({ error: 'Account no longer exists. Sign in again.' });

      let platforms = [];
      let languages = [];
      try { platforms = normalizePlatformKeys(JSON.parse(row.platforms || '[]')); } catch { platforms = []; }
      try { languages = JSON.parse(row.languages || '[]'); } catch { languages = []; }

      const queue = await buildDiscoveryQueue(db, req.user.id, {
        scopeKey: buildScopeKey(platforms, DEFAULT_REGION, languages),
        mediaType: ['movie', 'tv'].includes(req.query.mediaType) ? req.query.mediaType : 'all',
        // Defaults to on. A suggestion for something already seen is not a
        // suggestion, so the burden is on asking for them back.
        hideWatched: req.query.hideWatched !== 'false',
        limit: Math.min(Math.max(1, parseInt(req.query.limit, 10) || 20), 50),
        platforms,
        // The same narrowing the catalog page takes, spelled the same way, so
        // the two screens' filter sheets can send identical query strings.
        genreFilters: parseCsvParam(req.query.genreFilters),
        languageFilters: parseCsvParam(req.query.languageFilters),
        serviceFilters: parseCsvParam(req.query.serviceFilters)
          // Only services the reader actually subscribes to: a filter naming
          // one they have since dropped would otherwise return an empty deck
          // with nothing on screen to explain it.
          .filter((key) => platforms.includes(key)),
        yearMin: req.query.yearMin ? parseInt(req.query.yearMin, 10) : null,
        yearMax: req.query.yearMax ? parseInt(req.query.yearMax, 10) : null,
      });

      res.json(queue);
    } catch (e) {
      console.error('[discovery] failed:', e.message);
      res.status(500).json({ error: 'Could not build suggestions', details: e.message });
    }
  });

  /**
   * Record a swipe.
   *
   * A right also adds to the watchlist, so the client makes one call rather
   * than two and cannot end up with the two records disagreeing.
   */
  app.post('/discovery/swipe', authenticateToken, async (req, res) => {
    const { itemId, direction, genres, language, mediaType, title, posterUrl } = req.body || {};
    if (!itemId || !['left', 'right'].includes(direction)) {
      return res.status(400).json({ error: 'itemId and a direction of left or right are required' });
    }
    try {
      await recordSwipe(db, req.user.id, {
        itemId,
        direction,
        genres: Array.isArray(genres) ? genres : [],
        language: language || null,
      });

      if (direction === 'right') {
        // Insert and claim in one transaction, as the other two save paths do.
        // Apart they are two writes with a window between them, and anything
        // that goes wrong in that window leaves the title in two lists at once
        // — the exact state the rule exists to prevent.
        await withTransaction(db, async () => {
          await runSql(
            db,
            `INSERT OR IGNORE INTO watchlist_items (user_id, item_id, media_type, title, poster_url)
             VALUES (?, ?, ?, ?, ?)`,
            [req.user.id, itemId, mediaType || null, title || null, posterUrl || null]
          );
          // A right swipe is an Add to Watchlist by another name, so it carries
          // the same claim. Discovery already hides watched and watchlisted
          // titles, but the queue is built once and swiped through later — a
          // card can outlive the state it was built from.
          await claimForList(db, req.user.id, itemId, 'watchlist');
        });
      }
      res.json({ success: true, saved: direction === 'right' });
    } catch (e) {
      console.error('[discovery] swipe failed:', e.message);
      res.status(500).json({ error: 'Could not record that' });
    }
  });

  /**
   * Undo the last swipe.
   *
   * A mis-swipe on a card that is gone forever is the most irritating failure
   * this screen can have, so the record is removable and a right-swipe's
   * watchlist entry goes with it.
   */
  app.delete('/discovery/swipe/:itemId', authenticateToken, async (req, res) => {
    try {
      await forgetSwipe(db, req.user.id, req.params.itemId);
      await runSql(
        db, 'DELETE FROM watchlist_items WHERE user_id = ? AND item_id = ?',
        [req.user.id, req.params.itemId]
      );
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ error: 'Could not undo that' });
    }
  });

  // ── Movies (catalog) ─────────────────────────────────────────────────────
  app.get('/movies', catalogLimiter, authenticateToken, async (req, res) => {
    // The app sends its own saved selection here, which may predate a rename or
    // a trimmed service list. A filter naming a key no cached row can carry
    // matches nothing and reports no error, so it is canonicalised on the way in.
    const serviceFiltersFromQuery = normalizePlatformKeys(parseCsvParam(req.query.serviceFilters));

    let row;
    try {
      row = await getRow(db, 'SELECT platforms, languages FROM users WHERE id = ?', [req.user.id]);
    } catch {
      return res.status(500).json({ error: 'Database error' });
    }
    // A valid token for an account that no longer exists is not a reason to
    // recreate the account — it is a reason to re-authenticate.
    if (!row) {
      return res.status(401).json({ error: 'Account no longer exists. Sign in again.' });
    }

    let platforms = [];
    let savedLanguages = [];
    try { platforms = normalizePlatformKeys(JSON.parse(row.platforms || '[]')); } catch { platforms = []; }
    try { savedLanguages = JSON.parse(row.languages || '[]'); } catch { savedLanguages = []; }

    const scopePlatforms = platforms.length > 0 ? platforms : serviceFiltersFromQuery;

    const mediaType = req.query.mediaType || 'all';
    const sortBy = req.query.sortBy || 'popularity';
    const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 24), 100);
    const region = req.query.region || DEFAULT_REGION;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const explicitLanguageFilters = parseCsvParam(req.query.languageFilters);
    // A language preference saved in Settings is a statement about what the
    // user wants to see, so it filters the catalog on its own. An explicit
    // filter chosen on the catalog page is narrower and wins.
    const languageFilters = explicitLanguageFilters.length ? explicitLanguageFilters : savedLanguages;
    const genreFilters = parseCsvParam(req.query.genreFilters);
    const yearMin = req.query.yearMin ? parseInt(req.query.yearMin, 10) : null;
    const yearMax = req.query.yearMax ? parseInt(req.query.yearMax, 10) : null;
    // Minutes. Read by the catalog query only; a title whose runtime is not
    // known yet is left out of a runtime-filtered list (see readCachedCatalog).
    const parseMinutes = (value) => {
      const minutes = parseInt(value, 10);
      return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
    };
    const runtimeMin = parseMinutes(req.query.runtimeMin);
    const runtimeMax = parseMinutes(req.query.runtimeMax);
    // A minimum score on one source: ?minRatingSource=imdb&minRating=7.
    // Anything unusable is no filter rather than an error.
    const ratingFilter = normalizeRatingFilter({
      source: req.query.minRatingSource,
      value: req.query.minRating,
    });
    const hideWatched = req.query.hideWatched === 'true';
    const watchlistOnly = req.query.watchlistOnly === 'true';
    // Narrows the watchlist view to titles currently streaming on the user's
    // platforms. Without it, `watchlistOnly` mirrors the whole watchlist.
    const streamingOnly = req.query.streamingOnly === 'true';

    // watchlistOnly: bypass the shared catalog and query TMDB directly for each
    // watchlist item, with a per-user streaming-availability cache. This ensures
    // obscure titles (not in the popular snapshot) are still found.
    //
    // Rows are looked up again when the user adds a service or presses Refresh
    // Catalog. Otherwise a row older than AUTO_SYNC_MS is served as it is and
    // refreshed behind the response.
    if (watchlistOnly) {
      let watchlistDetailRows = [];
      let watchedIds = new Set();
      try {
        watchlistDetailRows = await getRows(
          db,
          'SELECT item_id, title, poster_url, added_at FROM watchlist_items WHERE user_id = ?',
          [req.user.id]
        );
        if (hideWatched) {
          const watchedRows = await getRows(
            db,
            'SELECT item_id FROM watched_items WHERE user_id = ?',
            [req.user.id]
          );
          watchedIds = new Set(watchedRows.map((r) => r.item_id));
        }
      } catch {
        return res.status(500).json({ error: 'Database error' });
      }

      if (!watchlistDetailRows.length) {
        return res.json({
          items: [],
          meta: {
            mediaType, sortBy, region,
            page: 1, pageSize: Number(limit), resultCount: 0, visibleCount: 0,
            totalPages: 1, hasMore: false, cacheMode: 'watchlist', streamingOnly,
          },
        });
      }

      try {
        let items = await getWatchlistItemsWithAvailability(
          db, req.user.id, watchlistDetailRows, scopePlatforms, region, { streamingOnly }
        );

        // A saved title TMDB could not be asked about. From Watchlist keeps it —
        // it is still saved — but the streaming view cannot claim it streams,
        // so it is left out there and counted, so the app can say so.
        let uncheckedCount = 0;
        if (streamingOnly) {
          uncheckedCount = items.filter((item) => item.availabilityUnknown).length;
          items = items.filter((item) => !item.availabilityUnknown);
        }

        // In-memory filters
        //
        // The service filter narrows only when it narrows. The app sends the
        // reader's whole selection as the service filter on every request, so
        // applying that here turned From Watchlist — the view meant to mirror
        // the entire list — into a second Streaming Watchlist: every saved film
        // not on one of their services was hidden, and a long watchlist read as
        // a short one. A filter naming every service they have is no filter.
        const narrowsServices = serviceFiltersFromQuery.length > 0
          && scopePlatforms.some((k) => !serviceFiltersFromQuery.includes(k));
        if (serviceFiltersFromQuery.length && (streamingOnly || narrowsServices)) {
          items = items.filter((item) =>
            item.availableOnKeys.some((k) => serviceFiltersFromQuery.includes(k))
          );
        }
        if (genreFilters.length) {
          items = items.filter((item) => genreFilters.some((g) => item.genres.includes(g)));
        }
        if (languageFilters.length) {
          items = items.filter((item) => languageFilters.includes(item.originalLanguage));
        }
        if (yearMin) {
          items = items.filter((item) => item.year && parseInt(item.year, 10) >= yearMin);
        }
        if (yearMax) {
          items = items.filter((item) => item.year && parseInt(item.year, 10) <= yearMax);
        }
        if (ratingFilter) {
          items = items.filter((item) => meetsRatingFilter(item, ratingFilter));
        }
        // Running time, as the catalog reads it: a title whose length is not
        // known is left out of a length-filtered list.
        if (runtimeMin) {
          items = items.filter((item) => item.runtime > 0 && item.runtime >= runtimeMin);
        }
        if (runtimeMax) {
          items = items.filter((item) => item.runtime > 0 && item.runtime <= runtimeMax);
        }
        if (hideWatched && watchedIds.size) {
          items = items.filter((item) => !watchedIds.has(item.id));
        }
        if (mediaType === 'movie' || mediaType === 'tv') {
          items = items.filter((item) => item.mediaType === mediaType);
        } else if (mediaType === 'documentary') {
          items = items.filter(
            (item) => Array.isArray(item.genres) && item.genres.includes('Documentary')
          );
        }

        items = [...items].sort(compareWatchlistItems(sortBy));

        const pageSize = Math.min(Math.max(1, Number(limit)), 100);
        const totalCount = items.length;
        const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
        const currentPage = Math.min(Math.max(1, Number(page)), totalPages);
        const paged = items.slice((currentPage - 1) * pageSize, currentPage * pageSize);

        // Availability resolution above is what fills in imdb_ids, so this is
        // the point at which the hydrator has something new to work with.
        res.on('finish', () => warmSavedRatings(db, req.user.id));

        return res.json({
          items: paged,
          meta: {
            mediaType, sortBy, region,
            page: currentPage, pageSize,
            resultCount: totalCount,
            visibleCount: paged.length,
            totalPages,
            hasMore: currentPage < totalPages,
            cacheMode: 'watchlist',
            streamingOnly,
            uncheckedCount,
          },
        });
      } catch (e) {
        return res.status(500).json({ error: 'Failed to load watchlist', details: e.message });
      }
    }

    try {
      const scopeKey = await ensureScopeSynced(db, {
        platforms: scopePlatforms,
        languages: savedLanguages,
        region,
      });
      const catalog = await readCachedCatalog(db, {
        scopeKey,
        mediaType,
        sortBy,
        page: Number(page),
        pageSize: Number(limit),
        serviceFilters: serviceFiltersFromQuery,
        languageFilters,
        genreFilters,
        yearMin,
        yearMax,
        runtimeMin,
        runtimeMax,
        minRating: ratingFilter,
        excludeWatchedForUserId: hideWatched ? req.user.id : null,
      });
      res.on('finish', () => warmSavedRatings(db, req.user.id));
      res.json(catalog);
    } catch (e) {
      res.status(500).json({ error: 'Failed to load cached catalog', details: e.message });
    }
  });

  // ── Watchlist GET ─────────────────────────────────────────────────────────
  app.get('/watchlist', authenticateToken, (req, res) => {
    db.all(
      'SELECT * FROM watchlist_items WHERE user_id = ? ORDER BY added_at DESC',
      [req.user.id],
      (err, rows) => {
        if (err) return res.status(500).json({ error: 'Database error' });
        res.json({
          items: (rows || []).map((r) => ({
            itemId: r.item_id,
            mediaType: r.media_type,
            title: r.title,
            posterUrl: r.poster_url,
            addedAt: r.added_at,
          })),
        });
      }
    );
  });

  // ── Watchlist POST ────────────────────────────────────────────────────────
  app.post('/watchlist', authenticateToken, async (req, res) => {
    const { itemId, mediaType, title, posterUrl } = req.body || {};
    if (!itemId || typeof itemId !== 'string') {
      return res.status(400).json({ error: 'itemId required' });
    }
    try {
      let added = false;
      let movedFrom = [];
      await withTransaction(db, async () => {
        const result = await runSql(
          db,
          `INSERT OR IGNORE INTO watchlist_items (user_id, item_id, media_type, title, poster_url) VALUES (?, ?, ?, ?, ?)`,
          [req.user.id, itemId, mediaType || null, title || null, posterUrl || null]
        );
        added = result.changes > 0;
        // Saving something deliberately says you mean to watch it, which is a
        // statement about the future — so it wins over both a part-watched run
        // and an old watched row. Adding a film you have seen is how you queue
        // a rewatch, and the alternative is a button that does nothing.
        movedFrom = await claimForList(db, req.user.id, itemId, 'watchlist');
      });
      res.json({ success: true, added, movedFrom });
    } catch {
      res.status(500).json({ error: 'Database error' });
    }
  });

  // ── Watchlist CLEAR ───────────────────────────────────────────────────────
  app.delete('/watchlist', authenticateToken, (req, res) => {
    db.run('DELETE FROM watchlist_items WHERE user_id = ?', [req.user.id], function (err) {
      if (err) return res.status(500).json({ error: 'Database error' });
      // Drop the availability cache too, or cleared titles resurface in the
      // "From watchlist" view — nothing expires them on a timer.
      db.run('DELETE FROM watchlist_streaming_cache WHERE user_id = ?', [req.user.id]);
      res.json({ success: true, removed: this.changes });
    });
  });

  // ── Watchlist DELETE ──────────────────────────────────────────────────────
  app.delete('/watchlist/:item_id', authenticateToken, (req, res) => {
    const itemId = decodeURIComponent(req.params.item_id);
    db.run(
      'DELETE FROM watchlist_items WHERE user_id = ? AND item_id = ?',
      [req.user.id, itemId],
      function (err) {
        if (err) return res.status(500).json({ error: 'Database error' });
        // Also remove any stale streaming-cache row so the item cannot resurface
        // in the "From Watchlist" catalog view after deletion.
        db.run(
          'DELETE FROM watchlist_streaming_cache WHERE user_id = ? AND item_id = ?',
          [req.user.id, itemId]
        );
        res.json({ success: true });
      }
    );
  });

  // ── Title search ────────────────────────────────────────────────────────────
  // Live TMDB search: returns up to 20 results for any movie/show, annotated with
  // streaming availability on the user's platforms. Platform-available titles sort
  // first; results not on any service still appear so users can add to watchlist.
  app.get('/search', searchLimiter, authenticateToken, async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ items: [] });

    db.get('SELECT platforms FROM users WHERE id = ?', [req.user.id], async (err, row) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      // Normalized the way every other reader of `platforms` is: a key stored
      // under an older spelling would otherwise match no provider, and every
      // result would read as "not on your services".
      let platforms = [];
      try { platforms = normalizePlatformKeys(JSON.parse(row?.platforms || '[]')); } catch {}
      const region = req.query.region || 'US';
      try {
        const items = await searchCatalog(q, { platforms, region });
        return res.json({ items });
      } catch (e) {
        console.error('[search] failed:', e.message);
        return res.status(500).json({ error: 'Search failed' });
      }
    });
  });

  // ── Letterboxd CSV preview ────────────────────────────────────────────────
  // Parses raw CSV text, detects type (watched vs watchlist), returns item list.
  app.post('/import/letterboxd/preview', authenticateToken, (req, res) => {
    const { csvText, fileName } = req.body || {};
    if (!csvText || typeof csvText !== 'string') {
      return res.status(400).json({ error: 'csvText required' });
    }

    function parseCSVRow(line) {
      const fields = [];
      let field = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQuotes && line[i + 1] === '"') { field += '"'; i++; }
          else { inQuotes = !inQuotes; }
        } else if (ch === ',' && !inQuotes) {
          fields.push(field.trim());
          field = '';
        } else {
          field += ch;
        }
      }
      fields.push(field.trim());
      return fields;
    }

    const lines = csvText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().split('\n');
    if (lines.length < 2) return res.status(400).json({ error: 'CSV appears empty' });

    const headers = parseCSVRow(lines[0]).map((h) => h.toLowerCase().replace(/"/g, '').trim());
    const nameIdx = headers.indexOf('name');
    const yearIdx = headers.indexOf('year');
    if (nameIdx === -1 || yearIdx === -1) {
      return res.status(400).json({ error: 'CSV must have Name and Year columns' });
    }

    // Detect type: use filename as primary signal since watched.csv and
    // watchlist.csv share identical column headers. Fall back to rating column.
    const lowerFileName = (fileName || '').toLowerCase();
    let importType;
    if (lowerFileName.includes('watchlist')) {
      importType = 'watchlist';
    } else if (lowerFileName.includes('watched') || lowerFileName.includes('diary')) {
      importType = 'watched';
    } else {
      importType = headers.includes('rating') ? 'watched' : 'watchlist';
    }

    const items = lines
      .slice(1)
      .filter((l) => l.trim())
      .map((line) => {
        const cols = parseCSVRow(line);
        const name = (cols[nameIdx] || '').replace(/^"|"$/g, '').trim();
        const year = parseInt(cols[yearIdx] || '0', 10);
        return name && year ? { name, year } : null;
      })
      .filter(Boolean);

    res.json({ importType, count: items.length, items });
  });

  // ── Letterboxd batch import ───────────────────────────────────────────────
  // Accepts up to MAX_IMPORT_BATCH items per call. Client loops until all items
  // are processed.
  //
  // The two lists import with different semantics, matching what each one means:
  //   watchlist — a snapshot of what you still intend to watch, so an upload
  //               REPLACES it. Titles you removed on Letterboxd should not
  //               linger here. The client sets `replaceExisting` on the first
  //               batch only; later batches append to what it just seeded.
  //   watched   — a history, which only ever grows, so an upload MERGES. Rows
  //               already present are left alone by INSERT OR IGNORE.
  app.post('/import/letterboxd', authenticateToken, async (req, res) => {
    const { items, importType, replaceExisting, importToken, finalise } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'items array required' });
    }
    if (!['watched', 'watchlist'].includes(importType)) {
      return res.status(400).json({ error: 'importType must be watched or watchlist' });
    }
    if (replaceExisting === true && importType !== 'watchlist') {
      return res.status(400).json({ error: 'replaceExisting is only valid for a watchlist import' });
    }
    if (replaceExisting === true && (typeof importToken !== 'string' || !importToken.trim())) {
      // Without a token there is no way to tell this import's rows from the
      // ones it is meant to replace, and the only remaining way to replace is
      // the old one: delete first and hope the rest arrives.
      return res.status(400).json({ error: 'replaceExisting needs an importToken' });
    }
    const token = replaceExisting === true ? importToken.trim() : null;

    const batch = items.slice(0, MAX_IMPORT_BATCH);
    const table = importType === 'watched' ? 'watched_items' : 'watchlist_items';
    const timeCol = importType === 'watched' ? 'watched_at' : 'added_at';

    // A row is usable if it has a name. The year is a hint, not a requirement:
    // Letterboxd leaves it blank for a film with no release date yet, which is
    // exactly the kind of thing a watchlist is full of. Dropping those silently
    // — and then reporting a count that had already been reduced — is how an
    // import could lose a title without anything anywhere saying so.
    const usable = batch.filter(({ name }) => typeof name === 'string' && name.trim());
    let unusable = batch.length - usable.length;
    // A set, not a counter: the same film can appear twice in one export.
    const skippedAlreadyWatched = new Set();
    let notFound = 0;
    let unavailable = 0;
    let matched = 0;
    let added = 0;
    // The rows behind those two counts, so the summary can name them.
    //
    // A count on its own is not something a reader can act on: "4 not found"
    // out of three hundred says a gap exists and gives no way to find it. The
    // names are already here — `results` is index-aligned with `usable` — and
    // were simply being dropped on the floor.
    const notFoundTitles = [];
    const unavailableTitles = [];

    let results;
    try {
      results = await resolveImportBatch(
        db,
        usable.map(({ name, year }) => ({ name, year: Number.isInteger(year) ? year : null }))
      );
    } catch (err) {
      console.error('[import] batch lookup failed:', err.message);
      return res.status(502).json({ error: 'Could not reach the title database' });
    }

    const imported = [];
    try {
      await withTransaction(db, async () => {
        // Asked once for the batch rather than per row. A watchlist import must
        // not delete watched history; see claimForImport.
        const candidateIds = results
          .filter((r) => r && r !== LOOKUP_UNAVAILABLE && r.itemId)
          .map((r) => r.itemId);
        const watched = importType === 'watchlist'
          ? await alreadyWatched(db, req.user.id, candidateIds)
          : new Set();

        // Indexed rather than `for…of`, because `results[i]` and `usable[i]`
        // are the same row: resolveImportBatch returns one entry per input in
        // input order. That alignment is what lets a failure be named.
        for (let i = 0; i < results.length; i++) {
          const result = results[i];
          const { name, year } = usable[i];
          // Told apart on purpose. "TMDB has nothing under this name" is about
          // the film; "TMDB did not answer" is about the network, and reporting
          // the second as the first is what made an outage look like a library
          // full of unknown films.
          if (result === LOOKUP_UNAVAILABLE) {
            unavailable++;
            unavailableTitles.push({ name, year: Number.isInteger(year) ? year : null });
            continue;
          }
          if (!result) {
            notFound++;
            notFoundTitles.push({ name, year: Number.isInteger(year) ? year : null });
            continue;
          }
          // Letterboxd holds films and nothing else, so a television match here
          // is the search having reached for the nearest thing, not a show.
          if (result.mediaType !== 'movie') {
            notFound++;
            notFoundTitles.push({ name, year: Number.isInteger(year) ? year : null });
            continue;
          }
          if (watched.has(result.itemId)) { skippedAlreadyWatched.add(result.itemId); continue; }

          const { changes } = await runSql(
            db,
            `INSERT OR IGNORE INTO ${table} (user_id, item_id, media_type, title, poster_url, ${timeCol})
             VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
            [req.user.id, result.itemId, result.mediaType, result.title, result.posterUrl]
          );
          // Counted on resolving, not on inserting. A row that was already
          // there is still one of the user's titles accounted for, and a
          // re-import of an unchanged list — the common case, since an upload
          // replaces — would otherwise report that nothing came through.
          matched++;
          if (changes > 0) added++;
          imported.push(result.itemId);
        }

        if (imported.length) {
          // Stamped so a replacing import can tell its own rows from the ones
          // it supersedes. Applied to rows that were already there too: a title
          // on both the old and the new list is not stale.
          if (token) {
            for (let i = 0; i < imported.length; i += 500) {
              const chunk = imported.slice(i, i + 500);
              await runSql(
                db,
                `UPDATE watchlist_items SET import_token = ?
                  WHERE user_id = ? AND item_id IN (${chunk.map(() => '?').join(',')})`,
                [token, req.user.id, ...chunk]
              );
            }
          }
          // The one rule, applied in bulk. Nothing here needs to spare the
          // watched history explicitly: a watchlist import never reaches this
          // point with a title it has seen, because `alreadyWatched` skipped it
          // above. A watched import has no such exception — a history
          // supersedes both intent and progress.
          await claimForImport(db, req.user.id, imported, importType === 'watched' ? 'watched' : 'watchlist');
        }
      });
    } catch (err) {
      console.error('[import] batch insert failed:', err.message);
      return res.status(500).json({ error: 'Could not save the imported titles' });
    }

    // Only now, and only when asked, does the previous watchlist go. An import
    // that died half way leaves a superset rather than a fraction.
    let replaced = 0;
    if (finalise === true && token) {
      if (unavailable > 0) {
        // Finalising after an outage would delete the titles this import failed
        // to look up. The old list stays until an import gets all the way through.
        return res.status(503).json({
          error: 'The title database stopped answering, so your existing watchlist was left alone. Try the import again.',
          matched, notFound, unavailable, unusable, processed: batch.length, replaced: 0, finalised: false,
          notFoundTitles, unavailableTitles,
        });
      }
      try {
        replaced = await finaliseWatchlistImport(db, req.user.id, token);
      } catch (err) {
        console.error('[import] finalise failed:', err.message);
        return res.status(500).json({ error: 'Could not replace the existing watchlist' });
      }
    }

    // A finished import is the biggest single injection of saved titles, so
    // start rating them straight away rather than waiting for the next visit.
    res.on('finish', () => warmSavedRatings(db, req.user.id));

    res.json({
      matched,
      // Rows this batch actually created, as against titles it accounted for.
      added,
      notFound,
      unavailable,
      unusable,
      // The rows behind the two counts above, named. The client accumulates
      // these across batches so the summary can list what it could not import
      // instead of only counting it.
      notFoundTitles,
      unavailableTitles,
      skippedAlreadyWatched: skippedAlreadyWatched.size,
      processed: batch.length,
      replaced,
      finalised: finalise === true && Boolean(token),
    });
  });

  // ── Error handler ─────────────────────────────────────────────────────────
  // Must be last, and must take four arguments for Express to treat it as an
  // error handler. Without it, a rejected CORS origin or a malformed JSON body
  // falls through to Express's default handler, which answers with an HTML page
  // (and a stack trace outside production) — every client here calls
  // JSON.parse on the response and would choke on it.
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) {
      console.error('Unhandled request error:', err);
    }
    if (res.headersSent) return;
    res.status(status).json({
      error: status >= 500 ? 'Internal server error' : err.message || 'Request failed',
    });
  });

  return app;
}

module.exports = { createApp };
