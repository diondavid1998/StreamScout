'use strict';

/**
 * The overview's insights, over a made-up history built so each one has a
 * known right answer:
 *
 *   - Crime dramas are loved; comedies are not; horror splits the reader.
 *   - "Steady Hand" directed six films, every one a 4.5.
 *   - "Bit Part" is billed fifteenth in eight five-star films — an extra, who
 *     must not come out as a favourite actor.
 *   - Korean films are rare in the history and rated highly: a blind spot.
 *   - The watchlist holds a crime drama by Steady Hand on a service the reader
 *     has, and a comedy that is not streaming anywhere.
 */

jest.mock('../../movieService', () => {
  const actual = jest.requireActual('../../movieService');
  return {
    ...actual,
    fetchTitleWithCredits: jest.fn(),
    searchTitleOnTmdb: jest.fn(),
    fetchTitleDetails: jest.fn(),
    fetchOmdbRatings: jest.fn(),
    isOmdbRateLimited: jest.fn().mockReturnValue(false),
  };
});

const request = require('supertest');
const { createTestDb, closeDb } = require('../testHelpers');
const { createApp } = require('../../app');
const { fetchTitleWithCredits, searchTitleOnTmdb } = require('../../movieService');
const { billedCast, CAST_BILLING_DEPTH } = require('../../analytics');

/** [name, year, rating, genres, director, language, crowd /10, extra] */
const FILMS = [];
const add = (name, year, rating, genres, director, extra = {}) =>
  FILMS.push({ name, year, rating, genres, director, language: 'en', crowd: 7, runtime: 110, ...extra });

for (let i = 0; i < 6; i += 1) {
  add(`Steady ${i}`, 1995 + i, 4.5, ['Crime', 'Drama'], 'Steady Hand', {
    extraCast: true, keywords: ['heist'], voteCount: 900, budget: 5e6, runtime: 135,
  });
}
for (let i = 0; i < 6; i += 1) {
  add(`Laugh ${i}`, 2010 + i, i % 2 ? 2 : 2.5, ['Comedy'], `Comic ${i}`, {
    voteCount: 40000, budget: 1.5e8, runtime: 85, crowd: 7.4,
  });
}
for (let i = 0; i < 6; i += 1) {
  add(`Scare ${i}`, 1980 + i, i % 2 ? 1 : 5, ['Horror'], `Ghoul ${i}`, { crowd: 6 });
}
for (let i = 0; i < 4; i += 1) {
  add(`Seoul ${i}`, 2003 + i, 5, ['Thriller'], `Park ${i}`, { language: 'ko', crowd: 7.6 });
}
for (let i = 0; i < 10; i += 1) {
  add(`Plain ${i}`, 2000 + i, 3, ['Drama'], `Journeyman ${i}`, {
    collection: i < 6 ? `Saga ${Math.floor(i / 2)}` : null,
    rating: i < 6 && i % 2 === 1 ? 2 : 3.5,
    extraCast: i < 2,
  });
}

let db, app, token, userId;
const auth = (req) => req.set('Authorization', `Bearer ${token}`);
const exec = (sql, params = []) =>
  new Promise((resolve, reject) => db.run(sql, params, (e) => (e ? reject(e) : resolve())));
const getRow = (sql, params = []) =>
  new Promise((resolve, reject) => db.get(sql, params, (e, row) => (e ? reject(e) : resolve(row))));

const personIds = new Map();
/** One id per name, so a director is the same person across their films. */
const personId = (name) => {
  if (!personIds.has(name)) personIds.set(name, 50000 + personIds.size);
  return personIds.get(name);
};

function creditsFor(film, id) {
  const cast = [
    { id: id * 10 + 1, name: `${film.name} Lead`, character: 'Lead' },
    { id: id * 10 + 2, name: `${film.name} Second`, character: 'Second' },
  ];
  if (film.extraCast) {
    // Thirteen more credited names, then the extra at fifteenth.
    for (let i = 0; i < 12; i += 1) cast.push({ id: id * 100 + i, name: `${film.name} Support ${i}`, character: 'x' });
    cast.push({ id: 777, name: 'Bit Part', character: 'Bartender' });
    // And a cameo high in the billing that TMDB marks as uncredited.
    cast.splice(2, 0, { id: 778, name: 'Cameo Star', character: 'Himself (uncredited)' });
  }
  return {
    cast,
    crew: [
      { job: 'Director', name: film.director, id: personId(film.director) },
      {
        job: 'Original Music Composer',
        name: film.genres.includes('Crime') ? 'Same Composer' : `Composer of ${film.name}`,
        id: personId(film.genres.includes('Crime') ? 'Same Composer' : `Composer of ${film.name}`),
      },
    ],
  };
}

