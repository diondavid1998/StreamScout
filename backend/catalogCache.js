const {
  fetchCatalogByPlatforms,
  fetchOmdbRatings,
  fetchTitleDetails,
  normalizePlatformKeys,
  fetchTmdb,
  TMDB_IMAGE_BASE_URL,
  includedProviders,
  selectionIncludesPurchase,
  VOD_MONETIZATION,
  isExcludedVodStore,
  VOD_KEY,
  isOmdbRateLimited,
  PLATFORM_CONFIG,
} = require('./movieService');
const { ensureTitleCacheTables, storeDetails, payloadIsCurrent } = require('./titleCache');
const { ensureCurrentlyWatchingTables } = require('./currentlyWatching');
const { ensureAnalyticsTables } = require('./analytics');
const { ensureWatchmodeTables } = require('./watchmode');
const { ensureDiscoveryTables } = require('./discovery');
const { ensureAiTables } = require('./ai');

// How old the streaming data may get before it is refreshed.
//
// What each service carries changes daily, and waiting for someone to press
// Refresh Catalog meant titles stayed listed long after they had left. So data
// older than this is refreshed the next time someone opens the app. There is
// still no scheduled job: on a day nobody opens it, TMDB is not called.
//
// The reader never waits for it. What is cached is served at once and the
// refresh runs behind it, so new titles show on the next load.
//
// CATALOG_SYNC_HOURS changes the interval. 0 turns it off, which leaves the
// Refresh Catalog button as the only refresh.
const DEFAULT_SYNC_HOURS = 24;
const configuredSyncHours = Number(process.env.CATALOG_SYNC_HOURS || DEFAULT_SYNC_HOURS);
const CATALOG_SYNC_HOURS = Number.isFinite(configuredSyncHours)
  ? Math.max(configuredSyncHours, 0)
  : DEFAULT_SYNC_HOURS;
const AUTO_SYNC_MS = CATALOG_SYNC_HOURS * 60 * 60 * 1000;

// Written to watchlist_streaming_cache.checked_at by a manual refresh to mark a
// row for re-fetch on next read. A sentinel rather than a DELETE because a
// failed re-fetch must still have something to fall back on — dropping the row
// would make the title disappear from the streaming view until TMDB recovered.
const REVALIDATE_MARKER = '1970-01-01T00:00:00.000Z';
// first_seen_at for a title already there when a scope was first swept, so
// that Just Added lists what arrived since and not the whole back catalogue.
const BASELINE_FIRST_SEEN = '1970-01-01T00:00:00.000Z';
const DEFAULT_REGION = 'US';
// Ratings rarely change — keep them indefinitely once fetched.
// They are only re-fetched when a manual full refresh explicitly requests it.
// Increment this whenever the provider IDs behind an *existing* PLATFORM_CONFIG
// key change, so caches built against the old ids are invalidated.
//
// Adding a whole new key does not need it: buildScopeKey includes the sorted
// platform list, so a selection naming the new service is a new scope and its
// cache is cold already. Bumping regardless would re-sync every user in the
// database to no effect — which is why the VOD tier, added later, left this at 4.
// Bumped when availability semantics change so stale snapshots are dropped:
// v3 added free and ad-supported tiers alongside flatrate.
// v5: VOD reads rentals only, and leaves Fandango out. Every cached row was
// written under rent-and-buy, and nothing here refreshes on a clock, so without
// this a buy-only title or a Fandango chip would be served until someone
// pressed Refresh Catalog.
const PROVIDER_CONFIG_VERSION = 5;
const syncLocks = new Map();
// Why a scope last failed to sync, so an empty catalog can say "TMDB would not
// answer" instead of silently looking like a service with nothing on it. Also
// how long to leave it alone: a full sweep is ~1,000 requests, and restarting it
// on every page load is what turns one refusal into a rate-limited hour.
const syncFailures = new Map();
const SYNC_RETRY_COOLDOWN_MS = 2 * 60 * 1000;
const ratingHydrationLocks = new Map();
const identifierBackfillLocks = new Map();
const savedRatingLocks = new Map();
// Per-run ceiling on OMDB calls for a user's saved titles. A Letterboxd import
// can be five figures; this drains across visits instead of in one burst.
const SAVED_HYDRATION_BATCH = 60;
let writeQueue = Promise.resolve();
const HYDRATION_BATCH_SIZE = 40;
const HYDRATION_CONCURRENCY = 8;
// Written to catalog_cache_entries.imdb_id when TMDB has been asked and has no
// IMDb ID to give. Distinguishes "resolved, nothing found" from "not yet asked"
// (NULL), so the backfill can never re-select the same unresolvable row forever.
const NO_IMDB_ID = '';
// Upper bound on backfill batches per scope. The sweep no longer fetches IMDb
// ids, so the backfill now resolves every new title rather than a stray few,
// and a deep scope runs to several thousand rows. 500 batches of
// HYDRATION_BATCH_SIZE drains twenty thousand — the sweep's own ceiling.
const MAX_BACKFILL_ITERATIONS = 500;

function run(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(err) {
      if (err) {
        reject(err);
        return;
      }

      resolve(this);
    });
  });
}

function get(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) {
        reject(err);
        return;
      }

      resolve(row);
    });
  });
}

function all(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) {
        reject(err);
        return;
      }

      resolve(rows);
    });
  });
}

/**
 * Serialise a write against the single shared sqlite connection.
 *
 * Every explicit transaction in this process has to go through here. sqlite3
 * multiplexes one connection, so a second `BEGIN` issued while another
 * transaction is open fails with "cannot start a transaction within a
 * transaction" — and statements from an unrelated task would otherwise land
 * inside someone else's transaction and be rolled back with it.
 */
function enqueueWrite(operation) {
  const next = writeQueue.then(operation);
  writeQueue = next.catch(() => {});
  return next;
}

/**
 * Run `body` inside a transaction, serialised behind every other writer.
 * Commits on success, rolls back and rethrows on failure.
 */
