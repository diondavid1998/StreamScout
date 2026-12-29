'use strict';

/**
 * Changing services and the watchlist views (and so the Home Screen widgets,
 * which read the Streaming Watchlist).
 *
 * A saved title's availability is cached against the selection of its day.
 * Removing a service — VOD included — must take effect on the very next read,
 * without asking TMDB about the whole list again: that walk made the read slow
 * enough that the widget gave up and kept the service just removed. Adding one
 * still needs the walk, because the cache knows nothing about it yet.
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

const request = require('supertest');
const { createTestDb, closeDb } = require('../testHelpers');
const { createApp } = require('../../app');
const { fetchTitleDetails } = require('../../movieService');

const run = (db, sql, p = []) => new Promise((r, j) => db.run(sql, p, (e) => (e ? j(e) : r())));

// movie-1 streams on Netflix and Hulu; movie-2 only on Hulu; movie-3 can only be rented.
const PROVIDERS = {
  1: { flatrate: [{ provider_id: 8, provider_name: 'Netflix' }, { provider_id: 15, provider_name: 'Hulu' }] },
  2: { flatrate: [{ provider_id: 15, provider_name: 'Hulu' }] },
  3: { rent: [{ provider_id: 2, provider_name: 'Apple TV' }] },
};

describe('changing services', () => {
  let db, app, auth;

  const streaming = async () => {
    const res = await request(app).get('/movies?watchlistOnly=true&streamingOnly=true&sortBy=title').set(auth);
    expect(res.status).toBe(200);
    return res.body.items;
  };
  const setServices = (platforms) => request(app).put('/platforms').set(auth).send({ platforms, languages: [] });

  beforeEach(async () => {
    db = await createTestDb();
    app = createApp(db, { disableRateLimit: true });
    const reg = await request(app).post('/register').send({ username: 'svcuser', password: 'secret1' });
    auth = { Authorization: `Bearer ${reg.body.token}` };
    for (const id of [1, 2, 3]) {
      await run(db, `INSERT INTO watchlist_items (user_id, item_id, media_type, title) VALUES (1, ?, 'movie', ?)`,
        [`movie-${id}`, `Film ${id}`]);
    }
    fetchTitleDetails.mockReset();
    fetchTitleDetails.mockImplementation(async (_type, id) => ({
      id, title: `Film ${id}`, genres: [], popularity: id,
      'watch/providers': { results: { US: PROVIDERS[id] } },
    }));
    await setServices(['netflix', 'hulu', 'vod']);
  });

  afterEach(() => closeDb(db));

  test('removing VOD drops rent-only titles and stores at once, with no new lookups', async () => {
    const before = await streaming();
    expect(before.map((i) => i.title)).toEqual(['Film 1', 'Film 2', 'Film 3']);
    expect(before[2].purchaseOn).toEqual([{ name: 'Apple TV', tiers: ['rent'] }]);
    const lookups = fetchTitleDetails.mock.calls.length;

    await setServices(['netflix', 'hulu']);
    const after = await streaming();
    expect(after.map((i) => i.title)).toEqual(['Film 1', 'Film 2']);
    expect(after.every((i) => i.purchaseOn.length === 0 && !i.availableOnKeys.includes('vod'))).toBe(true);
    expect(fetchTitleDetails.mock.calls.length).toBe(lookups);
  });

  test('removing a subscription takes it off every title, and off the list where it was the only one', async () => {
    await streaming();
    const lookups = fetchTitleDetails.mock.calls.length;

    await setServices(['netflix', 'vod']);
    const after = await streaming();
    expect(after.map((i) => i.title)).toEqual(['Film 1', 'Film 3']);
    expect(after[0].availableOn).toEqual(['Netflix']);
    expect(after[0].availableOnKeys).toEqual(['netflix']);
    expect(fetchTitleDetails.mock.calls.length).toBe(lookups);

    // From Watchlist keeps every saved title, but names only services still picked.
    const all = await request(app).get('/movies?watchlistOnly=true&sortBy=title').set(auth);
    expect(all.body.items.map((i) => i.availableOn)).toEqual([['Netflix'], [], []]);
  });

  test('adding a service looks the list up again, since the cache knows nothing of it', async () => {
    await setServices(['netflix']);
    expect((await streaming()).map((i) => i.title)).toEqual(['Film 1']);
    const lookups = fetchTitleDetails.mock.calls.length;

    await setServices(['netflix', 'hulu']);
    const after = await streaming();
    expect(after.map((i) => i.title)).toEqual(['Film 1', 'Film 2']);
    expect(after[0].availableOn).toEqual(['Netflix', 'Hulu']);
    expect(fetchTitleDetails.mock.calls.length).toBeGreaterThan(lookups);
  });
});
