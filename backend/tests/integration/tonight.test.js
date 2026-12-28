'use strict';

/**
 * Tonight, end to end: the slate's rules, Surprise me, Hidden gems, Not for
 * me, and Ask — with a fake model, so nothing here reaches the network.
 */

process.env.JWT_SECRET = 'tonight-test-secret';
process.env.NODE_ENV = 'test';
process.env.TMDB_API_KEY = process.env.TMDB_API_KEY || 'test-key';

jest.mock('../../movieService', () => {
  const actual = jest.requireActual('../../movieService');
  return { ...actual, fetchTitleDetails: jest.fn().mockResolvedValue({ external_ids: {} }) };
});

const request = require('supertest');
const { createApp } = require('../../app');
const { createTestDb, closeDb } = require('../testHelpers');
const { buildScopeKey } = require('../../catalogCache');
const ai = require('../../ai');
const { tonightPicks } = require('../../tonight');

const SCOPE = buildScopeKey(['netflix'], 'US', []);
const run = (db, sql, p = []) => new Promise((r, j) => db.run(sql, p, (e) => (e ? j(e) : r())));

// [tmdbId, mediaType, title, genres, runtime, imdb, votes]
const TITLES = [
  [1, 'movie', 'Big Laugh', ['Comedy'], 95, '7.2', 50000],
  [2, 'movie', 'Night Terror', ['Horror', 'Thriller'], 100, '7.0', 40000],
  [3, 'movie', 'Cartoon Quest', ['Animation', 'Family', 'Adventure'], 88, '7.4', 30000],
  [4, 'movie', 'Long War', ['War', 'Drama', 'History'], 185, '8.1', 90000],
  [5, 'movie', 'Quiet Gem', ['Drama'], 104, '7.9', 600],
  [6, 'movie', 'Short Sharp', ['Thriller'], 82, '6.9', 20000],
  [7, 'tv', 'Office Hours', ['Comedy'], 25, '8.0', 12000],
  [8, 'movie', 'Unknown Length', ['Comedy'], null, '7.5', 8000],
];