function withTransaction(db, body) {
  return enqueueWrite(async () => {
    await run(db, 'BEGIN IMMEDIATE TRANSACTION');
    try {
      const result = await body();
      await run(db, 'COMMIT');
      return result;
    } catch (error) {
      await run(db, 'ROLLBACK').catch(() => {});
      throw error;
    }
  });
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function isRateLimitError(error) {
  return /too many requests|rate limit|request limit/i.test(String(error?.message || error));
}

/**
 * The name of one catalog scope.
 *
 * The platform list is normalised first, not just deduped. A scope is defined
 * by the services it actually covers, so a key the server cannot cover has no
 * business in its name: left in, it names a scope that nobody else shares and
 * that the sync has no reason to fill, and the reader sits in front of a
 * permanently empty catalog. That is how a tile renamed from `pvod` to `vod`
 * could go on returning nothing long after the rename was migrated.
 */
function buildScopeKey(platforms, region = DEFAULT_REGION, languages = []) {
  const normalizedPlatforms = normalizePlatformKeys(platforms).sort();
  const normalizedLanguages = [...new Set((Array.isArray(languages) ? languages : []).filter(Boolean))].sort();
  return `region:${region}|platforms:${normalizedPlatforms.join(',')}|languages:${normalizedLanguages.join(',')}`;
}

async function ensureCatalogTables(db) {
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS catalog_cache_entries (
      scope_key TEXT NOT NULL,
      media_type TEXT NOT NULL,
      tmdb_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      overview TEXT,
      release_date TEXT,
      year TEXT,
      poster_url TEXT,
      backdrop_path TEXT,
      tmdb_rating REAL,
      tmdb_vote_count INTEGER,
      popularity REAL,
      original_language TEXT,
      genres_json TEXT DEFAULT '[]',
      imdb_id TEXT,
      rating_imdb TEXT,
      rating_imdb_num REAL,
      rating_rt TEXT,
      rating_rt_num REAL,
      rating_meta TEXT,
      rating_meta_num REAL,
      available_on_json TEXT DEFAULT '[]',
      available_on_keys_json TEXT DEFAULT '[]',
      -- Where a title can be rented or bought, kept apart from what a
      -- subscription covers, each store tagged with which of the two it offers.
      -- "On Apple TV" and "£13.99 on Apple TV" are not the same sentence, and
      -- one list cannot say both.
      purchase_on_json TEXT DEFAULT '[]',
      updated_at TEXT NOT NULL,
      first_seen_at TEXT,
      PRIMARY KEY (scope_key, media_type, tmdb_id)
    )`
  );

  // Migrate: add first_seen_at to existing tables that predate this column
  try {
    await run(db, `ALTER TABLE catalog_cache_entries ADD COLUMN first_seen_at TEXT`);
  } catch { /* column already exists */ }

  // Migrate: purchase_on_json arrived with the VOD tier.
  try {
    await run(db, `ALTER TABLE catalog_cache_entries ADD COLUMN purchase_on_json TEXT DEFAULT '[]'`);
  } catch { /* column already exists */ }

  // Migrate: runtime in minutes, filled by the identifier backfill from the
  // detail request it was already making. NULL means "not asked yet", 0 means
  // "asked, TMDB has none" — the same two-state trick NO_IMDB_ID plays, so a
  // title with no runtime is not re-queued forever. The sync's upsert does not
  // name this column, so a refresh keeps what the backfill learned.
  try {
    await run(db, `ALTER TABLE catalog_cache_entries ADD COLUMN runtime INTEGER`);
  } catch { /* column already exists */ }

  await run(
    db,
    `CREATE TABLE IF NOT EXISTS catalog_cache_state (
      scope_key TEXT PRIMARY KEY,
      platforms_json TEXT NOT NULL,
      languages_json TEXT NOT NULL,
      region TEXT NOT NULL,
      last_synced_at TEXT,
      item_count INTEGER DEFAULT 0
    )`
  );

  // Shared cross-scope ratings cache keyed by imdb_id.
  // Populated after every OMDB fetch so that any title rated once is reused
  // across all scopes without additional OMDB calls.
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS title_ratings (
      imdb_id         TEXT PRIMARY KEY,
      rating_imdb     TEXT,
      rating_imdb_num REAL,
      rating_rt       TEXT,
      rating_rt_num   REAL,
      rating_meta     TEXT,
      rating_meta_num REAL,
      fetched_at      TEXT NOT NULL
    )`
  );

  // Resolved Letterboxd rows, keyed by the normalised "name (year)" from the CSV.
  //
  // A watchlist upload replaces the saved list, so people re-upload the same few
  // hundred titles every time their Letterboxd list changes. Without this, each
  // upload paid the full TMDB search cost again for titles that had already been
  // resolved. Misses are cached too (item_id NULL) - an unresolvable row is the
  // most expensive kind, since it exhausts every fallback search before failing.
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS title_lookup_cache (
      lookup_key  TEXT PRIMARY KEY,
      item_id     TEXT,
      media_type  TEXT,
      title       TEXT,
      poster_url  TEXT,
      resolved_at TEXT NOT NULL
    )`
  );

  // Key-value store for app-level settings (e.g. provider config version)
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`
  );

  // User watchlist — created here so hydration queries can always reference it.
  // Also created in index.js and testHelpers.js; those are harmlessly idempotent.
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS watchlist_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      media_type TEXT,
      title TEXT,
      poster_url TEXT,
      added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, item_id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`
  );

  // User watched list — created here too so readCachedCatalog's "hide watched"
  // subquery can always reference it. Also created in index.js and
  // testHelpers.js; those are harmlessly idempotent.
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS watched_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      media_type TEXT,
      title TEXT,
      poster_url TEXT,
      watched_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, item_id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`
  );

  // Index to speed up the EXISTS subquery in hydrateScopeRatings.
  await run(
    db,
    `CREATE INDEX IF NOT EXISTS idx_watchlist_items_item_id ON watchlist_items(item_id)`
  );

  // Sort indexes must match buildSortExpression COLUMN FOR COLUMN, including the
  // tiebreaker. The original set indexed only the leading column, so every sort
  // that carries a tiebreaker — which is all but one of them — fell back to a
  // full scan plus a temp B-tree, the default popularity sort included.
  //
  // Names and column expressions here are compile-time constants, never derived
  // from user input, so templating them is safe.
  const sortIndexes = [
    ['idx_cce_popularity_v2',      'popularity DESC, tmdb_rating DESC'],
    ['idx_cce_tmdb_rating_v2',     'tmdb_rating DESC, popularity DESC'],
    ['idx_cce_rating_imdb_v2',     'rating_imdb_num DESC, popularity DESC'],
    ['idx_cce_rating_rt_v2',       'rating_rt_num DESC, popularity DESC'],
    ['idx_cce_rating_meta_v2',     'rating_meta_num DESC, popularity DESC'],
    ['idx_cce_release_date',       'release_date DESC'],
    ['idx_cce_release_date_asc',   "(CASE WHEN release_date IS NULL OR release_date = '' THEN 1 ELSE 0 END) ASC, release_date ASC"],
    ['idx_cce_recently_added_v2',  'first_seen_at DESC, updated_at DESC'],
    ['idx_cce_title',              'title COLLATE NOCASE ASC'],
  ];
  for (const [name, col] of sortIndexes) {
    await run(
      db,
      `CREATE INDEX IF NOT EXISTS ${name}
       ON catalog_cache_entries(scope_key, ${col})`
    );
  }

  // Lookups by title rather than by catalog. The primary key starts with
  // scope_key, so without these each one reads the whole table — and ./db runs
  // a statement to its end before the server does anything else. Once per saved
  // title, that stalled every request for longer than the app waits.
  // tests/integration/bigLibrarySpeed.test.js holds them to it.
  await run(db, `CREATE INDEX IF NOT EXISTS idx_cce_title_runtime
    ON catalog_cache_entries(media_type, tmdb_id, runtime)`);
  await run(db, `CREATE INDEX IF NOT EXISTS idx_cce_imdb_id
    ON catalog_cache_entries(imdb_id)`);
  await run(db, `CREATE INDEX IF NOT EXISTS idx_watched_items_item_id
    ON watched_items(item_id)`);

  // Retire the single-column versions the ones above replace. Leaving them
  // costs write time on every sync and gives the planner nothing.
  for (const stale of [
    'idx_cce_popularity',
    'idx_cce_tmdb_rating',
    'idx_cce_rating_imdb_num',
    'idx_cce_rating_rt_num',
    'idx_cce_rating_meta_num',
    'idx_cce_first_seen_at',
  ]) {
    await run(db, `DROP INDEX IF EXISTS ${stale}`);
  }

  // Per-user streaming availability cache for watchlist items.
  // Keyed by (user_id, item_id) so it never pollutes the shared scope catalog.
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS watchlist_streaming_cache (
      user_id              TEXT NOT NULL,
      item_id              TEXT NOT NULL,
      title                TEXT,
      poster_url           TEXT,
      overview             TEXT,
      release_date         TEXT,
      year                 TEXT,
      tmdb_rating          REAL,
      tmdb_vote_count      INTEGER,
      popularity           REAL,
      original_language    TEXT,
      genres_json          TEXT DEFAULT '[]',
      imdb_id              TEXT,
      available_on_json    TEXT DEFAULT '[]',
      available_on_keys_json TEXT DEFAULT '[]',
      purchase_on_json     TEXT DEFAULT '[]',
      checked_at           TEXT NOT NULL,
      PRIMARY KEY (user_id, item_id)
    )`
  );

  // Migrate: the same column, for a watchlist cache that predates the VOD tier.
  try {
    await run(db, `ALTER TABLE watchlist_streaming_cache ADD COLUMN purchase_on_json TEXT DEFAULT '[]'`);
  } catch { /* column already exists */ }

  // Migrate: runtime in minutes, from the detail request the lookup already
  // makes. A row saved before this has none until its next lookup; the
  // catalog's runtime for the same title stands in meanwhile.
  try {
    await run(db, `ALTER TABLE watchlist_streaming_cache ADD COLUMN runtime INTEGER`);
  } catch { /* column already exists */ }

  // The durable per-title cache and the Currently Watching list. Created here
  // so every bootstrap path — production, tests — gets them from one place.
  await ensureTitleCacheTables(db);
  await ensureCurrentlyWatchingTables(db);
  await ensureAnalyticsTables(db);
  await ensureWatchmodeTables(db);
  await ensureDiscoveryTables(db);
  await ensureAiTables(db);

  // Invalidate catalog cache if provider IDs have changed since last deploy
  const versionRow = await get(db, `SELECT value FROM app_settings WHERE key = 'provider_config_version'`);
  const storedVersion = versionRow ? Number(versionRow.value) : 0;
  if (storedVersion !== PROVIDER_CONFIG_VERSION) {
    await run(db, `DELETE FROM catalog_cache_state`);
    // The per-user watchlist availability is computed from the same provider
    // rules, so it is just as out of date. Marked rather than deleted, as the
    // refresh button does, so a failed re-fetch still has something to show.
    await run(db, `UPDATE watchlist_streaming_cache SET checked_at = ?`, [REVALIDATE_MARKER]);
    await run(
      db,
      `INSERT OR REPLACE INTO app_settings (key, value) VALUES ('provider_config_version', ?)`,
      [String(PROVIDER_CONFIG_VERSION)]
    );
    console.log(`[cache] Provider config updated to v${PROVIDER_CONFIG_VERSION} — catalog cache cleared`);
  }
}

function isScopeStale(stateRow) {
  // Never synced, or explicitly invalidated by the refresh button, which nulls
  // this column before kicking off the sync.
  if (!stateRow?.last_synced_at) {
    return true;
  }

  if (AUTO_SYNC_MS <= 0) {
    return false;
  }

  return Date.now() - new Date(stateRow.last_synced_at).getTime() >= AUTO_SYNC_MS;
}

/** Whether a cached availability row can be served as-is. See AUTO_SYNC_MS. */
function isAvailabilityFresh(cached) {
  if (!cached?.checked_at) return false;
  if (cached.checked_at === REVALIDATE_MARKER) return false;
  if (AUTO_SYNC_MS <= 0) return true;
  return Date.now() - new Date(cached.checked_at).getTime() < AUTO_SYNC_MS;
}

/**
 * Mark a user's cached availability rows for re-fetch. Called by the refresh
 * button; the re-fetch itself is lazy, on the next read of the watchlist view,
 * so pressing refresh never blocks on a walk of the whole saved list.
 */
async function invalidateWatchlistAvailability(db, userId) {
  await run(
    db,
    'UPDATE watchlist_streaming_cache SET checked_at = ? WHERE user_id = ?',
    [REVALIDATE_MARKER, String(userId)]
  );
}

// Bulk-copy ratings from title_ratings → catalog_cache_entries for a scope.
// Called after each sync so any title we've already rated (from another scope or
// a previous session) is immediately populated without OMDB calls.
async function populateRatingsFromCache(db, scopeKey) {
  const result = await run(
    db,
    `UPDATE catalog_cache_entries AS e
     SET rating_imdb     = tr.rating_imdb,
         rating_imdb_num = tr.rating_imdb_num,
         rating_rt       = tr.rating_rt,
         rating_rt_num   = tr.rating_rt_num,
         rating_meta     = tr.rating_meta,
         rating_meta_num = tr.rating_meta_num
     FROM title_ratings AS tr
     WHERE e.scope_key = ?
       AND e.imdb_id = tr.imdb_id
       AND (e.rating_imdb IS NULL OR e.rating_rt IS NULL OR e.rating_meta IS NULL)`,
    [scopeKey]
  );
  const count = result?.changes ?? 0;
  if (count > 0) {
    console.info(`Populated ${count} ratings from shared cache for ${scopeKey}`);
  }
}

async function syncScope(
  db,
  { platforms, languages, region = DEFAULT_REGION, forceRatingsRefresh = false }
) {
  const scopeKey = buildScopeKey(platforms, region, languages);
  if (syncLocks.has(scopeKey)) {
    return syncLocks.get(scopeKey);
  }

  const syncPromise = (async () => {
    // Depth per service comes from SNAPSHOT_PAGES_PER_SERVICE. Ratings and IMDb
    // ids are not fetched here: the sweep no longer asks TMDB about each title,
    // and the identifier backfill and rating hydration fill both in afterwards.
    const catalog = await fetchCatalogByPlatforms(platforms, {
      mediaType: 'all',
      sortBy: 'popularity',
      languagePageCount: 3,
      languages,
      restrictLanguages: Array.isArray(languages) && languages.length > 0,
      region,
    });

    // A sweep can finish having lost titles without that being an outage — but
    // it should never be silent, because the same counter goes up when a code
    // change starts throwing inside the mapper rather than when TMDB declines.
    const { discoverFailures = 0, enrichFailures = 0 } = catalog.meta || {};
    if (discoverFailures || enrichFailures) {
      console.warn(
        `[cache] ${scopeKey} synced with gaps: ${discoverFailures} discover pages ` +
        `and ${enrichFailures} titles could not be loaded`
      );
    }

    const syncStartTime = new Date().toISOString();

    // "Just Added" means new to the service since the last look, so a title can
    // only be stamped as arriving by a sync that had a last look to compare
    // with. A scope's first sync — or its first after a provider config change,
    // which clears the state rows — is a baseline: everything in it was already
    // there. Stamping those with today put several thousand long-available
    // titles at the top of Just Added the moment the catalog was swept deeper.
    // The baseline stamp sorts last, and COALESCE keeps it on later syncs.
    const hadBaseline = Boolean(
      await get(db, 'SELECT 1 AS present FROM catalog_cache_state WHERE scope_key = ?', [scopeKey])
    );
    const firstSeenStamp = hadBaseline ? syncStartTime : BASELINE_FIRST_SEEN;

    await enqueueWrite(async () => {
      await run(db, 'BEGIN IMMEDIATE TRANSACTION');
      try {
        for (const item of catalog.items) {
          await run(
            db,
            // On cold start, excluded.rating_* are real OMDB values → COALESCE takes them.
            // On re-sync (includeRatings: false), excluded.rating_* are null → COALESCE
            // keeps the existing hydrated values, so ratings never regress to null.
            `INSERT INTO catalog_cache_entries (
              scope_key, media_type, tmdb_id, title, overview, release_date, year, poster_url, backdrop_path,
              tmdb_rating, tmdb_vote_count, popularity, original_language, genres_json, imdb_id, rating_imdb,
              rating_imdb_num, rating_rt, rating_rt_num, rating_meta, rating_meta_num, available_on_json,
              available_on_keys_json, purchase_on_json, updated_at, first_seen_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(scope_key, media_type, tmdb_id) DO UPDATE SET
              title                = excluded.title,
              overview             = excluded.overview,
              release_date         = excluded.release_date,
              year                 = excluded.year,
              poster_url           = excluded.poster_url,
              backdrop_path        = excluded.backdrop_path,
              tmdb_rating          = excluded.tmdb_rating,
              tmdb_vote_count      = excluded.tmdb_vote_count,
              popularity           = excluded.popularity,
              original_language    = excluded.original_language,
              genres_json          = excluded.genres_json,
              imdb_id              = COALESCE(excluded.imdb_id, imdb_id),
              rating_imdb          = COALESCE(excluded.rating_imdb, rating_imdb),
              rating_imdb_num      = COALESCE(excluded.rating_imdb_num, rating_imdb_num),
              rating_rt            = COALESCE(excluded.rating_rt, rating_rt),
              rating_rt_num        = COALESCE(excluded.rating_rt_num, rating_rt_num),
              rating_meta          = COALESCE(excluded.rating_meta, rating_meta),
              rating_meta_num      = COALESCE(excluded.rating_meta_num, rating_meta_num),
              available_on_json    = excluded.available_on_json,
              available_on_keys_json = excluded.available_on_keys_json,
              purchase_on_json     = excluded.purchase_on_json,
              updated_at           = excluded.updated_at,
              first_seen_at        = COALESCE(first_seen_at, excluded.first_seen_at)`,
            [
              scopeKey,
              item.mediaType,
              item.tmdbId,
              item.title,
              item.overview || '',
              item.releaseDate || null,
              item.year || null,
              item.posterUrl || null,
              item.backdropPath || null,
              item.ratings?.tmdb || null,
              item.tmdbVoteCount || null,
              item.popularity || null,
              item.originalLanguage || null,
              JSON.stringify(item.genres || []),
              item.imdbId || null,
              item.ratings?.imdb || null,
              item.sortableRatings?.imdb || null,
              item.ratings?.rottenTomatoes || null,
              item.sortableRatings?.rottenTomatoes || null,
              item.ratings?.metacritic || null,
              item.sortableRatings?.metacritic || null,
              JSON.stringify(item.availableOn || []),
              JSON.stringify(item.availableOnKeys || []),
              JSON.stringify(item.purchaseOn || []),
              syncStartTime,
              firstSeenStamp, // first_seen_at — COALESCE keeps original on re-sync
            ]
          );
        }

        // Remove titles that are no longer in the catalog (updated_at not touched by this sync)
        await run(
          db,
          `DELETE FROM catalog_cache_entries WHERE scope_key = ? AND updated_at < ?`,
          [scopeKey, syncStartTime]
        );

        await run(
          db,
          `INSERT INTO catalog_cache_state (scope_key, platforms_json, languages_json, region, last_synced_at, item_count)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope_key) DO UPDATE SET
             platforms_json = excluded.platforms_json,
             languages_json = excluded.languages_json,
             region = excluded.region,
             last_synced_at = excluded.last_synced_at,
             item_count = excluded.item_count`,
          [
            scopeKey,
            JSON.stringify(platforms),
            JSON.stringify(languages),
            region,
            new Date().toISOString(),
            catalog.items.length,
          ]
        );

        await run(db, 'COMMIT');
      } catch (error) {
        await run(db, 'ROLLBACK');
        throw error;
      }
    });

    if (forceRatingsRefresh) {
      // Manual full refresh: clear current scope ratings and shared cached ratings
      // for this scope's titles so OMDB is re-fetched once for fresh values.
      await enqueueWrite(async () => {
        await run(db, 'BEGIN IMMEDIATE TRANSACTION');
        try {
          await run(
            db,
            `DELETE FROM title_ratings
             WHERE imdb_id IN (
               SELECT DISTINCT imdb_id
               FROM catalog_cache_entries
               WHERE scope_key = ?
                 AND imdb_id IS NOT NULL
                 AND imdb_id != ''
             )`,
            [scopeKey]
          );
          await run(
            db,
            `UPDATE catalog_cache_entries
             SET rating_imdb = NULL,
                 rating_imdb_num = NULL,
                 rating_rt = NULL,
                 rating_rt_num = NULL,
                 rating_meta = NULL,
                 rating_meta_num = NULL
             WHERE scope_key = ?`,
            [scopeKey]
          );
          await run(db, 'COMMIT');
        } catch (error) {
          await run(db, 'ROLLBACK');
          throw error;
        }
      });
    } else {
      // Normal sync: reuse shared ratings cache and avoid unnecessary OMDB calls.
      await populateRatingsFromCache(db, scopeKey).catch((err) => {
        console.warn(`populateRatingsFromCache failed for ${scopeKey}: ${err.message}`);
      });
    }

    hydrateScopeRatings(db, scopeKey).catch((error) => {
      console.error(`Background rating hydration failed for ${scopeKey}:`, error);
    });

    return { scopeKey, itemCount: catalog.items.length, meta: catalog.meta };
  })().then(
    (result) => {
      syncFailures.delete(scopeKey);
      return result;
    },
    (error) => {
      syncFailures.set(scopeKey, { message: error.message, at: Date.now() });
      throw error;
    }
  ).finally(() => {
    syncLocks.delete(scopeKey);
  });

  syncLocks.set(scopeKey, syncPromise);
  return syncPromise;
}

async function ensureScopeSynced(db, { platforms, languages, region = DEFAULT_REGION }) {
  const scopeKey = buildScopeKey(platforms, region, languages);
  const stateRow = await get(db, 'SELECT * FROM catalog_cache_state WHERE scope_key = ?', [scopeKey]);

  const failure = syncFailures.get(scopeKey);
  const coolingDown = failure && Date.now() - failure.at < SYNC_RETRY_COOLDOWN_MS;

  if (!stateRow) {
    if (!syncLocks.has(scopeKey) && !coolingDown) {
      syncScope(db, { platforms, languages, region }).catch((error) => {
        console.error(`Initial catalog sync failed for ${scopeKey}:`, error);
      });
    }
  } else if (isScopeStale(stateRow) && !syncLocks.has(scopeKey) && !coolingDown) {
    syncScope(db, { platforms, languages, region }).catch((error) => {
      console.error(`Background catalog refresh failed for ${scopeKey}:`, error);
    });
  }

  return scopeKey;
}

async function hydrateScopeRatings(db, scopeKey) {
  if (ratingHydrationLocks.has(scopeKey)) {
    return ratingHydrationLocks.get(scopeKey);
  }

  const hydrationPromise = (async () => {
    let consecutiveErrors = 0;
    const MAX_CONSECUTIVE_ERRORS = 5;

    while (true) {
      // Exit early if OMDB circuit breaker is tripped — hydration resumes after midnight reset
      if (isOmdbRateLimited()) {
        console.warn(`Rating hydration paused for ${scopeKey}: OMDB daily limit reached.`);
        return;
      }

      // Saved titles are rated before merely popular ones. The subqueries are
      // deliberately not filtered by user: this scope's cache is shared by every
      // user on the same platform set, so "someone saved this" is the right
      // global signal for what to spend an OMDB call on first.
      const rows = await all(
        db,
        `SELECT e.scope_key, e.media_type, e.tmdb_id, e.imdb_id,
                CASE
                  WHEN EXISTS (
                    SELECT 1 FROM watchlist_items w
                    WHERE w.item_id = e.media_type || '-' || CAST(e.tmdb_id AS TEXT)
                  ) THEN 0
                  WHEN EXISTS (
                    SELECT 1 FROM watched_items d
                    WHERE d.item_id = e.media_type || '-' || CAST(e.tmdb_id AS TEXT)
                  ) THEN 1
                  ELSE 2
                END AS saved_rank
         FROM catalog_cache_entries e
         WHERE e.scope_key = ?
           AND e.imdb_id IS NOT NULL
           AND e.imdb_id != ''
           AND (
             e.rating_imdb IS NULL OR
             e.rating_rt   IS NULL OR
             e.rating_meta IS NULL
           )
         ORDER BY saved_rank ASC, e.popularity DESC
         LIMIT ?`,
        [scopeKey, HYDRATION_BATCH_SIZE]
      );

      if (!rows.length) {
        return;
      }

      let updates;
      try {
        updates = (await mapWithConcurrency(
          rows,
          HYDRATION_CONCURRENCY,
          async (row) => {
            const ratings = await fetchOmdbRatings(row.imdb_id);
            // null means network/rate-limit error — skip so item stays in hydration queue
            if (ratings === null) return null;
            return { ...row, ratings };
          }
        )).filter(Boolean);
        consecutiveErrors = 0;
      } catch (error) {
        consecutiveErrors += 1;
        if (isRateLimitError(error) || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
          console.warn(`Rating hydration paused for ${scopeKey}: ${error.message}`);
          return;
        }
        continue;
      }

      if (!updates.length) {
        return;
      }

      await enqueueWrite(async () => {
        await run(db, 'BEGIN IMMEDIATE TRANSACTION');
        try {
          const now = new Date().toISOString();
          for (const update of updates) {
            const imdb     = update.ratings.imdb ?? '';
            const imdbNum  = toSortableRating(update.ratings.imdb);
            const rt       = update.ratings.rottenTomatoes ?? '';
            const rtNum    = toSortableRating(update.ratings.rottenTomatoes);
            const meta     = update.ratings.metacritic ?? '';
            const metaNum  = toSortableRating(update.ratings.metacritic);

            // Update this scope's entry
            // Use '' (not null) for missing ratings so the entry won't re-enter the hydration queue
            await run(
              db,
              `UPDATE catalog_cache_entries
               SET rating_imdb = ?, rating_imdb_num = ?,
                   rating_rt = ?, rating_rt_num = ?,
                   rating_meta = ?, rating_meta_num = ?,
                   updated_at = ?
               WHERE scope_key = ? AND media_type = ? AND tmdb_id = ?`,
              [imdb, imdbNum, rt, rtNum, meta, metaNum, now,
               update.scope_key, update.media_type, update.tmdb_id]
            );

            // Write to shared cross-scope ratings cache so other scopes get this for free
            if (update.imdb_id) {
              await run(
                db,
                `INSERT INTO title_ratings
                   (imdb_id, rating_imdb, rating_imdb_num, rating_rt, rating_rt_num, rating_meta, rating_meta_num, fetched_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(imdb_id) DO UPDATE SET
                   rating_imdb     = excluded.rating_imdb,
                   rating_imdb_num = excluded.rating_imdb_num,
                   rating_rt       = excluded.rating_rt,
                   rating_rt_num   = excluded.rating_rt_num,
                   rating_meta     = excluded.rating_meta,
                   rating_meta_num = excluded.rating_meta_num,
                   fetched_at      = excluded.fetched_at`,
                [update.imdb_id, imdb, imdbNum, rt, rtNum, meta, metaNum, now]
              );
            }
          }
          await run(db, 'COMMIT');
        } catch (error) {
          await run(db, 'ROLLBACK');
          throw error;
        }
      });

    }
  })().finally(() => {
    ratingHydrationLocks.delete(scopeKey);
  });

  ratingHydrationLocks.set(scopeKey, hydrationPromise);
  return hydrationPromise;
}

/**
 * Fetch and cache third-party ratings for the titles a user has actually saved.
 *
 * hydrateScopeRatings only ever walks `catalog_cache_entries`, so it can only
 * rate titles that made the popular discover snapshot. A watchlist or watched
 * entry outside that snapshot — the obscure film that is exactly why someone
 * keeps a watchlist — was never sent to OMDB at all, and rendered with empty
 * IMDb/RT/Metacritic forever.
 *
 * This closes that gap. Results land in `title_ratings`, the shared cache keyed
 * by imdb_id, so they are reused by every scope and by the watchlist views that
 * already read from it. Watchlist entries are rated before watched ones: the
 * watchlist views display scores, while the watched tab does not yet — rating
 * those is cache-warming for when they resurface in the catalog.
 *
 * Safe to call speculatively. It is a no-op once everything is cached, is
 * locked per user, and respects the OMDB circuit breaker.
 */
async function hydrateSavedTitleRatings(db, userId) {
  // A saved title's "movie-603", taken apart to match the catalog's own
  // columns. Gluing those together to match it instead rules out their index.
  const itemIdType = (t) => `substr(${t}.item_id, 1, instr(${t}.item_id, '-') - 1)`;
  const itemIdNumber = (t) => `CAST(substr(${t}.item_id, instr(${t}.item_id, '-') + 1) AS INTEGER)`;

  const lockKey = String(userId);
  if (savedRatingLocks.has(lockKey)) {
    return savedRatingLocks.get(lockKey);
  }

  const hydrationPromise = (async () => {
    if (isOmdbRateLimited()) return { fetched: 0, skipped: 'omdb_rate_limited' };

    // An imdb_id can come from the per-user watchlist availability cache (which
    // resolves it from TMDB) or from any scope's catalog entry for the same
    // title. Rows already in title_ratings are skipped entirely.
    const rows = await all(
      db,
      `SELECT imdb_id, MIN(saved_rank) AS saved_rank
       FROM (
         SELECT COALESCE(
                  (SELECT c.imdb_id FROM watchlist_streaming_cache c
                    WHERE c.user_id = ? AND c.item_id = w.item_id),
                  (SELECT e.imdb_id FROM catalog_cache_entries e
                    WHERE e.media_type = ${itemIdType('w')}
                      AND e.tmdb_id = ${itemIdNumber('w')}
                    LIMIT 1)
                ) AS imdb_id,
                0 AS saved_rank
         FROM watchlist_items w
         WHERE w.user_id = ?

         UNION ALL

         SELECT (SELECT e.imdb_id FROM catalog_cache_entries e
                  WHERE e.media_type = ${itemIdType('d')}
                    AND e.tmdb_id = ${itemIdNumber('d')}
                  LIMIT 1) AS imdb_id,
                1 AS saved_rank
         FROM watched_items d
         WHERE d.user_id = ?
       )
       WHERE imdb_id IS NOT NULL
         AND imdb_id != ''
         AND imdb_id NOT IN (SELECT imdb_id FROM title_ratings)
       GROUP BY imdb_id
       ORDER BY saved_rank ASC
       LIMIT ?`,
      [userId, userId, userId, SAVED_HYDRATION_BATCH]
    );

    if (!rows.length) return { fetched: 0 };

    const updates = (await mapWithConcurrency(rows, HYDRATION_CONCURRENCY, async (row) => {
      const ratings = await fetchOmdbRatings(row.imdb_id);
      // null means rate-limited or a network error — leave it uncached so the
      // next run retries it.
      if (ratings === null) return null;
      return { imdbId: row.imdb_id, ratings };
    })).filter(Boolean);

    if (!updates.length) return { fetched: 0 };

    await enqueueWrite(async () => {
      await run(db, 'BEGIN IMMEDIATE TRANSACTION');
      try {
        const now = new Date().toISOString();
        for (const update of updates) {
          const imdb    = update.ratings.imdb ?? '';
          const imdbNum = toSortableRating(update.ratings.imdb);
          const rt      = update.ratings.rottenTomatoes ?? '';
          const rtNum   = toSortableRating(update.ratings.rottenTomatoes);
          const meta    = update.ratings.metacritic ?? '';
          const metaNum = toSortableRating(update.ratings.metacritic);

          await run(
            db,
            `INSERT INTO title_ratings
               (imdb_id, rating_imdb, rating_imdb_num, rating_rt, rating_rt_num, rating_meta, rating_meta_num, fetched_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(imdb_id) DO UPDATE SET
               rating_imdb     = excluded.rating_imdb,
               rating_imdb_num = excluded.rating_imdb_num,
               rating_rt       = excluded.rating_rt,
               rating_rt_num   = excluded.rating_rt_num,
               rating_meta     = excluded.rating_meta,
               rating_meta_num = excluded.rating_meta_num,
               fetched_at      = excluded.fetched_at`,
            [update.imdbId, imdb, imdbNum, rt, rtNum, meta, metaNum, now]
          );

          // Mirror into any scope that already holds this title, so the catalog
          // shows the score without waiting for its own hydration pass.
          await run(
            db,
            `UPDATE catalog_cache_entries
             SET rating_imdb = ?, rating_imdb_num = ?,
                 rating_rt = ?, rating_rt_num = ?,
                 rating_meta = ?, rating_meta_num = ?
             WHERE imdb_id = ?
               AND (rating_imdb IS NULL OR rating_rt IS NULL OR rating_meta IS NULL)`,
            [imdb, imdbNum, rt, rtNum, meta, metaNum, update.imdbId]
          );
        }
        await run(db, 'COMMIT');
      } catch (error) {
        await run(db, 'ROLLBACK');
        throw error;
      }
    });

    return { fetched: updates.length };
  })().finally(() => {
    savedRatingLocks.delete(lockKey);
  });

  savedRatingLocks.set(lockKey, hydrationPromise);
  return hydrationPromise;
}

/**
 * Minutes, from a TMDB detail response. 0 when TMDB has none.
 *
 * A film carries `runtime`. A series carries `episode_run_time`, which TMDB
 * has let go empty for most newer shows, so the last aired episode's own
 * runtime stands in for it.
 */
function runtimeFromDetails(details) {
  const candidates = [
    details?.runtime,
    Array.isArray(details?.episode_run_time) ? details.episode_run_time[0] : null,
    details?.last_episode_to_air?.runtime,
  ];
  const minutes = candidates.find((value) => Number.isFinite(value) && value > 0);
  return minutes ? Math.round(minutes) : 0;
}

/**
 * Keep the backfill's detail response in the per-title cache.
 *
 * Only a response that actually carries credits is stored: a payload without
 * them would still look "current" to the detail sheet and leave it with no
 * cast for good. A row that is already current is left alone — it may hold a
 * Refresh the user asked for, which this must not quietly replace.
 */
async function cacheBackfilledDetails(db, update) {
  const details = update.details;
  if (!details || !details.id || !details.credits) return;
  try {
    const existing = await get(
      db,
      'SELECT payload_json FROM title_details_cache WHERE media_type = ? AND tmdb_id = ?',
      [update.media_type, update.tmdb_id]
    );
    if (existing && payloadIsCurrent(existing.payload_json)) return;
    await storeDetails(db, update.media_type, update.tmdb_id, details);
  } catch (error) {
    // The catalog row is what the backfill is for; a failed side-write to the
    // detail cache only means the sheet fetches the title itself, as before.
    console.warn(`Detail cache write skipped for ${update.media_type}-${update.tmdb_id}: ${error.message}`);
  }
}

async function backfillScopeIdentifiers(db, scopeKey) {
  if (identifierBackfillLocks.has(scopeKey)) {
    return identifierBackfillLocks.get(scopeKey);
  }

  const backfillPromise = (async () => {
    let consecutiveErrors = 0;
    const MAX_CONSECUTIVE_ERRORS = 5;
    let iterations = 0;

    while (true) {
      // Safety net: a scope holds at most MAX_SNAPSHOT_ITEMS rows, so a healthy
      // backfill drains in ~25 batches. Anything beyond MAX_BACKFILL_ITERATIONS
      // means rows are being re-selected without making progress — bail rather
      // than spin against TMDB.
      iterations += 1;
      if (iterations > MAX_BACKFILL_ITERATIONS) {
        console.warn(
          `Identifier backfill for ${scopeKey} stopped after ${MAX_BACKFILL_ITERATIONS} batches without draining the queue.`
        );
        return;
      }

      const rows = await all(
        db,
        `SELECT scope_key, media_type, tmdb_id
         FROM catalog_cache_entries
         WHERE scope_key = ?
           AND (imdb_id IS NULL OR runtime IS NULL)
         LIMIT ?`,
        [scopeKey, HYDRATION_BATCH_SIZE]
      );

      if (!rows.length) {
        return;
      }

      let updates;
      try {
        updates = (await mapWithConcurrency(rows, HYDRATION_CONCURRENCY, async (row) => {
          // One request, as before — but it now carries credits, keywords and
          // the US certificate alongside the IMDb id. All of it used to be
          // thrown away here and fetched a second time the moment someone
          // opened the title; now the detail sheet, the analytics page and
          // anything that needs to know what a film is about can read it from
          // SQLite instead.
          const details = await fetchTitleDetails(row.media_type, row.tmdb_id, {
            includeExternalIds: true,
            includeCredits: true,
          });

          // NO_IMDB_ID (not null) when TMDB has no IMDb ID for this title —
          // plenty of smaller TV series and regional films have none. Writing
          // null back would leave the row matching `imdb_id IS NULL`, so the
          // next SELECT would return it again and the loop would never end.
          // Runtime follows the same rule with 0 as its "asked, none" value.
          return {
            ...row,
            imdbId: details?.external_ids?.imdb_id || NO_IMDB_ID,
            runtime: runtimeFromDetails(details),
            details,
          };
        })).filter(Boolean);
        consecutiveErrors = 0;
      } catch (error) {
        consecutiveErrors += 1;
        if (isRateLimitError(error) || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
          console.warn(`Identifier backfill paused for ${scopeKey}: ${error.message}`);
          return;
        }
        continue;
      }

      if (!updates.length) {
        return;
      }

      await enqueueWrite(async () => {
        await run(db, 'BEGIN IMMEDIATE TRANSACTION');
        try {
          for (const update of updates) {
            // COALESCE keeps an id an earlier pass already resolved: a row
            // re-queued only for its runtime must not lose a real IMDb id to
            // a response that happened to lack one.
            await run(
              db,
              `UPDATE catalog_cache_entries
               SET imdb_id = COALESCE(imdb_id, ?), runtime = ?, updated_at = ?
               WHERE scope_key = ? AND media_type = ? AND tmdb_id = ?`,
              [
                update.imdbId,
                update.runtime,
                new Date().toISOString(),
                update.scope_key,
                update.media_type,
                update.tmdb_id,
              ]
            );
            await cacheBackfilledDetails(db, update);
          }
          await run(db, 'COMMIT');
        } catch (error) {
          await run(db, 'ROLLBACK');
          throw error;
        }
      });

      // Ratings another scope already paid for, copied before any OMDB request.
      // The sweep used to fetch IMDb ids up front and do this straight away;
      // with ids arriving here instead, skipping it would send every title to
      // OMDB — about a thousand a day on the free tier — for ratings the
      // shared cache already holds.
      await populateRatingsFromCache(db, scopeKey).catch((err) => {
        console.warn(`populateRatingsFromCache failed after backfill for ${scopeKey}: ${err.message}`);
      });
      hydrateScopeRatings(db, scopeKey).catch((error) => {
        console.error('Deferred rating hydration failed after identifier backfill', scopeKey, error);
      });
    }
  })().finally(() => {
    identifierBackfillLocks.delete(scopeKey);
  });

  identifierBackfillLocks.set(scopeKey, backfillPromise);
  return backfillPromise;
}

function toSortableRating(value) {
  if (!value || typeof value !== 'string') {
    return null;
  }

  if (value.endsWith('%')) {
    return Number(value.replace('%', ''));
  }

  if (value.includes('/10')) {
    return Number(value.split('/')[0]);
  }

  if (value.includes('/100')) {
    return Number(value.split('/')[0]);
  }

  return null;
}

/**
 * Every ordering ends in `tmdb_id`, and that is not decoration.
 *
 * Results are paged with LIMIT/OFFSET, which re-runs the whole query per page.
 * If the ORDER BY leaves rows tied, SQLite may break the tie differently on
 * each run, and a row that moves across the page boundary between two requests
 * is either **shown twice or never shown at all**. Nothing about that looks like
 * a bug from the outside: the reader sees a duplicate, or simply never sees a
 * film that is sitting in the catalog.
 *
 * Ties are not rare here — they are the normal case for several of these
 * columns. `recently_added` is the worst: a sync stamps every row it writes
 * with the same `first_seen_at`, so one refresh can leave several hundred rows
 * in a single tie group, which is most of a page either side of every boundary.
 * `tmdb_id` is unique per row, so appending it makes each ordering total.
 */
/**
 * `media_type` as well as `tmdb_id`, because the primary key is
 * (scope_key, media_type, tmdb_id): a query is already scoped to one
 * scope_key, but a film and a series can share a TMDB id, so the number alone
 * does not identify a row.
 */
const STABLE = 'media_type ASC, tmdb_id ASC';

function buildSortExpression(sortBy) {
  switch (sortBy) {
    case 'title':
      return `title COLLATE NOCASE ASC, ${STABLE}`;
    case 'release_date':
      return `release_date DESC, ${STABLE}`;
    case 'release_date_asc':
      return `CASE WHEN release_date IS NULL OR release_date = '' THEN 1 ELSE 0 END ASC, release_date ASC, ${STABLE}`;
    case 'recently_added':
      return `first_seen_at DESC, updated_at DESC, ${STABLE}`;
    case 'runtime':
      // Shortest first; a title whose length is not known yet goes last.
      return `CASE WHEN runtime > 0 THEN 0 ELSE 1 END ASC, runtime ASC, popularity DESC, ${STABLE}`;
    case 'tmdb':
      return `tmdb_rating DESC, popularity DESC, ${STABLE}`;
    case 'imdb':
      return `rating_imdb_num DESC, popularity DESC, ${STABLE}`;
    case 'rotten_tomatoes':
      return `rating_rt_num DESC, popularity DESC, ${STABLE}`;
    case 'metacritic':
      return `rating_meta_num DESC, popularity DESC, ${STABLE}`;
    case 'popularity':
    default:
      return `popularity DESC, tmdb_rating DESC, ${STABLE}`;
  }
}

/**
 * A minimum score on one rating source, as the catalog and Tonight take it.
 *
 * Each source keeps its own scale — IMDb and TMDb out of 10, Rotten Tomatoes
 * and Metacritic out of 100 — so a threshold is only meaningful alongside the
 * source it was set on, and the two travel together.
 */
const RATING_FILTER_SOURCES = {
  imdb: { column: 'rating_imdb_num', sortable: 'imdb', max: 10 },
  rt: { column: 'rating_rt_num', sortable: 'rottenTomatoes', max: 100 },
  metacritic: { column: 'rating_meta_num', sortable: 'metacritic', max: 100 },
  tmdb: { column: 'tmdb_rating', sortable: 'tmdb', max: 10 },
};

/** `{ source, value }` when both are usable, otherwise null (no filter). */
function normalizeRatingFilter(input) {
  if (!input || typeof input !== 'object') return null;
  const spec = RATING_FILTER_SOURCES[input.source];
  const value = Number(input.value);
  if (!spec || !Number.isFinite(value) || value <= 0 || value > spec.max) return null;
  return { source: input.source, value };
}

/**
 * The same test in JavaScript, for lists built outside SQL (the watchlist).
 * A title with no score from that source does not pass: "IMDb 7 and up" that
 * lets in titles IMDb has not rated is not the filter that was asked for.
 */
function meetsRatingFilter(item, filter) {
  if (!filter) return true;
  const spec = RATING_FILTER_SOURCES[filter.source];
  const score = Number(item?.sortableRatings?.[spec.sortable]);
  return Number.isFinite(score) && score >= filter.value;
}

async function readCachedCatalog(
  db,
  {
    scopeKey,
    mediaType = 'all',
    sortBy = 'popularity',
    page = 1,
    pageSize = 24,
    serviceFilters = [],
    languageFilters = [],
    genreFilters = [],
    yearMin = null,
    yearMax = null,
    runtimeMin = null,
    runtimeMax = null,
    minRating = null,
    excludeWatchedForUserId = null,
    excludeWatchlistForUserId = null,
  }
) {
  const filters = ['scope_key = ?'];
  const params = [scopeKey];
  const normalizedServiceFilters = [...new Set(serviceFilters.filter(Boolean))];
  const normalizedLanguageFilters = [...new Set(languageFilters.filter(Boolean))];
  const normalizedGenreFilters = [...new Set(genreFilters.filter(Boolean))];

  if (mediaType === 'movie' || mediaType === 'tv') {
    filters.push('media_type = ?');
    params.push(mediaType);
  } else if (mediaType === 'documentary') {
    filters.push("genres_json LIKE '%Documentary%'");
  }

  if (normalizedLanguageFilters.length) {
    filters.push(`original_language IN (${normalizedLanguageFilters.map(() => '?').join(', ')})`);
    params.push(...normalizedLanguageFilters);
  }

  if (normalizedServiceFilters.length) {
    filters.push(
      `(${normalizedServiceFilters
        .map(() => 'available_on_keys_json LIKE ?')
        .join(' OR ')})`
    );
    params.push(...normalizedServiceFilters.map((providerKey) => `%\"${providerKey}\"%`));
  }

  if (normalizedGenreFilters.length) {
    // Anime is a special case: Animation + Japanese language
    const genreClauses = normalizedGenreFilters.map((g) => {
      if (g === 'anime') return `(genres_json LIKE '%Animation%' AND original_language = 'ja')`;
      return `genres_json LIKE ?`;
    });
    filters.push(`(${genreClauses.join(' OR ')})`);
    normalizedGenreFilters
      .filter((g) => g !== 'anime')
      .forEach((g) => params.push(`%${g}%`));
  }

  if (yearMin) {
    filters.push('CAST(year AS INTEGER) >= ?');
    params.push(Number(yearMin));
  }

  if (yearMax) {
    filters.push('CAST(year AS INTEGER) <= ?');
    params.push(Number(yearMax));
  }

  // Minimum rating. A title that source has not scored is left out, as with
  // running time: NULL never compares true, and a missing score stored as 0
  // is below any threshold normalizeRatingFilter accepts.
  const ratingFilter = normalizeRatingFilter(minRating);
  if (ratingFilter) {
    const { column } = RATING_FILTER_SOURCES[ratingFilter.source];
    filters.push(`${column} >= ?`);
    params.push(ratingFilter.value);
  }

  // Running time. A title whose runtime is not known yet (NULL) or that TMDB
  // has none for (0) is left out of a runtime-filtered list rather than let
  // in: "under 90 minutes" that quietly includes a three-hour film is worse
  // than one that is briefly short while the backfill catches up.
  const runtimeMinValue = Number(runtimeMin);
  const runtimeMaxValue = Number(runtimeMax);
  if (runtimeMin !== null && runtimeMin !== undefined && runtimeMin !== '' && Number.isFinite(runtimeMinValue)) {
    filters.push('runtime > 0 AND runtime >= ?');
    params.push(runtimeMinValue);
  }
  if (runtimeMax !== null && runtimeMax !== undefined && runtimeMax !== '' && Number.isFinite(runtimeMaxValue)) {
    filters.push('runtime > 0 AND runtime <= ?');
    params.push(runtimeMaxValue);
  }

  // "Hide watched" as a correlated subquery rather than a NOT IN list of every
  // watched item_id. A Letterboxd import can run to five figures, and SQLite
  // caps a statement at 32,766 bound variables — and this WHERE clause is bound
  // three times per request. One parameter holds regardless of list size, and
  // watched_items' UNIQUE(user_id, item_id) index serves the lookup.
  if (excludeWatchedForUserId !== null && excludeWatchedForUserId !== undefined) {
    // "Watched" lives in two tables, because two importers write them. The
    // Settings import and the detail sheet's toggle fill `watched_items`; the
    // one-button export import on the Analytics page — the one that takes the
    // whole folder, and so the one people use — fills `letterboxd_entries` and
    // nothing else. Reading only the first left an imported history entirely
    // visible with Hide Watched on. The For You page had already patched this
    // for itself after the query; doing it here makes every page agree.
    //
    // Three separate NOT EXISTS rather than one with ORs, so each can seek its
    // own index instead of scanning the reader's whole diary once per title.
    filters.push(
      `NOT EXISTS (
         SELECT 1 FROM watched_items w
         WHERE w.user_id = ?
           AND w.item_id = catalog_cache_entries.media_type || '-' || CAST(catalog_cache_entries.tmdb_id AS TEXT)
       )`,
      // A diary film resolved to a TMDB id: the id is the evidence.
      `NOT EXISTS (
         SELECT 1 FROM letterboxd_entries e
         WHERE e.user_id = ?
           AND (e.source IS NULL OR e.source <> 'watchlist')
           AND e.item_id = catalog_cache_entries.media_type || '-' || CAST(catalog_cache_entries.tmdb_id AS TEXT)
       )`,
      // One not resolved yet — resolution runs when the Analytics page asks,
      // so a fresh import is mostly these. Matched on the film key the import
      // wrote, the same "name|year" the For You page matches on. Films only:
      // a Letterboxd diary has nothing else in it. SQLite's lower() folds
      // ASCII only, so a title with a capital outside it can slip through
      // until the row is resolved; the id match above then catches it.
      `NOT EXISTS (
         SELECT 1 FROM letterboxd_entries e
         WHERE e.user_id = ?
           AND (e.source IS NULL OR e.source <> 'watchlist')
           AND (e.item_id IS NULL OR e.item_id = '')
           AND catalog_cache_entries.media_type = 'movie'
           AND e.film_key = lower(trim(catalog_cache_entries.title)) || '|'
                            || COALESCE(CAST(CAST(catalog_cache_entries.year AS INTEGER) AS TEXT), '')
       )`
    );
    params.push(excludeWatchedForUserId, excludeWatchedForUserId, excludeWatchedForUserId);
  }

  // Saved-for-later, excluded separately from watched because the two are
  // different questions and the callers want different answers. The catalog
  // hides watched titles on request and keeps the watchlist visible — browsing
  // is where you go to *see* what you saved. Discovery is the opposite: a right
  // swipe adds to the watchlist, so a card for something already on it offers
  // the reader a thing they already have and a swipe that does nothing.
  if (excludeWatchlistForUserId !== null && excludeWatchlistForUserId !== undefined) {
    filters.push(
      `NOT EXISTS (
         SELECT 1 FROM watchlist_items l
         WHERE l.user_id = ?
           AND l.item_id = catalog_cache_entries.media_type || '-' || CAST(catalog_cache_entries.tmdb_id AS TEXT)
       )`
    );
    params.push(excludeWatchlistForUserId);
  }

  const whereClause = filters.join(' AND ');

  // Must use the same predicate as backfillScopeIdentifiers. An entry already
  // resolved to NO_IMDB_ID is not "missing" — counting it here would re-fire the
  // backfill on every page load for a title TMDB will never have an ID for.
  //
  // EXISTS, not COUNT: the answer is only ever used as a boolean, so stopping at
  // the first match beats counting the whole filtered set on every request.
  const missingImdbIdsRow = await get(
    db,
    `SELECT 1 AS present
     FROM catalog_cache_entries
     WHERE ${whereClause}
       AND (imdb_id IS NULL OR runtime IS NULL)
     LIMIT 1`,
    params
  );

  if (missingImdbIdsRow) {
    backfillScopeIdentifiers(db, scopeKey).catch((error) => {
      console.error(`Identifier backfill skipped for ${scopeKey}:`, error.message);
    });
  }

  const sortExpression = buildSortExpression(sortBy);
  const countRow = await get(
    db,
    `SELECT COUNT(*) AS count FROM catalog_cache_entries WHERE ${whereClause}`,
    params
  );
  const totalCount = countRow?.count || 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const currentPage = Math.min(Math.max(page, 1), totalPages);
  const offset = (currentPage - 1) * pageSize;
  const readPageRows = () =>
    all(
      db,
      `SELECT * FROM catalog_cache_entries
       WHERE ${whereClause}
       ORDER BY ${sortExpression}
       LIMIT ? OFFSET ?`,
      [...params, pageSize, offset]
    );

  let rows = await readPageRows();

  const items = rows.map((row) => ({
    id: `${row.media_type}-${row.tmdb_id}`,
    tmdbId: row.tmdb_id,
    mediaType: row.media_type,
    title: row.title,
    overview: row.overview,
    releaseDate: row.release_date,
    year: row.year ? parseInt(row.year, 10) : null,
    posterUrl: row.poster_url,
    backdropPath: row.backdrop_path,
    tmdbVoteCount: row.tmdb_vote_count,
    popularity: row.popularity,
    originalLanguage: row.original_language,
    genres: JSON.parse(row.genres_json || '[]'),
    imdbId: row.imdb_id,
    // Minutes, or null while unknown. 0 is storage's "TMDB has none" and means
    // the same thing to a reader.
    runtime: row.runtime > 0 ? row.runtime : null,
    ratings: {
      tmdb: row.tmdb_rating,
      imdb: row.rating_imdb,
      rottenTomatoes: row.rating_rt,
      metacritic: row.rating_meta,
    },
    sortableRatings: {
      tmdb: row.tmdb_rating,
      imdb: row.rating_imdb_num,
      rottenTomatoes: row.rating_rt_num,
      metacritic: row.rating_meta_num,
    },
    availableOn: JSON.parse(row.available_on_json || '[]'),
    availableOnKeys: JSON.parse(row.available_on_keys_json || '[]'),
    purchaseOn: JSON.parse(row.purchase_on_json || '[]'),
  }));

  const stateRow = await get(db, 'SELECT * FROM catalog_cache_state WHERE scope_key = ?', [scopeKey]);

  return {
    items,
    meta: {
      mediaType,
      sortBy,
      region: stateRow?.region || DEFAULT_REGION,
      languages: JSON.parse(stateRow?.languages_json || '[]'),
      activeServiceFilters: normalizedServiceFilters,
      activeLanguageFilters: normalizedLanguageFilters,
      page: currentPage,
      pageSize,
      platformCount: JSON.parse(stateRow?.platforms_json || '[]').length,
      resultCount: totalCount,
      visibleCount: items.length,
      totalPages,
      hasMore: currentPage < totalPages,
      lastUpdatedAt: stateRow?.last_synced_at || null,
      refreshing:
        syncLocks.has(scopeKey) ||
        identifierBackfillLocks.has(scopeKey) ||
        ratingHydrationLocks.has(scopeKey),
      syncError: totalCount === 0 && !stateRow ? (syncFailures.get(scopeKey)?.message || null) : null,
      cacheMode: 'manual_refresh',
    },
  };
}

