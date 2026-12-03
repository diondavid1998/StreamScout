'use strict';

/**
 * Regression tests for backfillScopeIdentifiers.
 *
 * The bug these guard: writing NULL back for a title TMDB has no IMDb ID for
 * left the row matching the loop's own `WHERE imdb_id IS NULL` predicate, so
 * the same batch was re-selected forever — roughly 1,000 TMDB calls a second
 * from a single unresolvable title.
 */

jest.mock('../../movieService', () => {
  const actual = jest.requireActual('../../movieService');
  return {
    ...actual,
    fetchTitleDetails: jest.fn(),
    fetchOmdbRatings: jest.fn().mockResolvedValue(null),
    isOmdbRateLimited: jest.fn().mockReturnValue(true),
  };
});

const { createTestDb, closeDb } = require('../testHelpers');
const {
  backfillScopeIdentifiers,
  readCachedCatalog,
  NO_IMDB_ID,
} = require('../../catalogCache');
const { fetchTitleDetails } = require('../../movieService');

const SCOPE = 'region:US|platforms:netflix|languages:';

function run(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(err) {
      if (err) reject(err);
      else resolve(this);
    });
  });
}

function all(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });
}

async function insertEntry(db, { mediaType = 'tv', tmdbId, imdbId = null, runtime = null }) {
  await run(
    db,
    `INSERT INTO catalog_cache_entries (scope_key, media_type, tmdb_id, title, imdb_id, runtime, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [SCOPE, mediaType, tmdbId, `Title ${tmdbId}`, imdbId, runtime, new Date().toISOString()]
  );
}

describe('backfillScopeIdentifiers', () => {
  let db;

  beforeEach(async () => {
    db = await createTestDb();
    jest.clearAllMocks();
  });

  afterEach(async () => {
    await closeDb(db);
  });

  it('asks TMDB once for a title that has no IMDb ID, then stops', async () => {
    await insertEntry(db, { tmdbId: 999 });
    fetchTitleDetails.mockResolvedValue({ external_ids: { imdb_id: null } });

    await backfillScopeIdentifiers(db, SCOPE);

    expect(fetchTitleDetails).toHaveBeenCalledTimes(1);
  });

  it('records NO_IMDB_ID so the row is never re-queued', async () => {
    await insertEntry(db, { tmdbId: 999 });
    fetchTitleDetails.mockResolvedValue({ external_ids: { imdb_id: null } });

    await backfillScopeIdentifiers(db, SCOPE);

    const rows = await all(db, 'SELECT imdb_id FROM catalog_cache_entries WHERE tmdb_id = 999');
    expect(rows[0].imdb_id).toBe(NO_IMDB_ID);

    // A second pass must not call TMDB again.
    await backfillScopeIdentifiers(db, SCOPE);
    expect(fetchTitleDetails).toHaveBeenCalledTimes(1);
  });

  it('copies ratings the shared cache already holds, without asking OMDB', async () => {
    // The catalog sweep no longer fetches IMDb ids, so they arrive here, and
    // ratings can only follow an id. The sweep used to copy shared ratings the
    // moment it wrote a row; skipping that step now would send every title in
    // a deep catalog to OMDB — about a thousand a day on the free tier — for
    // ratings another scope already paid for.
    await insertEntry(db, { mediaType: 'movie', tmdbId: 550 });
    await run(db, `INSERT INTO title_ratings (imdb_id, rating_imdb, rating_imdb_num, rating_rt, rating_rt_num,
                     rating_meta, rating_meta_num, fetched_at)
                   VALUES ('tt0137523', '8.8/10', 8.8, '79%', 79, '66/100', 66, ?)`, [new Date().toISOString()]);
    fetchTitleDetails.mockResolvedValue({ external_ids: { imdb_id: 'tt0137523' } });
    const { fetchOmdbRatings } = require('../../movieService');

    await backfillScopeIdentifiers(db, SCOPE);

    const [row] = await all(db, 'SELECT rating_imdb, rating_rt, rating_meta FROM catalog_cache_entries WHERE tmdb_id = 550');
    expect(row).toEqual({ rating_imdb: '8.8/10', rating_rt: '79%', rating_meta: '66/100' });
    expect(fetchOmdbRatings).not.toHaveBeenCalled();
  });

  it('still stores a real IMDb ID when TMDB has one', async () => {
    await insertEntry(db, { tmdbId: 111 });
    fetchTitleDetails.mockResolvedValue({ external_ids: { imdb_id: 'tt0000111' } });

    await backfillScopeIdentifiers(db, SCOPE);

    const rows = await all(db, 'SELECT imdb_id FROM catalog_cache_entries WHERE tmdb_id = 111');
    expect(rows[0].imdb_id).toBe('tt0000111');
  });

  it('resolves a mixed batch in a single pass', async () => {
    await insertEntry(db, { tmdbId: 1 });
    await insertEntry(db, { tmdbId: 2 });
    await insertEntry(db, { tmdbId: 3 });
    fetchTitleDetails.mockImplementation(async (_mediaType, tmdbId) => ({
      external_ids: { imdb_id: tmdbId === 2 ? null : `tt000000${tmdbId}` },
    }));

    await backfillScopeIdentifiers(db, SCOPE);

    expect(fetchTitleDetails).toHaveBeenCalledTimes(3);
    const rows = await all(
      db,
      'SELECT tmdb_id, imdb_id FROM catalog_cache_entries ORDER BY tmdb_id'
    );
    expect(rows.map((r) => r.imdb_id)).toEqual(['tt0000001', NO_IMDB_ID, 'tt0000003']);
  });
});

describe('readCachedCatalog backfill trigger', () => {
  let db;

  beforeEach(async () => {
    db = await createTestDb();
    jest.clearAllMocks();
  });

  afterEach(async () => {
    await closeDb(db);
  });

  it('does not re-trigger the backfill for entries already resolved to NO_IMDB_ID', async () => {
    // Fully resolved: no IMDb id to find and runtime asked about (0 = none).
    await insertEntry(db, { tmdbId: 555, imdbId: NO_IMDB_ID, runtime: 0 });
    fetchTitleDetails.mockResolvedValue({ external_ids: { imdb_id: null } });

    await readCachedCatalog(db, { scopeKey: SCOPE });
    // The backfill is fired without await, so give the microtask queue a turn.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(fetchTitleDetails).not.toHaveBeenCalled();
  });

  it('triggers the backfill for a row that has its id but no runtime yet', async () => {
    // Every row written before the runtime column has exactly this shape.
    await insertEntry(db, { tmdbId: 557, imdbId: 'tt0000557', runtime: null });
    fetchTitleDetails.mockResolvedValue({ id: 557, external_ids: { imdb_id: 'tt0000557' }, episode_run_time: [30] });

    await readCachedCatalog(db, { scopeKey: SCOPE });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(fetchTitleDetails).toHaveBeenCalledTimes(1);
  });

  it('does trigger the backfill for entries never asked about', async () => {
    await insertEntry(db, { tmdbId: 556, imdbId: null });
    fetchTitleDetails.mockResolvedValue({ external_ids: { imdb_id: 'tt0000556' } });

    await readCachedCatalog(db, { scopeKey: SCOPE });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(fetchTitleDetails).toHaveBeenCalledTimes(1);
  });
});

describe('backfill enrichment (Phase 0)', () => {
  let db;

  beforeEach(async () => {
    db = await createTestDb();
    jest.clearAllMocks();
  });

  afterEach(async () => {
    await closeDb(db);
  });

  const FULL_MOVIE = {
    id: 603,
    title: 'The Matrix',
    runtime: 136,
    vote_average: 8.2,
    vote_count: 25000,
    external_ids: { imdb_id: 'tt0133093' },
    credits: {
      cast: [{ id: 6384, name: 'Keanu Reeves', character: 'Neo' }],
      crew: [{ id: 9339, name: 'Lana Wachowski', job: 'Director' }],
    },
    keywords: { keywords: [{ id: 1, name: 'simulated reality' }] },
    release_dates: { results: [] },
  };

  it('asks for credits on the same single request', async () => {
    await insertEntry(db, { mediaType: 'movie', tmdbId: 603 });
    fetchTitleDetails.mockResolvedValue(FULL_MOVIE);

    await backfillScopeIdentifiers(db, SCOPE);

    expect(fetchTitleDetails).toHaveBeenCalledTimes(1);
    expect(fetchTitleDetails.mock.calls[0][2]).toEqual(
      expect.objectContaining({ includeCredits: true })
    );
  });

  it('stores the runtime on the catalog row and returns it to readers', async () => {
    await insertEntry(db, { mediaType: 'movie', tmdbId: 603 });
    fetchTitleDetails.mockResolvedValue(FULL_MOVIE);

    await backfillScopeIdentifiers(db, SCOPE);

    const [row] = await all(db, 'SELECT runtime FROM catalog_cache_entries WHERE tmdb_id = 603');
    expect(row.runtime).toBe(136);
    const catalog = await readCachedCatalog(db, { scopeKey: SCOPE });
    expect(catalog.items[0].runtime).toBe(136);
  });

  it('reads a series runtime from its episodes, falling back to the last aired one', async () => {
    await insertEntry(db, { mediaType: 'tv', tmdbId: 1 });
    await insertEntry(db, { mediaType: 'tv', tmdbId: 2 });
    fetchTitleDetails.mockImplementation(async (_type, id) => (id === 1
      ? { id, external_ids: {}, episode_run_time: [42] }
      : { id, external_ids: {}, episode_run_time: [], last_episode_to_air: { runtime: 58 } }));

    await backfillScopeIdentifiers(db, SCOPE);

    const rows = await all(db, 'SELECT tmdb_id, runtime FROM catalog_cache_entries ORDER BY tmdb_id');
    expect(rows.map((r) => r.runtime)).toEqual([42, 58]);
  });

  it('records 0 for a title with no runtime so it is not re-queued', async () => {
    await insertEntry(db, { tmdbId: 7 });
    fetchTitleDetails.mockResolvedValue({ id: 7, external_ids: { imdb_id: 'tt7' } });

    await backfillScopeIdentifiers(db, SCOPE);
    await backfillScopeIdentifiers(db, SCOPE);

    expect(fetchTitleDetails).toHaveBeenCalledTimes(1);
    const [row] = await all(db, 'SELECT runtime FROM catalog_cache_entries WHERE tmdb_id = 7');
    expect(row.runtime).toBe(0);
    const catalog = await readCachedCatalog(db, { scopeKey: SCOPE });
    expect(catalog.items[0].runtime).toBeNull();
  });

  it('re-queues a row that has an IMDb id but no runtime, and keeps the id', async () => {
    await insertEntry(db, { mediaType: 'movie', tmdbId: 603, imdbId: 'tt0133093' });
    // A response that lacks the id must not wipe the one already stored.
    fetchTitleDetails.mockResolvedValue({ ...FULL_MOVIE, external_ids: {} });

    await backfillScopeIdentifiers(db, SCOPE);

    const [row] = await all(db, 'SELECT imdb_id, runtime FROM catalog_cache_entries WHERE tmdb_id = 603');
    expect(row).toEqual({ imdb_id: 'tt0133093', runtime: 136 });
  });

  it('keeps the detail response in the per-title cache, so opening the title costs nothing', async () => {
    await insertEntry(db, { mediaType: 'movie', tmdbId: 603 });
    fetchTitleDetails.mockResolvedValue(FULL_MOVIE);

    await backfillScopeIdentifiers(db, SCOPE);

    const { readCachedDetails } = require('../../titleCache');
    const cached = await readCachedDetails(db, 'movie', 603);
    expect(cached.payload.cast.map((p) => p.name)).toEqual(['Keanu Reeves']);
    expect(cached.payload.directors.map((p) => p.name)).toEqual(['Lana Wachowski']);
    expect(cached.payload.runtime).toBe(136);
  });

  it('does not cache a response without credits (it would hide the cast for good)', async () => {
    await insertEntry(db, { mediaType: 'movie', tmdbId: 604 });
    fetchTitleDetails.mockResolvedValue({ id: 604, runtime: 90, external_ids: { imdb_id: 'tt604' } });

    await backfillScopeIdentifiers(db, SCOPE);

    const rows = await all(db, 'SELECT 1 FROM title_details_cache WHERE tmdb_id = 604');
    expect(rows).toHaveLength(0);
  });

  it('leaves an already-current detail row alone', async () => {
    const { storeDetails } = require('../../titleCache');
    await storeDetails(db, 'movie', 603, { ...FULL_MOVIE, tagline: 'Refreshed by the reader' });
    await insertEntry(db, { mediaType: 'movie', tmdbId: 603 });
    fetchTitleDetails.mockResolvedValue({ ...FULL_MOVIE, tagline: 'From the backfill' });

    await backfillScopeIdentifiers(db, SCOPE);

    const { readCachedDetails } = require('../../titleCache');
    const cached = await readCachedDetails(db, 'movie', 603);
    expect(cached.payload.tagline).toBe('Refreshed by the reader');
  });
});

describe('runtime filters', () => {
  let db;

  beforeEach(async () => {
    db = await createTestDb();
    jest.clearAllMocks();
    fetchTitleDetails.mockResolvedValue({ external_ids: {} });
  });

  afterEach(async () => {
    await closeDb(db);
  });

  async function seed() {
    await insertEntry(db, { mediaType: 'movie', tmdbId: 1, imdbId: 'tt1', runtime: 85 });
    await insertEntry(db, { mediaType: 'movie', tmdbId: 2, imdbId: 'tt2', runtime: 120 });
    await insertEntry(db, { mediaType: 'movie', tmdbId: 3, imdbId: 'tt3', runtime: 170 });
    await insertEntry(db, { mediaType: 'movie', tmdbId: 4, imdbId: 'tt4', runtime: 0 });
    await insertEntry(db, { mediaType: 'movie', tmdbId: 5, imdbId: 'tt5', runtime: null });
  }

  const ids = (catalog) => catalog.items.map((i) => i.tmdbId).sort((a, b) => a - b);

  it('keeps only titles under the maximum, leaving out unknown runtimes', async () => {
    await seed();
    const catalog = await readCachedCatalog(db, { scopeKey: SCOPE, runtimeMax: 90 });
    expect(ids(catalog)).toEqual([1]);
  });

  it('keeps only titles over the minimum', async () => {
    await seed();
    const catalog = await readCachedCatalog(db, { scopeKey: SCOPE, runtimeMin: 150 });
    expect(ids(catalog)).toEqual([3]);
  });

  it('combines both bounds inclusively', async () => {
    await seed();
    const catalog = await readCachedCatalog(db, { scopeKey: SCOPE, runtimeMin: 85, runtimeMax: 120 });
    expect(ids(catalog)).toEqual([1, 2]);
  });

  it('applies no runtime filter when neither bound is given', async () => {
    await seed();
    const catalog = await readCachedCatalog(db, { scopeKey: SCOPE });
    expect(ids(catalog)).toEqual([1, 2, 3, 4, 5]);
  });
});