describe('Tonight', () => {
  let db, app, auth, userId;

  beforeEach(async () => {
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, text: async () => '{"results":[]}' }));
    db = await createTestDb();
    app = createApp(db, { disableRateLimit: true });
    const { body } = await request(app).post('/register').send({ username: 'qzreader77', password: 'password123' });
    auth = { Authorization: `Bearer ${body.token}` };
    await request(app).put('/platforms').set(auth).send({ platforms: ['netflix'], languages: [] });
    userId = await new Promise((r) => db.get("SELECT id FROM users WHERE username = 'qzreader77'", (e, row) => r(row.id)));
    await run(db, `INSERT INTO catalog_cache_state (scope_key, platforms_json, languages_json, region, last_synced_at, item_count)
                   VALUES (?, '["netflix"]', '[]', 'US', ?, ?)`, [SCOPE, new Date().toISOString(), TITLES.length]);
    for (const [id, mt, title, genres, runtime, imdb, votes] of TITLES) {
      await run(db, `INSERT INTO catalog_cache_entries (scope_key, media_type, tmdb_id, title, year, popularity,
                       genres_json, runtime, imdb_id, rating_imdb, rating_imdb_num, tmdb_vote_count,
                       available_on_json, available_on_keys_json, purchase_on_json, updated_at)
                     VALUES (?, ?, ?, ?, 2020, ?, ?, ?, ?, ?, ?, ?, '["Netflix"]', '["netflix"]', '[]', ?)`,
        [SCOPE, mt, id, title, 100 - id, JSON.stringify(genres), runtime ?? 0, `tt${id}`, imdb, parseFloat(imdb), votes,
          new Date().toISOString()]);
    }
  });
  afterEach(async () => { delete global.fetch; ai.__resetForTests(); await closeDb(db); });

  const slate = (s, extra = {}) => request(app).post('/tonight').set(auth).send({ slate: s, ...extra });
  const titles = (res) => res.body.picks.map((p) => p.title);

  test('with an empty slate it returns picks from the reader\'s services', async () => {
    const res = await slate({});
    expect(res.status).toBe(200);
    expect(res.body.picks.length).toBeGreaterThan(0);
    expect(res.body.picks[0]).toEqual(expect.objectContaining({ rank: 1, itemId: expect.any(String), why: expect.any(Array) }));
  });

  test('running time: short keeps only titles under 90 minutes with a known length', async () => {
    const res = await slate({ runtime: 'short' });
    // Episodes count by their own length, so a sitcom is "short" too.
    expect(titles(res).sort()).toEqual(['Cartoon Quest', 'Office Hours', 'Short Sharp']);
  });

  test('released from a year keeps that year and everything after it', async () => {
    await run(db, `UPDATE catalog_cache_entries SET year = '2024' WHERE tmdb_id = 4`);
    await run(db, `UPDATE catalog_cache_entries SET year = '2021' WHERE tmdb_id = 5`);
    const res = await slate({ yearMin: 2021 });
    expect(titles(res).sort()).toEqual(['Long War', 'Quiet Gem']);
    expect(res.body.slate.yearMin).toBe(2021);
    // Text from a form reads the same; nonsense is no filter.
    expect(titles(await slate({ yearMin: '2024' }))).toEqual(['Long War']);
    expect((await slate({ yearMin: 'soon' })).body.slate.yearMin).toBeNull();
  });

  test('running time: epic keeps only the long ones', async () => {
    expect(titles(await slate({ runtime: 'epic' }))).toEqual(['Long War']);
  });

  test('family never shows horror, thrillers or war', async () => {
    const res = await slate({ crew: 'family' });
    for (const banned of ['Night Terror', 'Short Sharp', 'Long War']) {
      expect(titles(res)).not.toContain(banned);
    }
    // And the family film leads.
    expect(titles(res)[0]).toBe('Cartoon Quest');
  });

  test('light-hearted lifts comedies above horror and says why', async () => {
    const res = await slate({ tone: 'light' });
    const names = titles(res);
    expect(names.indexOf('Big Laugh')).toBeLessThan(names.indexOf('Night Terror'));
    const laugh = res.body.picks.find((p) => p.title === 'Big Laugh');
    expect(laugh.why).toContain('Light-hearted: Comedy');
  });

  test('dark lifts thrillers above comedies', async () => {
    const names = titles(await slate({ tone: 'dark' }));
    expect(names.indexOf('Night Terror')).toBeLessThan(names.indexOf('Big Laugh'));
  });

  test('date night pushes horror down even below a lower-rated thriller', async () => {
    const names = titles(await slate({ crew: 'date' }));
    expect(names.indexOf('Short Sharp')).toBeLessThan(names.indexOf('Night Terror'));
  });

  test('surprise me over HTTP reorders the picks', async () => {
    const plain = titles(await slate({}));
    const spy = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const surprised = titles(await slate({}, { surprise: true }));
      expect(surprised).not.toEqual(plain);
      expect([...surprised].sort()).toEqual([...plain].sort());
    } finally {
      spy.mockRestore();
    }
  });

  test('epic scale lifts the war epic above the comedy', async () => {
    const names = titles(await slate({ scale: 'epic' }));
    expect(names.indexOf('Long War')).toBeLessThan(names.indexOf('Big Laugh'));
  });

  test('genres narrow to titles in any of them', async () => {
    expect(titles(await slate({ genres: ['Horror'] }))).toEqual(['Night Terror']);
  });

  test('media type narrows to series', async () => {
    expect(titles(await slate({ mediaType: 'tv' }))).toEqual(['Office Hours']);
  });

  test('ignores values it does not recognise rather than failing', async () => {
    const res = await slate({ runtime: 'forever', crew: 'aliens', genres: ['Nope'], tone: 7 });
    expect(res.status).toBe(200);
    expect(res.body.slate).toEqual({ genres: [], runtime: 'any', crew: 'any', tone: 'any', scale: 'any', mediaType: 'all', minRating: null, yearMin: null });
  });

  test('hidden gems are well rated and little seen', async () => {
    const res = await slate({});
    expect(res.body.gems.map((p) => p.title)).toEqual(['Quiet Gem']);
    expect(res.body.picks.find((p) => p.title === 'Quiet Gem').hiddenGem).toBe(true);
    expect(res.body.picks.find((p) => p.title === 'Big Laugh').hiddenGem).toBe(false);
  });

  test('excluded titles and passed-on titles are left out', async () => {
    await request(app).post('/discovery/swipe').set(auth).send({ itemId: 'movie-1', direction: 'left' });
    const res = await slate({}, { exclude: ['movie-2'] });
    expect(titles(res)).not.toContain('Big Laugh');
    expect(titles(res)).not.toContain('Night Terror');
  });

  test('a title on the watchlist rises and says so', async () => {
    await run(db, 'INSERT INTO watchlist_items (user_id, item_id, media_type, title) VALUES (?, ?, ?, ?)',
      [userId, 'movie-6', 'movie', 'Short Sharp']);
    const res = await slate({});
    const pick = res.body.picks.find((p) => p.title === 'Short Sharp');
    expect(pick.onWatchlist).toBe(true);
    expect(pick.why[0]).toBe('On your watchlist');
    expect(titles(res)[0]).toBe('Short Sharp');
  });

  test('surprise me draws from the strong end in a different order', async () => {
    const plain = await tonightPicks(db, userId, { scopeKey: SCOPE, platforms: ['netflix'], slate: {}, limit: 3 });
    const surprised = await tonightPicks(db, userId, {
      scopeKey: SCOPE, platforms: ['netflix'], slate: {}, limit: 3, surprise: true, random: () => 0,
    });
    expect(surprised.picks).toHaveLength(3);
    expect(surprised.picks.map((p) => p.title)).not.toEqual(plain.picks.map((p) => p.title));
  });

  test('watched titles are hidden by default and shown when asked', async () => {
    await request(app).post('/watched').set(auth).send({ itemId: 'movie-1', mediaType: 'movie', title: 'Big Laugh' });
    expect(titles(await slate({}))).not.toContain('Big Laugh');
    expect(titles(await slate({}, { hideWatched: false }))).toContain('Big Laugh');
  });

  // ── Ask ─────────────────────────────────────────────────────────────────

  function fakeModel(answers) {
    const calls = [];
    const create = async (req) => {
      calls.push(req);
      const next = answers[calls.length - 1];
      if (next instanceof Error) throw next;
      return {
        model: 'claude-haiku-5-5', stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify(next) }],
        usage: { input_tokens: 500, output_tokens: 100 },
      };
    };
    ai.__setClientForTests({ calls, messages: { create } });
    return calls;
  }

  async function enableAi() {
    process.env.ANTHROPIC_API_KEY = 'test-placeholder';
    await request(app).post('/ai/consent').set(auth);
  }
  afterEach(() => { delete process.env.ANTHROPIC_API_KEY; });

  const ask = (text) => request(app).post('/tonight/ask').set(auth).send({ text });
  const parsed = (over = {}) => ({ genres: [], runtime: 'any', crew: 'any', tone: 'any', scale: 'any', mediaType: 'all', ...over });

  test('ask is refused without a key, and without consent', async () => {
    let res = await ask('something funny');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('disabled');

    process.env.ANTHROPIC_API_KEY = 'test-placeholder';
    res = await ask('something funny');
    // Never 403: the app treats that as an expired session and signs out.
    expect(res.status).toBe(428);
    expect(res.body.code).toBe('no_consent');
  });

  test('ask turns the sentence into a slate and returns the model\'s picks with its reasons', async () => {
    await enableAi();
    const calls = fakeModel([
      parsed({ tone: 'light', runtime: 'short' }),
      { summary: 'Short and funny.', picks: [{ id: 'movie-3', reason: 'A bright animated adventure.' }] },
    ]);

    const res = await ask('something light and quick');

    expect(res.status).toBe(200);
    expect(res.body.slate).toEqual(expect.objectContaining({ tone: 'light', runtime: 'short' }));
    expect(res.body.aiPicked).toBe(true);
    expect(res.body.summary).toBe('Short and funny.');
    expect(res.body.picks.map((p) => p.title)).toEqual(['Cartoon Quest']);
    expect(res.body.picks[0].why[0]).toBe('A bright animated adventure.');
    // The second call offered only titles the slate allowed: nothing long.
    expect(calls[1].messages[0].content).not.toContain('Long War');
    expect(calls[1].messages[0].content).toContain('Cartoon Quest');
    // And neither call carried who the reader is.
    expect(JSON.stringify(calls)).not.toContain('qzreader77');
    expect(calls.every((c) => c.model === 'claude-haiku-5-5')).toBe(true);
  });

  test('ask ignores titles the model was not offered, and repeats', async () => {
    await enableAi();
    fakeModel([
      parsed(),
      { summary: 'x', picks: [
        { id: 'movie-999', reason: 'Invented' },
        { id: 'movie-1', reason: 'Funny.' },
        { id: 'movie-1', reason: 'Again.' },
      ] },
    ]);
    const res = await ask('anything');
    expect(res.body.picks.map((p) => p.itemId)).toEqual(['movie-1']);
  });

  test('ask falls back to the ranked list when the choosing call fails', async () => {
    await enableAi();
    fakeModel([parsed({ genres: ['Comedy'] }), new Error('socket hang up')]);
    const res = await ask('a comedy');
    expect(res.status).toBe(200);
    expect(res.body.aiPicked).toBe(false);
    expect(res.body.picks.length).toBeGreaterThan(0);
    expect(res.body.picks.every((p) => p.genres.includes('Comedy'))).toBe(true);
  });

  test('ask loosens a slate that matches nothing instead of coming back empty', async () => {
    await enableAi();
    fakeModel([parsed({ genres: ['Western'], runtime: 'epic' }), { summary: 'x', picks: [] }]);
    const res = await ask('an epic western');
    expect(res.body.loosened).toBe(true);
    expect(res.body.picks.length).toBeGreaterThan(0);
  });

  test('ask needs something to read', async () => {
    await enableAi();
    const res = await ask('   ');
    expect(res.status).toBe(400);
  });
});