// ── Watchlist streaming availability ─────────────────────────────────────────
// Build a provider ID → { key, name } map from PLATFORM_CONFIG for the given
// set of platform keys. Supports both single `id` and multi-`ids` entries.
function buildProviderLookupMap(platforms) {
  const map = new Map();
  for (const key of platforms) {
    const config = PLATFORM_CONFIG[key];
    if (!config) continue;
    const ids = config.ids || (config.id ? [config.id] : []);
    for (const id of ids) {
      // `purchase` rides along: it is how extractAvailability knows the user
      // asked for rentals at all.
      map.set(id, { key, name: config.name, purchase: Boolean(config.purchase) });
    }
  }
  return map;
}

// Extract provider names+keys from a TMDB watch/providers response.
function extractAvailability(watchProviders, providerMap, region) {
  // Subscription, free and ad-supported alike — see INCLUDED_MONETIZATION in
  // movieService. Reading only `flatrate` here is why a watchlist title on Tubi
  // or Pluto came back with an empty availableOn even after the discover query
  // had found it.
  //
  // Rentals and purchases ride along only when the user picked VOD, and are
  // kept in a list of their own: this is the watchlist view, where "where can I
  // watch this" and "what would it cost me" are different questions.
  const includePurchase = selectionIncludesPurchase(providerMap);
  const offers = includedProviders(watchProviders, region, { includePurchase });
  const seen = new Set();
  const names = [];
  const keys = [];
  const purchaseOffers = [];
  for (const p of offers) {
    if (VOD_MONETIZATION.includes(p.tier)) {
      if (isExcludedVodStore(p)) continue;
      // Named as TMDB gives it, not from the id list: whoever sells it, you can
      // buy it, so a storefront nobody thought to list still reads correctly.
      // Rent and buy are kept apart per store — see normalizeProviders.
      if (p.provider_name) {
        const existing = purchaseOffers.find((o) => o.name === p.provider_name);
        if (existing) {
          if (!existing.tiers.includes(p.tier)) existing.tiers.push(p.tier);
        } else {
          purchaseOffers.push({ name: p.provider_name, tiers: [p.tier] });
        }
        if (!keys.includes(VOD_KEY)) keys.push(VOD_KEY);
      }
      continue;
    }
    const entry = providerMap.get(p.provider_id);
    if (entry && !seen.has(entry.key)) {
      seen.add(entry.key);
      names.push(entry.name);
      keys.push(entry.key);
    }
  }
  return { names, keys, purchaseOffers };
}