beforeEach(async () => {
  jest.clearAllMocks();
  db = await createTestDb();
  app = createApp(db, { disableRateLimit: true });
  const reg = await request(app).post('/register').send({ username: 'insightful', password: 'secret1' });
  token = reg.body.token;
  userId = (await getRow('SELECT id FROM users WHERE username = ?', ['insightful'])).id;

  const byId = {};
  let next = 3000;
  searchTitleOnTmdb.mockImplementation(async (name) => {
    const id = ++next;
    byId[id] = FILMS.find((f) => f.name === name);
    return { itemId: `movie-${id}`, mediaType: 'movie', title: name, posterUrl: null };
  });
  fetchTitleWithCredits.mockImplementation(async (_type, id) => {
    const film = byId[id];
    return {
      id,
      title: film.name,
      release_date: `${film.year}-06-01`,
      runtime: film.runtime,
      vote_average: film.crowd,
      vote_count: film.voteCount ?? 5000,
      budget: film.budget ?? 0,
      belongs_to_collection: film.collection ? { name: film.collection } : null,
      original_language: film.language,
      production_countries: [{ name: film.language === 'ko' ? 'South Korea' : 'United States of America' }],
      poster_path: `/p${id}.jpg`,
      genres: film.genres.map((name) => ({ name })),
      external_ids: { imdb_id: `tt${id}` },
      keywords: { keywords: (film.keywords || []).map((name) => ({ name })) },
      credits: creditsFor(film, id),
    };
  });

  const rows = ['Date,Name,Year,Letterboxd URI,Rating'];
  FILMS.forEach((f, i) => rows.push(`2026-01-01,${f.name},${f.year},https://boxd.it/i${i},${f.rating}`));
  await auth(request(app).post('/letterboxd/diary')).send({ files: [{ name: 'ratings.csv', text: rows.join('\n') }] });
  await auth(request(app).post('/analytics/resolve')).send({ limit: 500 });

  // The watchlist: a crime drama by Steady Hand that streams on a service the
  // reader has, and a comedy that streams nowhere.
  const watchlist = [
    { id: 8001, title: 'Steady Next', genres: ['Crime', 'Drama'], director: 'Steady Hand', on: ['Netflix'] },
    { id: 8002, title: 'Laugh Again', genres: ['Comedy'], director: 'Comic 9', on: [] },
  ];
  for (const w of watchlist) {
    await exec('INSERT INTO watchlist_items (user_id, item_id, media_type, title) VALUES (?, ?, ?, ?)',
      [userId, `movie-${w.id}`, 'movie', w.title]);
    const dirId = personId(w.director);
    await exec(
      `INSERT INTO title_details_cache (media_type, tmdb_id, payload_json, fetched_at)
       VALUES ('movie', ?, ?, ?)`,
      [w.id, JSON.stringify({
        title: w.title, releaseDate: '2025-01-01', genres: w.genres, originalLanguage: 'en',
        directors: [{ id: dirId, name: w.director }], cast: [], voteAverage: 7,
        productionCountries: ['United States of America'], posterUrl: null,
      }), new Date().toISOString()]
    );
    await exec(
      `INSERT INTO watchlist_streaming_cache (user_id, item_id, title, genres_json, available_on_json, checked_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [String(userId), `movie-${w.id}`, w.title, JSON.stringify(w.genres), JSON.stringify(w.on), new Date().toISOString()]
    );
  }

  // Discover: every comedy passed, every thriller saved.
  for (let i = 0; i < 12; i += 1) {
    await exec(
      'INSERT INTO discovery_swipes (user_id, item_id, direction, genres_json, swiped_at) VALUES (?, ?, ?, ?, ?)',
      [userId, `movie-${9000 + i}`, i < 6 ? 'left' : 'right', JSON.stringify([i < 6 ? 'Comedy' : 'Thriller']), new Date().toISOString()]
    );
  }
});
afterEach(async () => { await closeDb(db); });

const overview = async (query = '') => {
  const res = await auth(request(app).get(`/analytics${query}`));
  expect(res.status).toBe(200);
  return res.body;
};

describe('who counts as cast', () => {
  test('an extra billed far down the list is not counted, nor an uncredited cameo', async () => {
    // Counted, Bit Part would top the lens: eight films, more than anyone else.
    const body = await overview('?dimension=cast');
    const names = body.breakdown.entries.map((e) => e.label);
    expect(names).not.toContain('Bit Part');
    expect(names).not.toContain('Cameo Star');
    const films = async (name) => (await overview(`?actor=${encodeURIComponent(name)}`)).scope.films;
    expect(await films('Bit Part')).toBe(0);
    expect(await films('Cameo Star')).toBe(0);
    // Tenth in the billing (the cameo still holds its place), so counted;
    // the next name down is not.
    expect(await films('Steady 0 Support 6')).toBe(1);
    expect(await films('Steady 0 Support 7')).toBe(0);
  });

  test('the billing depth is applied before anything else reads the cast', () => {
    const cast = Array.from({ length: 20 }, (_, i) => ({ id: i, name: `P${i}`, character: 'x' }));
    expect(billedCast(cast)).toHaveLength(CAST_BILLING_DEPTH);
    expect(billedCast([{ id: 1, name: 'A', character: 'Self (uncredited)' }])).toHaveLength(0);
    // A payload cached before characters were kept still counts.
    expect(billedCast(['Bare Name'])).toEqual(['Bare Name']);
  });
});

describe('the overview insights', () => {
  test('only the overview carries them', async () => {
    expect((await overview()).insights).toBeTruthy();
    expect((await overview('?dimension=genres')).insights).toBeNull();
  });

  test('the genre scorecard sets each genre against your own average', async () => {
    const { insights } = await overview();
    const genre = (name) => insights.genres.genres.find((g) => g.name === name);
    expect(genre('Crime').delta).toBeGreaterThan(0.5);
    expect(genre('Comedy').delta).toBeLessThan(-0.5);
    expect(genre('Horror').pattern).toBe('split');
  });

  test('the taste line names what is loved and what is not', async () => {
    const { insights } = await overview();
    expect(insights.tasteLine).toMatch(/Crime/);
    expect(insights.tasteLine).toMatch(/Comedy is your toughest genre/);
  });

  test('a director who never misses is a sure thing; an extra is not', async () => {
    const { insights } = await overview();
    const people = insights.sureThings.people.map((p) => p.label);
    expect(people[0]).toBe('Steady Hand');
    expect(insights.sureThings.people[0]).toMatchObject({ films: 6, hits: 6, role: 'director' });
    expect(people).not.toContain('Bit Part');
  });

  test('rare, well-rated films are a blind spot, named once', async () => {
    const { insights } = await overview();
    // The four Korean thrillers are a genre, a language and a country at once;
    // the finding is listed under one of them, not all three.
    const korean = insights.blindSpots.filter((s) => ['Thriller', 'Korean', 'South Korea'].includes(s.label));
    expect(korean).toHaveLength(1);
    expect(korean[0]).toMatchObject({ films: 4, meanRating: 5 });
    expect(korean[0].filterKey).toBeTruthy();
  });

  test('the watchlist is ordered by fit, and says where each film streams', async () => {
    const { insights } = await overview();
    const [first, second] = insights.picks.films;
    expect(first.name).toBe('Steady Next');
    expect(first.streamingOn).toEqual(['Netflix']);
    expect(first.predicted).toBeGreaterThan(second.predicted);
    expect(first.reasons.join(' ')).toMatch(/Steady Hand|Crime/);
    expect(insights.picks.onYourServices.map((p) => p.name)).toEqual(['Steady Next']);
    expect(insights.picks.model.films).toBeGreaterThanOrEqual(20);
  });

  test('a watched film is never offered as a pick', async () => {
    const steady = await getRow("SELECT item_id FROM letterboxd_entries WHERE name = 'Steady 0'");
    await exec('INSERT INTO watchlist_items (user_id, item_id, media_type, title) VALUES (?, ?, ?, ?)',
      [userId, steady.item_id, 'movie', 'Steady 0']);
    const { insights } = await overview();
    expect(insights.picks.films.map((p) => p.name)).not.toContain('Steady 0');
  });

  test('services are tallied from the cached availability', async () => {
    const { insights } = await overview();
    expect(insights.services).toMatchObject({ checked: 2, nowhere: 1 });
    expect(insights.services.services[0]).toMatchObject({ name: 'Netflix', watchlist: 1, strong: 1 });
  });

  test('the crowd comparison finds where you part company', async () => {
    const { insights } = await overview();
    const above = insights.crowd.above.map((e) => e.label);
    const below = insights.crowd.below.map((e) => e.label);
    expect(above).toContain('Crime');
    expect(below).toContain('Comedy');
  });

  test('the hidden thread is the composer behind the favourites, not their director', async () => {
    const { insights } = await overview();
    const composer = insights.hiddenThreads.people.find((p) => p.role === 'composer');
    expect(composer).toMatchObject({ label: 'Same Composer', favourites: 6 });
    expect(insights.hiddenThreads.people.map((p) => p.label)).not.toContain('Bit Part');
  });

  test('franchise firsts are compared with what followed', async () => {
    const { insights } = await overview();
    expect(insights.sequels).toMatchObject({ collections: 3, originalMean: 3.5, sequelMean: 2 });
  });

  test('rating style, decades and running time come through', async () => {
    const { insights } = await overview();
    expect(insights.ratingStyle.byRuntime.map((b) => b.label)).toEqual(
      expect.arrayContaining(['Under 90 min', '2–2½ hours'])
    );
    expect(insights.ratingStyle.highShare).toBeGreaterThan(0);
    const facts = insights.facts.map((f) => f.id);
    expect(facts).toEqual(expect.arrayContaining(['reach', 'budget', 'international', 'runtime']));
    expect(insights.facts.find((f) => f.id === 'reach').text).toMatch(/lesser-known films/);
  });

  test('genre pairs, the best per genre and themes', async () => {
    const { insights } = await overview();
    expect(insights.genrePairs.best[0].label).toBe('Crime + Drama');
    expect(insights.genreBests.find((b) => b.genre === 'Thriller').name).toMatch(/^Seoul/);
    expect(insights.themes[0]).toMatchObject({ label: 'heist', filterKey: 'keyword' });
  });

  test('Discover passes are counted by genre', async () => {
    const { insights } = await overview();
    expect(insights.discover).toMatchObject({ swipes: 12, passed: 6 });
    expect(insights.discover.genres[0]).toMatchObject({ genre: 'Comedy', passRate: 100 });
  });

  test('surprises are rated well away from the guess made without them', async () => {
    const { insights } = await overview();
    const all = [...insights.surprises.above, ...insights.surprises.below];
    for (const film of all) expect(Math.abs(film.rating - film.expected)).toBeGreaterThanOrEqual(0.95);
    // The horror fives are the ones the rest of the genre did not predict.
    expect(insights.surprises.above.map((f) => f.name).some((n) => n.startsWith('Scare'))).toBe(true);
  });

  test('a filter re-answers the insights for the slice', async () => {
    const { insights } = await overview('?genre=Drama');
    expect(insights.genres.genres.map((g) => g.name)).not.toContain('Comedy');
  });

  test('a thin history gets no insights rather than anecdotes', async () => {
    await closeDb(db);
    db = await createTestDb();
    app = createApp(db, { disableRateLimit: true });
    const reg = await request(app).post('/register').send({ username: 'newcomer', password: 'secret1' });
    token = reg.body.token;
    const csv = ['Date,Name,Year,Letterboxd URI,Rating', '2026-01-01,Only One,2000,https://boxd.it/z,4'].join('\n');
    await auth(request(app).post('/letterboxd/diary')).send({ files: [{ name: 'ratings.csv', text: csv }] });
    expect((await overview()).insights).toBeNull();
  });
});
