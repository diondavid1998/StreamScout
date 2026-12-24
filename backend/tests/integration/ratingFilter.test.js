'use strict';

/**
 * Minimum rating: one source, one threshold, on Explore (catalog and
 * watchlist views) and on Tonight. A title that source has not scored is left
 * out rather than let in.
 */

process.env.JWT_SECRET = 'rating-filter-secret';
process.env.NODE_ENV = 'test';
process.env.TMDB_API_KEY = process.env.TMDB_API_KEY || 'test-key';

jest.mock('../../movieService', () => {
  const actual = jest.requireActual('../../movieService');
  return { ...actual, fetchTitleDetails: jest.fn().mockResolvedValue({ external_ids: {} }) };
});

const request = require('supertest');
const { createApp } = require('../../app');
const { createTestDb, closeDb } = require('../testHelpers');
const { buildScopeKey, normalizeRatingFilter, meetsRatingFilter } = require('../../catalogCache');

const SCOPE = buildScopeKey(['netflix'], 'US', []);
const run = (db, sql, p = []) => new Promise((r, j) => db.run(sql, p, (e) => (e ? j(e) : r())));

// [id, title, imdb, rt, meta, tmdb]
const TITLES = [
  [1, 'Great', 8.4, 95, 88, 8.1],
  [2, 'Good', 7.2, 78, 70, 7.0],
  [3, 'Meh', 6.1, 40, 52, 6.0],
  [4, 'Unrated', null, null, null, null],
];

describe('minimum rating', () => {
  let db, app, auth, userId;

  beforeEach(async () => {
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, text: async () => '{"results":[]}' }));
    db = await createTestDb();
    app = createApp(db, { disableRateLimit: true });
    const { body } = await request(app).post('/register').send({ username: 'ratingfan', password: 'password123' });
    auth = { Authorization: `Bearer ${body.token}` };
    await request(app).put('/platforms').set(auth).send({ platforms: ['netflix'], languages: [] });
    userId = await new Promise((r) => db.get("SELECT id FROM users WHERE username = 'ratingfan'", (e, row) => r(row.id)));
    await run(db, `INSERT INTO catalog_cache_state (scope_key, platforms_json, languages_json, region, last_synced_at, item_count)
                   VALUES (?, '["netflix"]', '[]', 'US', ?, ?)`, [SCOPE, new Date().toISOString(), TITLES.length]);
    for (const [id, title, imdb, rt, meta, tmdb] of TITLES) {
      await run(db, `INSERT INTO catalog_cache_entries (scope_key, media_type, tmdb_id, title, year, popularity,
                       genres_json, runtime, imdb_id, tmdb_rating, rating_imdb, rating_imdb_num, rating_rt, rating_rt_num,
                       rating_meta, rating_meta_num, available_on_json, available_on_keys_json, purchase_on_json, updated_at)
                     VALUES (?, 'movie', ?, ?, 2020, ?, '["Drama"]', 100, ?, ?, ?, ?, ?, ?, ?, ?, '["Netflix"]', '["netflix"]', '[]', ?)`,
        [SCOPE, id, title, 100 - id, imdb ? `tt${id}` : 'NO_IMDB', tmdb,
          imdb ? `${imdb}/10` : null, imdb, rt ? `${rt}%` : null, rt, meta ? `${meta}/100` : null, meta,
          new Date().toISOString()]);
    }
  });
  afterEach(async () => { delete global.fetch; await closeDb(db); });

  const explore = (query) => request(app).get('/movies').query({ limit: 50, ...query }).set(auth)
    .then((res) => res.body.items.map((i) => i.title).sort());

  test('no filter shows everything', async () => {
    expect(await explore({})).toEqual(['Good', 'Great', 'Meh', 'Unrated']);
  });

  test('IMDb 7 and up', async () => {
    expect(await explore({ minRatingSource: 'imdb', minRating: 7 })).toEqual(['Good', 'Great']);
  });

  test('Rotten Tomatoes 90% and up, on its own 100-point scale', async () => {
    expect(await explore({ minRatingSource: 'rt', minRating: 90 })).toEqual(['Great']);
  });

  test('Metacritic 70 and up', async () => {
    expect(await explore({ minRatingSource: 'metacritic', minRating: 70 })).toEqual(['Good', 'Great']);
  });

  test('TMDb 8 and up', async () => {
    expect(await explore({ minRatingSource: 'tmdb', minRating: 8 })).toEqual(['Great']);
  });

  test('a title that source has not scored is left out, even at a low bar', async () => {
    expect(await explore({ minRatingSource: 'imdb', minRating: 0.5 })).not.toContain('Unrated');
  });

  test('an unknown source or an out-of-range value is no filter, not an error', async () => {
    expect(await explore({ minRatingSource: 'letterboxd', minRating: 4 })).toHaveLength(4);
    expect(await explore({ minRatingSource: 'imdb', minRating: 11 })).toHaveLength(4);
    expect(await explore({ minRatingSource: 'imdb', minRating: 'abc' })).toHaveLength(4);
  });

  test('the watchlist view honours it too', async () => {
    const { fetchTitleDetails } = require('../../movieService');
    fetchTitleDetails.mockImplementation(async (_type, id) => ({
      id, title: TITLES[id - 1][1], external_ids: { imdb_id: `tt${id}` }, 'watch/providers': { results: {} },
    }));
    for (const id of [1, 3]) {
      await run(db, 'INSERT INTO watchlist_items (user_id, item_id, media_type, title) VALUES (?, ?, ?, ?)',
        [userId, `movie-${id}`, 'movie', TITLES[id - 1][1]]);
    }
    // The watchlist view reads scores from the shared ratings table, which is
    // where hydration keeps them.
    for (const [id, , imdb, rt, meta] of TITLES.filter((t) => t[2] !== null)) {
      await run(db, `INSERT OR REPLACE INTO title_ratings (imdb_id, rating_imdb, rating_imdb_num, rating_rt, rating_rt_num,
                       rating_meta, rating_meta_num, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [`tt${id}`, `${imdb}/10`, imdb, `${rt}%`, rt, `${meta}/100`, meta, new Date().toISOString()]);
    }
    const all = await explore({ watchlistOnly: 'true' });
    const filtered = await explore({ watchlistOnly: 'true', minRatingSource: 'imdb', minRating: 7 });
    expect(all).toEqual(['Great', 'Meh']);
    expect(filtered).toEqual(['Great']);
  });

  test('Tonight takes it as part of the slate', async () => {
    const res = await request(app).post('/tonight').set(auth)
      .send({ slate: { minRating: { source: 'rt', value: 75 } } });
    expect(res.status).toBe(200);
    expect(res.body.slate.minRating).toEqual({ source: 'rt', value: 75 });
    expect(res.body.picks.map((p) => p.title).sort()).toEqual(['Good', 'Great']);
  });

  test('the helpers agree on edge cases', () => {
    expect(normalizeRatingFilter({ source: 'imdb', value: '7.5' })).toEqual({ source: 'imdb', value: 7.5 });
    expect(normalizeRatingFilter({ source: 'imdb', value: 0 })).toBeNull();
    expect(normalizeRatingFilter(null)).toBeNull();
    const filter = { source: 'imdb', value: 7 };
    expect(meetsRatingFilter({ sortableRatings: { imdb: 7 } }, filter)).toBe(true);
    expect(meetsRatingFilter({ sortableRatings: { imdb: 6.9 } }, filter)).toBe(false);
    expect(meetsRatingFilter({ sortableRatings: { imdb: 0 } }, filter)).toBe(false);
    expect(meetsRatingFilter({}, null)).toBe(true);
  });
});