/**
 * A cached availability row, as it reads for the services picked now.
 *
 * The row's names line up with its non-VOD keys, in order: extractAvailability
 * pushes the two together, and the VOD key alone stands for the purchase list.
 */
function currentAvailability(cached, platformSet) {
  const keys = JSON.parse(cached.available_on_keys_json || '[]');
  const names = JSON.parse(cached.available_on_json || '[]');
  const subscriptionKeys = keys.filter((k) => k !== VOD_KEY);
  const availableOn = [];
  const availableKeys = [];
  subscriptionKeys.forEach((key, i) => {
    if (!platformSet.has(key)) return;
    availableKeys.push(key);
    if (names[i]) availableOn.push(names[i]);
  });
  const hasVod = platformSet.has(VOD_KEY);
  const purchaseOn = hasVod ? JSON.parse(cached.purchase_on_json || '[]') : [];
  if (hasVod && keys.includes(VOD_KEY)) availableKeys.push(VOD_KEY);
  return { availableOn, availableKeys, purchaseOn };
}

/** How many watchlist titles are looked up on TMDB at once. */
const WATCHLIST_LOOKUP_CONCURRENCY = 5;
/** Readers whose aged availability rows are being refreshed right now. */
const availabilityRefreshes = new Set();

/**
 * Look one saved title up on TMDB and cache where it streams. Returns the
 * fresh cache row, or the stale one if the lookup failed, or null if there was
 * never one.
 */
