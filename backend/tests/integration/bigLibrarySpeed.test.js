'use strict';

/**
 * Explore stays quick with a real-sized library.
 *
 * ./db runs each statement to completion before anything else can happen, so
 * one slow query stalls every request the server has, and the app gives up
 * after 30 seconds. The other suites use a handful of rows, where a full scan
 * per saved title costs nothing and looks fine. This one uses enough rows for
 * a missing index to take many seconds, against a budget a healthy server
 * stays far inside, so it fails on the shape of a query and not on a slow day.
 */

jest.mock('../../movieService', () => ({
  ...jest.requireActual('../../movieService'),
  fetchTitleDetails: jest.fn().mockResolvedValue(null),
  fetchOmdbRatings: jest.fn().mockResolvedValue(null),
  isOmdbRateLimited: jest.fn().mockReturnValue(false),
}));

const request = require('supertest');
const { createTestDb, closeDb } = require('../testHelpers');
const { createApp } = require('../../app');
const { buildScopeKey } = require('../../catalogCache');

const TITLES = 12000;
const WATCHED = 1500;
const SAVED = 300;
const STATEMENT_BUDGET_MS = 500;

describe('with a real-sized library', () => {
  let db, app, auth, slowest;

  beforeAll(async () => {
    db = await createTestDb();
    app = createApp(db, { disableRateLimit: true });
    const reg = await request(app).post('/register').send({ username: 'bigone', password: 'secret1' });
    auth = { Authorization: `Bearer ${reg.body.token}` };
    await request(app).put('/platforms').set(auth).send({ platforms: ['netflix'], languages: [] });

    const sql = db.sqlite;
    const now = new Date().toISOString();
    sql.exec('BEGIN');
    const title = sql.prepare(
      `INSERT INTO catalog_cache_entries
         (scope_key, media_type, tmdb_id, title, year, popularity, genres_json, available_on_json,
          available_on_keys_json, imdb_id, runtime, updated_at)
       VALUES (?, ?, ?, ?, 2020, ?, '[]', '["Netflix"]', '["netflix"]', ?, 100, ?)`
    );
    // The reader's own catalog, and one left from a different set of services.
    for (const scope of [buildScopeKey(['netflix'], 'US', []), 'another-scope']) {
      for (let i = 1; i <= TITLES; i++) title.run(scope, 'movie', i, `Film ${i}`, i, `tt${i}`, now);
      sql.prepare(
        `INSERT INTO catalog_cache_state (scope_key, platforms_json, languages_json, region, last_synced_at, item_count)
         VALUES (?, '["netflix"]', '[]', 'US', ?, ?)`
      ).run(scope, now, TITLES);
    }
    // Half of what people save is not in the catalog, which is the slow half:
    // a scan looking for it never gets to stop early.
    const at = (i) => `movie-${i % 2 ? i * 3 : 900000 + i}`;
    const watched = sql.prepare(`INSERT INTO watched_items (user_id, item_id, media_type, title) VALUES (1, ?, 'movie', ?)`);
    for (let i = 1; i <= WATCHED; i++) watched.run(at(i), `Film ${i}`);
    const saved = sql.prepare(`INSERT INTO watchlist_items (user_id, item_id, media_type, title) VALUES (1, ?, 'movie', ?)`);
    const looked = sql.prepare(
      `INSERT INTO watchlist_streaming_cache (user_id, item_id, available_on_json, available_on_keys_json, checked_at)
       VALUES ('1', ?, '["Netflix"]', '["netflix"]', ?)`
    );
    for (let i = WATCHED + 1; i <= WATCHED + SAVED; i++) { saved.run(at(i), `Film ${i}`); looked.run(at(i), now); }
    sql.exec('COMMIT');

    // Time the statements themselves: that is how long everyone else waits.
    for (const method of ['run', 'get', 'all']) {
      const original = db[method].bind(db);
      db[method] = (text, ...rest) => {
        const start = performance.now();
        const result = original(text, ...rest);
        const ms = performance.now() - start;
        if (ms > slowest.ms) slowest = { ms, sql: String(text).replace(/\s+/g, ' ').slice(0, 160) };
        return result;
      };
    }
  }, 60000);

  beforeEach(() => { slowest = { ms: 0, sql: '' }; });
  afterAll(() => closeDb(db));

  const settle = () => new Promise((resolve) => { setTimeout(resolve, 300); });

  test.each([
    ['Explore', '/movies?page=1&limit=24&mediaType=all&sortBy=popularity&hideWatched=true'],
    ['the Streaming Watchlist, which the widgets read', '/movies?watchlistOnly=true&streamingOnly=true&hideWatched=true&sortBy=recently_added&limit=100'],
  ])('%s never holds the server up', async (_name, url) => {
    const res = await request(app).get(url).set(auth);
    expect(res.status).toBe(200);
    expect((res.body.items || res.body.catalog).length).toBeGreaterThan(0);
    // The jobs a request sets off count too: they run on the same thread.
    await settle();
    if (slowest.ms > STATEMENT_BUDGET_MS) {
      throw new Error(`One statement held the server for ${Math.round(slowest.ms)} ms: ${slowest.sql}`);
    }
  }, 120000);
});
