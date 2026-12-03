'use strict';

/**
 * Phase 0 groundwork at the HTTP edge: search is throttled and reads the
 * service list the way every other route does; the catalog takes running-time
 * bounds; the AI routes report status and record consent without a model.
 */

process.env.JWT_SECRET = 'phase-zero-test-secret';
process.env.NODE_ENV = 'test';
process.env.TMDB_API_KEY = process.env.TMDB_API_KEY || 'test-key';

jest.mock('../../movieService', () => {
  const actual = jest.requireActual('../../movieService');
  return {
    ...actual,
    searchCatalog: jest.fn().mockResolvedValue([]),
    fetchTitleDetails: jest.fn().mockResolvedValue({ external_ids: {} }),
  };
});

const request = require('supertest');
const { createApp } = require('../../app');
const { createTestDb, closeDb } = require('../testHelpers');
const { searchCatalog } = require('../../movieService');
const { buildScopeKey } = require('../../catalogCache');

function run(db, sql, params = []) {
  return new Promise((resolve, reject) =>
    db.run(sql, params, (err) => (err ? reject(err) : resolve())));
}

async function registerReader(app, username = 'reader') {
  const res = await request(app).post('/register').send({ username, password: 'password123' });
  return res.body.token;
}

describe('GET /search', () => {
  let db;
  beforeEach(async () => { db = await createTestDb(); jest.clearAllMocks(); });
  afterEach(() => closeDb(db));

  test('is rate limited', async () => {
    const app = createApp(db, { rateLimitMax: 3 });
    const token = await registerReader(app);
    const statuses = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await request(app).get('/search').query({ q: `heat ${i}` })
        .set('Authorization', `Bearer ${token}`);
      statuses.push(res.status);
    }
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    expect(searchCatalog).toHaveBeenCalledTimes(3);
  });

  test('normalizes a stored service key before matching providers', async () => {
    const app = createApp(db, { disableRateLimit: true });
    const token = await registerReader(app);
    // A row an older client wrote: VOD under its former key.
    await run(db, 'UPDATE users SET platforms = ? WHERE username = ?', [JSON.stringify(['netflix', 'pvod']), 'reader']);

    await request(app).get('/search').query({ q: 'heat' }).set('Authorization', `Bearer ${token}`);

    expect(searchCatalog).toHaveBeenCalledWith('heat', expect.objectContaining({ platforms: ['netflix', 'vod'] }));
  });

  test('does not leak an internal error message', async () => {
    const app = createApp(db, { disableRateLimit: true });
    const token = await registerReader(app);
    searchCatalog.mockRejectedValueOnce(new Error('TMDB key abc123 rejected at /internal/path'));

    const res = await request(app).get('/search').query({ q: 'heat' }).set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('abc123');
  });
});

describe('GET /movies running-time bounds', () => {
  let db, app, token;
  const PLATFORMS = ['netflix'];

  beforeEach(async () => {
    db = await createTestDb();
    app = createApp(db, { disableRateLimit: true });
    token = await registerReader(app);
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, text: async () => '{"results":[]}' }));
    await request(app).put('/platforms').set('Authorization', `Bearer ${token}`)
      .send({ platforms: PLATFORMS, languages: [] });
    const scopeKey = buildScopeKey(PLATFORMS, 'US', []);
    const now = new Date().toISOString();
    await run(db,
      `INSERT INTO catalog_cache_state (scope_key, platforms_json, languages_json, region, last_synced_at, item_count)
       VALUES (?, ?, '[]', 'US', ?, 3)`, [scopeKey, JSON.stringify(PLATFORMS), now]);
    for (const [id, runtime] of [[1, 85], [2, 125], [3, 175]]) {
      await run(db,
        `INSERT INTO catalog_cache_entries
           (scope_key, media_type, tmdb_id, title, imdb_id, runtime, available_on_json,
            available_on_keys_json, purchase_on_json, updated_at)
         VALUES (?, 'movie', ?, ?, ?, ?, '["Netflix"]', '["netflix"]', '[]', ?)`,
        [scopeKey, id, `Film ${id}`, `tt${id}`, runtime, now]);
    }
  });
  afterEach(async () => { delete global.fetch; await closeDb(db); });

  const ids = (res) => (res.body.items || []).map((i) => i.tmdbId).sort();

  test('passes runtimeMax and runtimeMin through to the catalog', async () => {
    const short = await request(app).get('/movies').query({ runtimeMax: 90 })
      .set('Authorization', `Bearer ${token}`);
    expect(short.status).toBe(200);
    expect(ids(short)).toEqual([1]);

    const epic = await request(app).get('/movies').query({ runtimeMin: 150 })
      .set('Authorization', `Bearer ${token}`);
    expect(ids(epic)).toEqual([3]);
  });

  test('ignores a bound that is not a positive number', async () => {
    const res = await request(app).get('/movies').query({ runtimeMax: 0, runtimeMin: 'abc' })
      .set('Authorization', `Bearer ${token}`);
    expect(ids(res)).toEqual([1, 2, 3]);
  });

  test('returns each title\'s runtime', async () => {
    const res = await request(app).get('/movies').set('Authorization', `Bearer ${token}`);
    const items = res.body.items;
    expect(items.find((i) => i.tmdbId === 2).runtime).toBe(125);
  });
});

describe('AI status and consent', () => {
  let db, app, token;
  const savedKey = process.env.ANTHROPIC_API_KEY;

  beforeEach(async () => {
    db = await createTestDb();
    app = createApp(db, { disableRateLimit: true });
    token = await registerReader(app);
  });
  afterEach(async () => {
    if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = savedKey;
    await closeDb(db);
  });

  test('reports AI as not configured when the server has no key', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const res = await request(app).get('/ai/status').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: false, consented: false, available: false });
  });

  test('records consent and lets the reader take it back', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-placeholder';

    const granted = await request(app).post('/ai/consent').set('Authorization', `Bearer ${token}`);
    expect(granted.body).toMatchObject({ configured: true, consented: true, available: true });

    const revoked = await request(app).delete('/ai/consent').set('Authorization', `Bearer ${token}`);
    expect(revoked.body).toMatchObject({ consented: false, available: false });
  });

  test('consent is per account', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-placeholder';
    await request(app).post('/ai/consent').set('Authorization', `Bearer ${token}`);
    const other = await registerReader(app, 'someone');
    const res = await request(app).get('/ai/status').set('Authorization', `Bearer ${other}`);
    expect(res.body.consented).toBe(false);
  });

  test('requires a signed-in reader', async () => {
    const res = await request(app).get('/ai/status');
    expect(res.status).toBe(401);
  });

  test('never returns the budget figures themselves', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-placeholder';
    const res = await request(app).get('/ai/status').set('Authorization', `Bearer ${token}`);
    expect(Object.keys(res.body).sort()).toEqual(['available', 'budgetExhausted', 'configured', 'consented']);
  });
});
