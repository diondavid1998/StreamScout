'use strict';

/**
 * Streaming data more than a day old refreshes when someone opens the app,
 * behind the answer rather than in front of it.
 */

process.env.TMDB_API_KEY = process.env.TMDB_API_KEY || 'test-key';
process.env.CATALOG_SYNC_HOURS = ''; // the default, which tests/setup.js turns off

jest.mock('../../movieService', () => ({
  ...jest.requireActual('../../movieService'),
  fetchCatalogByPlatforms: jest.fn(),
  fetchTitleDetails: jest.fn(),
}));

const { createTestDb, closeDb } = require('../testHelpers');
const { fetchCatalogByPlatforms, fetchTitleDetails } = require('../../movieService');
const {
  AUTO_SYNC_MS, buildScopeKey, ensureScopeSynced, getWatchlistItemsWithAvailability, resetSyncFailures,
} = require('../../catalogCache');

const HOUR = 60 * 60 * 1000;
const hoursAgo = (n) => new Date(Date.now() - n * HOUR).toISOString();
const soon = () => new Promise((resolve) => { setTimeout(resolve, 60); });

describe('daily refresh', () => {
  let db;
  const run = (sql, params) => new Promise((resolve, reject) =>
    db.run(sql, params, (err) => (err ? reject(err) : resolve())));

  beforeEach(async () => {
    db = await createTestDb();
    resetSyncFailures();
    fetchCatalogByPlatforms.mockReset().mockResolvedValue({ items: [], meta: {} });
    fetchTitleDetails.mockReset();
  });
  afterEach(async () => { await soon(); await closeDb(db); });

  test('is on by default, at a day', () => {
    expect(AUTO_SYNC_MS).toBe(24 * HOUR);
  });

  test.each([[2, 0], [25, 1]])('a catalog synced %i hours ago is swept %i times', async (age, sweeps) => {
    const scope = buildScopeKey(['netflix'], 'US', []);
    await run('INSERT INTO catalog_cache_state (scope_key, platforms_json, languages_json, region, last_synced_at, item_count) VALUES (?, ?, ?, ?, ?, 1)', [scope, '["netflix"]', '[]', 'US', hoursAgo(age)]);
    await ensureScopeSynced(db, { platforms: ['netflix'], languages: [], region: 'US' });
    await soon();
    expect(fetchCatalogByPlatforms).toHaveBeenCalledTimes(sweeps);
  });

  test('an old watchlist row is answered at once and refreshed behind it', async () => {
    await run(
      `INSERT INTO watchlist_streaming_cache (user_id, item_id, title, available_on_json, available_on_keys_json, checked_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['1', 'movie-42', 'A Film', '["Netflix"]', '["netflix"]', hoursAgo(30)]
    );
    let answer;
    fetchTitleDetails.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const read = () => getWatchlistItemsWithAvailability(
      db, 1, [{ item_id: 'movie-42', title: 'A Film' }], ['netflix'], 'US', { streamingOnly: false }
    );

    // TMDB has not answered, and the reader has their list all the same.
    expect((await read())[0].availableOn).toEqual(['Netflix']);
    await read();
    expect(fetchTitleDetails).toHaveBeenCalledTimes(1);

    // It has since left Netflix.
    answer({ id: 42, title: 'A Film', genres: [], 'watch/providers': { results: { US: {} } } });
    await soon();
    expect((await read())[0].availableOn).toEqual([]);
    expect(fetchTitleDetails).toHaveBeenCalledTimes(1);
  });
});