async function refreshWatchlistAvailability(db, userId, entry, providerMap, region, nowIso) {
  const { row, mediaType, tmdbId, cached } = entry;
  try {
    const details = await fetchTitleDetails(mediaType, tmdbId, { includeExternalIds: true });
    if (!details) return cached;
    const available = extractAvailability(details['watch/providers'], providerMap, region);
    const vals = [
      userId,
      row.item_id,
      details.title || details.name || row.title || 'Unknown',
      details.poster_path
        ? `https://image.tmdb.org/t/p/w500${details.poster_path}`
        : (row.poster_url || null),
      details.overview || null,
      details.release_date || details.first_air_date || null,
      (details.release_date || details.first_air_date || '').slice(0, 4) || null,
      details.vote_average || null,
      details.vote_count || null,
      details.popularity || null,
      details.original_language || null,
      JSON.stringify((details.genres || []).map((g) => g.name)),
      details.external_ids?.imdb_id || null,
      JSON.stringify(available.names),
      JSON.stringify(available.keys),
      JSON.stringify(available.purchaseOffers || []),
      nowIso,
      runtimeFromDetails(details),
    ];
    await run(db,
      `INSERT OR REPLACE INTO watchlist_streaming_cache
         (user_id, item_id, title, poster_url, overview, release_date, year,
          tmdb_rating, tmdb_vote_count, popularity, original_language, genres_json, imdb_id,
          available_on_json, available_on_keys_json, purchase_on_json, checked_at, runtime)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      vals
    );
    return {
      title: vals[2], poster_url: vals[3], overview: vals[4],
      release_date: vals[5], year: vals[6], tmdb_rating: vals[7],
      tmdb_vote_count: vals[8], popularity: vals[9], original_language: vals[10],
      genres_json: vals[11], imdb_id: vals[12],
      available_on_json: vals[13], available_on_keys_json: vals[14],
      purchase_on_json: vals[15], runtime: vals[17],
    };
  } catch (e) {
    console.error(`[watchlist-streaming] Failed to fetch ${row.item_id}:`, e.message);
    // Stale data, where there is some, beats none.
    return cached;
  }
}

/**
 * For each item in `watchlistRows`, fetch current streaming availability from
 * TMDB (with 24-hour per-user cache in `watchlist_streaming_cache`) and return
 * the items with `availableOn` / `availableOnKeys` annotated.
 *
 * `streamingOnly` selects between the two watchlist views the clients offer:
 *   false — every watchlist item, whether or not it is streaming anywhere.
 *           This is a 1:1 mirror of the user's watchlist ("From watchlist").
 *   true  — only items available on at least one of the user's platforms
 *           ("Streaming watchlist"). A filtered subset, by design.
 *
 * With `streamingOnly: false` and no platforms selected, items still come back;
 * they simply carry empty availability.
 *
 * Scoping guarantees:
 *  - `watchlistRows` is pre-filtered to `user_id` by the caller.
 *  - Cache lookups use both `user_id` AND `item_id`, so rows from other users
 *    cannot leak in.
 *  - `item_id` must match `/^(movie|tv)-(\d+)$/`; malformed ids are skipped.
 *  - When an item is removed from the watchlist, its cache row is also deleted
 *    by the `DELETE /watchlist/:item_id` handler, preventing stale results.
 *
 * This intentionally bypasses `catalog_cache_entries` so obscure / non-popular
 * titles that never appear in the top-300 discover snapshot are still found.
 */
async function getWatchlistItemsWithAvailability(
  db,
  userId,
  watchlistRows,
  platforms,
  region,
  { streamingOnly = true } = {}
) {
  if (!watchlistRows.length) return [];
  // Availability can only be judged against a set of platforms; with none
  // selected there is nothing to filter by, so the streaming view is empty.
  if (streamingOnly && !platforms.length) return [];

  const providerMap = buildProviderLookupMap(platforms);
  const platformSet = new Set(platforms);
  const nowIso = new Date().toISOString();
  const result = [];

  // Read every cached answer first, then look up the stale ones several at a
  // time. One at a time, a long watchlist's first load outlasted the app's
  // thirty-second timeout, so it failed before it could show anything.
  const entries = [];
  for (const row of watchlistRows) {
    const m = row.item_id.match(/^(movie|tv)-(\d+)$/);
    if (!m) continue;
    const cached = await get(db,
      'SELECT * FROM watchlist_streaming_cache WHERE user_id = ? AND item_id = ?',
      [userId, row.item_id]
    );
    entries.push({ row, mediaType: m[1], tmdbId: parseInt(m[2], 10), cached });
  }

  // A row that has only grown old is shown as it is and refreshed behind the
  // response. One that was never looked up, or that Refresh Catalog or a change
  // of services marked, is waited for.
  const outdated = entries.filter((entry) => !isAvailabilityFresh(entry.cached));
  const isAged = ({ cached }) => Boolean(cached?.checked_at) && cached.checked_at !== REVALIDATE_MARKER;
  const aged = outdated.filter(isAged);
  if (aged.length && !availabilityRefreshes.has(userId)) {
    availabilityRefreshes.add(userId);
    mapWithConcurrency(aged, WATCHLIST_LOOKUP_CONCURRENCY, (entry) =>
      refreshWatchlistAvailability(db, userId, entry, providerMap, region, nowIso))
      .catch((e) => console.error('[watchlist-streaming] background refresh failed:', e.message))
      .finally(() => availabilityRefreshes.delete(userId));
  }

  await mapWithConcurrency(
    outdated.filter((entry) => !isAged(entry)),
    WATCHLIST_LOOKUP_CONCURRENCY,
    async (entry) => {
      entry.cached = await refreshWatchlistAvailability(db, userId, entry, providerMap, region, nowIso);
    }
  );

  for (const { row, mediaType, tmdbId, cached } of entries) {
    if (!cached) {
      // TMDB could not be asked and nothing is cached. This used to drop the
      // film — from From Watchlist too, which is meant to mirror the whole list,
      // and three refusals open the breaker, so one bad moment took out the
      // rest of it. The film is still saved; it is the availability that is
      // unknown, so it is returned as saved and flagged, and each view decides.
      result.push({
        id: row.item_id,
        tmdbId,
        mediaType,
        addedAt: row.added_at || null,
        title: row.title || 'Unknown',
        overview: null,
        releaseDate: null,
        year: null,
        posterUrl: row.poster_url || null,
        backdropPath: null,
        tmdbRating: null,
        tmdbVoteCount: null,
        popularity: null,
        originalLanguage: null,
        genres: [],
        imdbId: null,
        _imdbIdForRatings: null,
        availableOn: [],
        availableOnKeys: [],
        purchaseOn: [],
        availabilityUnknown: true,
      });
      continue;
    }

    // Trimmed to the services picked now. The row was looked up against the
    // selection of its day, and a service since removed must not linger — on
    // the title, in the Streaming Watchlist, or on the Home Screen widget.
    // Removing one therefore needs no new lookup; adding one does, and saving
    // the selection marks the rows for it (see PUT /platforms).
    const { availableOn, availableKeys, purchaseOn } = currentAvailability(cached, platformSet);
    if (streamingOnly && !availableKeys.some((k) => platformSet.has(k))) continue;

    result.push({
      id: row.item_id,
      tmdbId,
      mediaType,
      // Surfaced so the "recently added" sort means something in this view.
      addedAt: row.added_at || null,
      title: cached.title || row.title || 'Unknown',
      overview: cached.overview || null,
      releaseDate: cached.release_date || null,
      year: cached.year ? parseInt(cached.year, 10) : null,
      posterUrl: cached.poster_url || row.poster_url || null,
      backdropPath: null,
      tmdbRating: cached.tmdb_rating || null,
      tmdbVoteCount: cached.tmdb_vote_count || null,
      popularity: cached.popularity || null,
      originalLanguage: cached.original_language || null,
      genres: JSON.parse(cached.genres_json || '[]'),
      runtime: cached.runtime > 0 ? cached.runtime : null,
      imdbId: cached.imdb_id || null,
      _imdbIdForRatings: cached.imdb_id || null,
      availableOn,
      availableOnKeys: availableKeys,
      purchaseOn,
    });
  }

  // Batch-resolve third-party ratings from the shared title_ratings cache.
  const imdbIds = [...new Set(result.map((r) => r._imdbIdForRatings).filter(Boolean))];
  const ratingsMap = new Map();
  if (imdbIds.length > 0) {
    const placeholders = imdbIds.map(() => '?').join(', ');
    const ratingRows = await all(
      db,
      `SELECT imdb_id, rating_imdb, rating_imdb_num, rating_rt, rating_rt_num, rating_meta, rating_meta_num
       FROM title_ratings
       WHERE imdb_id IN (${placeholders})`,
      imdbIds
    );
    for (const rr of ratingRows) {
      ratingsMap.set(rr.imdb_id, rr);
    }
  }

  // A row cached before runtimes were kept: borrow the catalog's, from any
  // scope, since a title runs as long whichever services it is on.
  const missingRuntime = result.filter((r) => !r.runtime && r.tmdbId);
  if (missingRuntime.length > 0) {
    const runtimes = new Map();
    const keys = [...new Set(missingRuntime.map((r) => `${r.mediaType}-${r.tmdbId}`))];
    for (let i = 0; i < keys.length; i += 200) {
      const chunk = keys.slice(i, i + 200);
      const where = chunk.map(() => '(media_type = ? AND tmdb_id = ?)').join(' OR ');
      const params = chunk.flatMap((key) => {
        const [type, id] = key.split('-');
        return [type, parseInt(id, 10)];
      });
      const rows = await all(db,
        `SELECT media_type, tmdb_id, MAX(runtime) AS runtime FROM catalog_cache_entries
         WHERE runtime > 0 AND (${where}) GROUP BY media_type, tmdb_id`,
        params
      );
      for (const r of rows) runtimes.set(`${r.media_type}-${r.tmdb_id}`, r.runtime);
    }
    for (const r of missingRuntime) r.runtime = runtimes.get(`${r.mediaType}-${r.tmdbId}`) || null;
  }

  return result.map(({ _imdbIdForRatings, ...item }) => {
    const tr = _imdbIdForRatings ? ratingsMap.get(_imdbIdForRatings) : null;
    const imdbVal = (tr?.rating_imdb   && tr.rating_imdb   !== '') ? tr.rating_imdb   : null;
    const rtVal   = (tr?.rating_rt     && tr.rating_rt     !== '') ? tr.rating_rt     : null;
    const metaVal = (tr?.rating_meta   && tr.rating_meta   !== '') ? tr.rating_meta   : null;
    return {
      ...item,
      ratings: {
        tmdb: item.tmdbRating || null,
        imdb: imdbVal,
        rottenTomatoes: rtVal,
        metacritic: metaVal,
      },
      sortableRatings: {
        tmdb: item.tmdbRating || 0,
        imdb: tr?.rating_imdb_num ?? 0,
        rottenTomatoes: tr?.rating_rt_num ?? 0,
        metacritic: tr?.rating_meta_num ?? 0,
      },
    };
  });
}

/** "Streaming watchlist" view — watchlist items available on the user's platforms. */
async function getStreamableWatchlistItems(db, userId, watchlistRows, platforms, region) {
  // Streaming titles only, so a title whose availability is unknown is not one.
  const items = await getWatchlistItemsWithAvailability(db, userId, watchlistRows, platforms, region, {
    streamingOnly: true,
  });
  return items.filter((item) => !item.availabilityUnknown);
}

// ── One person's work, filtered to what the reader can actually watch ────────

/**
 * The crew jobs worth answering for, keyed by the lens the analytics page uses.
 *
 * A person is asked about in a role: the Directors lens means "what has this
 * person directed", not "every film they have ever been near". Answering with
 * their acting cameos would make the Directors lens and the Cast lens give the
 * same list for anyone who does both, which is most working directors.
 */
const PERSON_ROLE_JOBS = {
  director:        ['Director'],
  writer:          ['Writer', 'Screenplay', 'Story'],
  cinematographer: ['Director of Photography'],
  composer:        ['Original Music Composer', 'Music'],
};

/** How many credits are worth pricing up against TMDB when the cache misses. */
const PERSON_LIVE_LOOKUP_BUDGET = 30;
/** How many credits are considered at all. A long career is mostly bit parts. */
const PERSON_CREDIT_DEPTH = 120;

/**
 * Resolve a person reference to a TMDB id.
 *
 * The analytics page identifies people by `p:<tmdb id>` where it knows one and
 * `n:<name>` where it does not — an import resolved before crew ids were kept
 * leaves the second kind behind. A name has to go back through search, which is
 * ambiguous by nature, so it is the fallback rather than the path.
 */
async function resolvePersonId(reference) {
  const raw = String(reference || '').trim();
  if (!raw) return { id: null, name: null };

  const keyed = raw.match(/^([pn]):(.*)$/);
  const value = keyed ? keyed[2] : raw;
  const isKeyedName = keyed && keyed[1] === 'n';

  if (!isKeyedName && /^\d+$/.test(value)) return { id: Number(value), name: null };
  if (!value) return { id: null, name: null };

  const data = await fetchTmdb('/search/person', { query: value, language: 'en-US' });
  const results = Array.isArray(data.results) ? data.results : [];
  // Most known-for first: two people share a name far more often than the
  // better-known one is the wrong answer.
  const best = results.slice().sort((a, b) => (b.popularity || 0) - (a.popularity || 0))[0];
  return { id: best?.id || null, name: best?.name || value };
}

/**
 * Every credit for a person, in one role or in all of them.
 *
 * Both halves of `combined_credits` are read. Reading only `cast` — which is
 * what this did — meant a director's films were invisible, because directing is
 * a crew credit: the Directors lens could only ever have answered with the
 * cameos they happened to appear in.
 */
function collectPersonCredits(personData, role) {
  const today = new Date().toISOString().slice(0, 10);
  const jobs = PERSON_ROLE_JOBS[role] || null;
  const actingOnly = role === 'actor' || role === 'cast';
  // No role, or one we do not recognise, means "everything they worked on".
  const everything = !jobs && !actingOnly;
  const wantsActing = everything || actingOnly;
  const wantsCrew = everything || Boolean(jobs);

  const usable = (credit) => {
    if (credit.media_type !== 'movie' && credit.media_type !== 'tv') return false;
    if (!credit.poster_path) return false;
    const released = credit.release_date || credit.first_air_date || '';
    // Unreleased work is not something anyone can go and watch tonight.
    return released.length >= 10 && released.slice(0, 10) <= today;
  };

  const byKey = new Map();
  const add = (credit, roleLabel) => {
    if (!usable(credit)) return;
    const key = `${credit.media_type}-${credit.id}`;
    const existing = byKey.get(key);
    if (existing) {
      // Directed and wrote the same film: one row, both credits.
      if (roleLabel && !existing.roles.includes(roleLabel)) existing.roles.push(roleLabel);
      return;
    }
    byKey.set(key, { credit, roles: roleLabel ? [roleLabel] : [] });
  };

  if (wantsActing) {
    for (const credit of personData.cast || []) {
      add(credit, credit.character || 'Actor');
    }
  }
  if (wantsCrew) {
    for (const credit of personData.crew || []) {
      // `jobs` null here means no role was asked for, so every crew credit
      // counts. With a role it is the whitelist, and anything else is somebody
      // else's job on somebody else's film.
      if (jobs && !jobs.includes(credit.job)) continue;
      add(credit, credit.job || credit.department || null);
    }
  }

  return [...byKey.values()]
    .sort((a, b) => (b.credit.popularity || 0) - (a.credit.popularity || 0))
    .slice(0, PERSON_CREDIT_DEPTH);
}

/**
 * What of one person's work the reader can watch on the services they pay for.
 *
 * Answered from the reader's own catalog scope first, which already holds
 * resolved availability for every title in it and costs no request at all. Only
 * the credits that scope has never heard of — the long tail below the snapshot
 * — are priced up against TMDB, and only the most popular few of those, because
 * a prolific career is hundreds of credits and each one is a request.
 *
 * Titles the reader cannot watch are left out rather than listed greyed: the
 * question this answers is "what of theirs is on my services", and a list that
 * answers it with things that are not is not answering it.
 */
async function getPersonTitlesOnPlatforms(
  db,
  { person, role = null, platforms = [], languages = [], region = DEFAULT_REGION }
) {
  if (!platforms.length) return { items: [], personId: null, personName: null };

  const { id: personId, name: personName } = await resolvePersonId(person);
  if (!personId) return { items: [], personId: null, personName };

  const [personData, profile] = await Promise.all([
    fetchTmdb(`/person/${personId}/combined_credits`, { language: 'en-US' }),
    // A credit does not carry the name of the person who earned it, so an id
    // arriving without one would leave the page untitled. One cached request.
    personName
      ? Promise.resolve(null)
      : fetchTmdb(`/person/${personId}`, { language: 'en-US' }).catch(() => null),
  ]);
  const resolvedName = personName || profile?.name || null;

  const credits = collectPersonCredits(personData, role);
  if (!credits.length) return { items: [], personId, personName: resolvedName };

  const providerMap = buildProviderLookupMap(platforms);
  const scopeKey = buildScopeKey(platforms, region, languages);
  const rolesByKey = new Map(
    credits.map(({ credit, roles }) => [`${credit.media_type}-${credit.id}`, roles])
  );

  // 1. Whatever the reader's own catalog already knows, for free.
  const cached = new Map();
  const ids = credits.map(({ credit }) => credit.id);
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const rows = await all(
      db,
      `SELECT media_type, tmdb_id, title, year, poster_url, popularity, tmdb_rating,
              available_on_json, available_on_keys_json, purchase_on_json
         FROM catalog_cache_entries
        WHERE scope_key = ? AND tmdb_id IN (${chunk.map(() => '?').join(',')})`,
      [scopeKey, ...chunk]
    );
    for (const row of rows) cached.set(`${row.media_type}-${row.tmdb_id}`, row);
  }

  const items = [];
  const parse = (json, fallback) => { try { return JSON.parse(json || ''); } catch { return fallback; } };

  for (const [key, row] of cached) {
    const availableOn = parse(row.available_on_json, []);
    const purchaseOn = parse(row.purchase_on_json, []);
    if (!availableOn.length && !purchaseOn.length) continue;
    items.push({
      id: key,
      mediaType: row.media_type,
      tmdbId: row.tmdb_id,
      title: row.title,
      year: row.year,
      posterUrl: row.poster_url,
      popularity: row.popularity,
      tmdbRating: row.tmdb_rating,
      availableOn,
      availableOnKeys: parse(row.available_on_keys_json, []),
      purchaseOn,
      roles: rolesByKey.get(key) || [],
    });
  }

  // 2. The tail the snapshot never carried, bounded — most popular first, since
  //    that is the order anyone scans a filmography in anyway.
  const unknown = credits
    .filter(({ credit }) => !cached.has(`${credit.media_type}-${credit.id}`))
    .slice(0, PERSON_LIVE_LOOKUP_BUDGET);

  const fetched = await mapWithConcurrency(unknown, 5, async ({ credit, roles }) => {
    try {
      const details = await fetchTitleDetails(credit.media_type, credit.id, {
        includeExternalIds: false,
      });
      const { names, keys, purchaseOffers } = extractAvailability(
        details['watch/providers'], providerMap, region
      );
      if (!names.length && !purchaseOffers.length) return null;
      return {
        id: `${credit.media_type}-${credit.id}`,
        mediaType: credit.media_type,
        tmdbId: credit.id,
        title: credit.title || credit.name || '',
        year: Number((credit.release_date || credit.first_air_date || '').slice(0, 4)) || null,
        posterUrl: credit.poster_path ? `${TMDB_IMAGE_BASE_URL}${credit.poster_path}` : null,
        popularity: credit.popularity || null,
        tmdbRating: credit.vote_average || null,
        availableOn: names,
        availableOnKeys: keys,
        purchaseOn: purchaseOffers,
        roles,
      };
    } catch {
      // One title TMDB will not answer for is one title missing, not a failed
      // page — the same rule the catalog sweep follows.
      return null;
    }
  });

  items.push(...fetched.filter(Boolean));
  items.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));

  return {
    items,
    personId,
    personName: resolvedName,
    consideredCredits: credits.length,
  };
}

module.exports = {
  normalizeRatingFilter,
  meetsRatingFilter,
  RATING_FILTER_SOURCES,
  AUTO_SYNC_MS,
  ensureCatalogTables,
  // Exported for unit testing
  extractAvailability,
  buildProviderLookupMap,
  ensureScopeSynced,
  getPersonTitlesOnPlatforms,
  resolvePersonId,
  collectPersonCredits,
  resetSyncFailures: () => syncFailures.clear(),
  readCachedCatalog,
  buildSortExpression,
  getWatchlistItemsWithAvailability,
  getStreamableWatchlistItems,
  invalidateWatchlistAvailability,
  syncScope,
  withTransaction,
  // Exported for unit testing
  buildScopeKey,
  mapWithConcurrency,
  isRateLimitError,
  isAvailabilityFresh,
  hydrateScopeRatings,
  hydrateSavedTitleRatings,
  backfillScopeIdentifiers,
  NO_IMDB_ID,
};
