'use strict';

/**
 * A durable, per-title cache of what TMDB says about a movie or a show.
 *
 * The rule for the whole app is that a title is fetched from TMDB at most
 * twice: once because nobody had ever asked for it, and again only if someone
 * presses Refresh Catalog. There is no expiry, no nightly sweep, no TTL. A
 * detail page opened a year from now is served out of SQLite.
 *
 * Most of what this stores cannot go out of date anyway — a film's cast,
 * runtime, overview and release date are fixed the moment it ships. The parts
 * that *can* move are a series' status and its next air date, which is exactly
 * why they are lifted out into their own columns: Currently Watching reads them
 * directly, and a refresh rewrites them without anything having to re-parse the
 * blob.
 */

const { fetchTitleWithCredits } = require('./movieService');

const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p';

function run(db, sql, params = []) {
  return new Promise((resolve, reject) =>
    db.run(sql, params, function onRun(err) { err ? reject(err) : resolve(this); })
  );
}

function get(db, sql, params = []) {
  return new Promise((resolve, reject) =>
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)))
  );
}

function all(db, sql, params = []) {
  return new Promise((resolve, reject) =>
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])))
  );
}

async function ensureTitleCacheTables(db) {
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS title_details_cache (
      media_type    TEXT    NOT NULL,
      tmdb_id       INTEGER NOT NULL,
      payload_json  TEXT    NOT NULL,
      series_status TEXT,
      next_air_date TEXT,
      last_air_date TEXT,
      fetched_at    TEXT    NOT NULL,
      PRIMARY KEY (media_type, tmdb_id)
    )`
  );

  // Added after the table shipped, so existing rows have them as NULL. A NULL
  // imdb_id is treated as "not resolved for analytics" rather than migrated,
  // which lets the resolve step refill it on demand instead of forcing a sweep.
  const columns = await new Promise((resolve) =>
    db.all('PRAGMA table_info(title_details_cache)', [], (err, rows) => resolve(err ? [] : rows || []))
  );
  for (const [name, ddl] of [
    ['imdb_id', 'imdb_id TEXT'],
    ['original_language', 'original_language TEXT'],
    ['production_countries', 'production_countries TEXT'],
  ]) {
    if (columns.some((c) => c.name === name)) continue;
    await new Promise((resolve) =>
      db.run(`ALTER TABLE title_details_cache ADD COLUMN ${ddl}`, (err) => {
        if (err) console.warn(`Could not add title_details_cache.${name}: ${err.message}`);
        resolve();
      })
    );
  }
}

/** The three fields the Currently Watching copy is derived from. */
function seriesFields(data) {
  return {
    status: data?.status || null,
    nextAirDate: data?.next_episode_to_air?.air_date || null,
    lastAirDate: data?.last_episode_to_air?.air_date || null,
  };
}

/**
 * TMDB's payload reduced to what the clients actually render. Done once, on the
 * way into the cache, so a cache hit is a SELECT and a JSON.parse.
 */
/**
 * How deep the cast list is kept.
 *
 * The detail sheet draws eight; this is what the analytics page counts over, and
 * the two are different jobs. TMDB orders cast by billing, so eight covers the
 * leads of a small film and cuts off halfway down an ensemble — which made the
 * Cast lens undercount everyone but a star.
 */
const CAST_DEPTH = 25;

/**
 * Marks which shape the people arrays are in, so a stale payload is detectable.
 * Not read for its value — only its presence matters. See PAYLOAD_SENTINEL_KEY.
 */
const PEOPLE_SHAPE = 'id+name';

function normalizeDetails(data, mediaType) {
  // The detail sheet shows eight faces; the analytics page counts everyone the
  // reader has watched. Slicing to eight here made a display limit into a data
  // limit — TMDB orders cast by billing, so a supporting player in an ensemble
  // was never counted at all, and the Cast lens was quietly wrong for every
  // history. Twenty-five is deep enough to cover a credited speaking part
  // without carrying the extras, and the sheet still shows its eight.
  const cast = (data.credits?.cast || []).slice(0, CAST_DEPTH).map((person) => ({
    id: person.id,
    name: person.name,
    character: person.character || person.roles?.[0]?.character || '',
    profileUrl: person.profile_path ? `${TMDB_IMAGE_BASE}/w185${person.profile_path}` : null,
  }));

  // People are stored as {id, name}, not as bare names.
  //
  // A name is not an identity. TMDB carries more than one person record for the
  // same performer often enough to matter — most visibly outside Hollywood,
  // where the same actor turns up as "Vijay", "Joseph Vijay" and "Thalapathy
  // Vijay" on different films — and grouping a history by the display string
  // splits one person into three entries, each looking a third the size. It
  // fails the other way too: two different people credited under one common
  // name merge into a single row that belongs to neither.
  //
  // The id was always in the response and was being dropped one step before the
  // only code that needed it.
  const people = (list) => {
    const seen = new Set();
    const out = [];
    for (const person of list) {
      if (!person?.name) continue;
      // A crew member credited twice on one film (writer and director, say)
      // must not count twice toward their own total.
      const key = person.id ?? `name:${person.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id: person.id ?? null, name: person.name });
    }
    return out;
  };

  const directors =
    mediaType === 'movie'
      ? people((data.credits?.crew || []).filter((m) => m.job === 'Director'))
      : people(data.created_by || []);

  // The crew list arrives whole and only the director was ever read from it.
  // A film's writer, cinematographer and composer are as much a reason to have
  // watched it, and they cost nothing extra — the request already carries them.
  const crewNames = (job) => people((data.credits?.crew || []).filter((m) => job.includes(m.job)));

  // US certification, from the release_dates append. A film is released many
  // times over; the certificate is whichever US release carries one.
  const certification = (() => {
    const us = (data.release_dates?.results || []).find((r) => r.iso_3166_1 === 'US');
    const rated = (us?.release_dates || []).map((r) => r.certification).filter(Boolean);
    return rated[0] || null;
  })();

  return {
    id: data.id,
    mediaType,
    title: data.title || data.name,
    tagline: data.tagline || null,
    overview: data.overview || '',
    releaseDate: data.release_date || data.first_air_date || null,
    runtime: data.runtime || null,
    status: data.status || null,
    genres: (data.genres || []).map((g) => g.name),
    posterUrl: data.poster_path ? `${TMDB_IMAGE_BASE}/w500${data.poster_path}` : null,
    backdropUrl: data.backdrop_path ? `${TMDB_IMAGE_BASE}/w1280${data.backdrop_path}` : null,
    cast,
    directors,
    numberOfSeasons: data.number_of_seasons || null,
    numberOfEpisodes: data.number_of_episodes || null,
    imdbId: data.external_ids?.imdb_id || null,
    // TMDB's own audience score. Kept because it is the only crowd rating the
    // analytics page can rely on: OMDB is the other source, and its daily quota
    // rules out asking about a history of thousands of films.
    voteAverage: typeof data.vote_average === 'number' ? data.vote_average : null,
    originalLanguage: data.original_language || null,
    productionCountries: (data.production_countries || []).map((c) => c.name),

    // ── Everything below arrives in the same responses and used to be dropped ──

    writers: crewNames(['Writer', 'Screenplay', 'Story']),
    cinematographers: crewNames(['Director of Photography']),
    composers: crewNames(['Original Music Composer', 'Music']),
    // How many people have scored it on TMDB. Not a measure of quality but of
    // reach, which is what makes it interesting here: it is the only field that
    // can say whether someone watches what everyone watches.
    voteCount: typeof data.vote_count === 'number' ? data.vote_count : null,
    // Zero means "not recorded" far more often than it means a film cost
    // nothing, so it is stored as absent rather than as a number that would
    // drag every average it lands in down.
    budget: data.budget > 0 ? data.budget : null,
    revenue: data.revenue > 0 ? data.revenue : null,
    // The franchise a film belongs to, if any.
    collection: data.belongs_to_collection?.name || null,
    studios: people((data.production_companies || []).slice(0, 4)),
    // Thematic tags — 'time loop', 'based on novel'. The richest description of
    // what a film is *about* that TMDB has, and the one thing genres cannot say.
    keywords: (data.keywords?.keywords || data.keywords?.results || []).map((k) => k.name),
    certification,
    people: PEOPLE_SHAPE,
  };
}

async function readCachedDetails(db, mediaType, tmdbId) {
  const row = await get(
    db,
    'SELECT * FROM title_details_cache WHERE media_type = ? AND tmdb_id = ?',
    [mediaType, tmdbId]
  );
  if (!row) return null;
  try {
    return { payload: JSON.parse(row.payload_json), row };
  } catch {
    // A corrupt blob is treated as a miss rather than a 500; the next fetch
    // overwrites it.
    return null;
  }
}

/**
 * The cached payloads for many titles at once, as a Map keyed by TMDB id.
 *
 * Same table and same rows as `readCachedDetails`; the difference is that it
 * costs one query instead of one per title. Discovery scores four hundred
 * candidates against a reader's crew preferences, and asking row by row made
 * that a choice between a wide net and a fast page. It is a local read either
 * way — nothing here touches TMDB, so a caller can afford to ask about
 * everything and simply use whatever comes back.
 *
 * Only payloads written after the last field the callers read was added are
 * returned. A row cached before crew and keywords were kept parses perfectly
 * well and has those arrays empty, so handing it back would let a caller score
 * "we have never looked this film up" as "this film shares nothing with you" —
 * silently, and permanently, because nothing would ever go and fetch it. Left
 * out, it reads as a miss and takes its turn at being refilled.
 *
 * Chunked at 500 for SQLite's 999-parameter ceiling.
 */
async function readCachedDetailsBulk(db, mediaType, tmdbIds) {
  const unique = [...new Set((tmdbIds || []).filter(Number.isInteger))];
  const out = new Map();
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const rows = await all(
      db,
      `SELECT tmdb_id, payload_json FROM title_details_cache
        WHERE media_type = ? AND tmdb_id IN (${chunk.map(() => '?').join(',')})`,
      [mediaType, ...chunk]
    );
    for (const row of rows) {
      if (!payloadIsCurrent(row.payload_json)) continue;
      try {
        out.set(row.tmdb_id, JSON.parse(row.payload_json));
      } catch {
        // A corrupt blob is a miss, as it is in the single-row read.
      }
    }
  }
  return out;
}

async function storeDetails(db, mediaType, tmdbId, data) {
  const payload = normalizeDetails(data, mediaType);
  const series = seriesFields(data);
  await run(
    db,
    `INSERT OR REPLACE INTO title_details_cache
       (media_type, tmdb_id, payload_json, series_status, next_air_date, last_air_date,
        imdb_id, original_language, production_countries, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      mediaType,
      tmdbId,
      JSON.stringify(payload),
      series.status,
      series.nextAirDate,
      series.lastAirDate,
      payload.imdbId,
      payload.originalLanguage,
      JSON.stringify(payload.productionCountries || []),
      new Date().toISOString(),
    ]
  );
  return { payload, series };
}

/**
 * Details for one title, from cache when we have them.
 *
 * `forceRefresh` is the refresh button's door in, and the only one — nothing
 * else in the codebase passes it.
 */
async function getTitleDetails(db, mediaType, tmdbId, { forceRefresh = false } = {}) {
  if (!forceRefresh) {
    const cached = await readCachedDetails(db, mediaType, tmdbId);
    if (cached) return { ...cached.payload, cached: true };
  }

  const data = await fetchTitleWithCredits(mediaType, tmdbId);
  if (!data || !data.id) {
    // TMDB gave us nothing usable. Serve whatever is on disk rather than
    // failing outright — a refresh should never be able to lose data.
    const cached = await readCachedDetails(db, mediaType, tmdbId);
    if (cached) return { ...cached.payload, cached: true };
    throw new Error('Title not found');
  }

  const { payload } = await storeDetails(db, mediaType, tmdbId, data);
  return { ...payload, cached: false };
}

/**
 * Fields a payload must carry to be current.
 *
 * Each was added after the cache shipped, so an older row is complete for the
 * detail page but short of what the analytics page needs. Testing for the keys
 * rather than for values is the point: an unrated film legitimately has a null
 * score, and a film with no franchise legitimately has a null collection — it
 * is the *absence of the key* that means "written before this was kept".
 */
const REQUIRED_PAYLOAD_KEYS = ['voteAverage', 'keywords', 'writers', 'voteCount', 'people'];

/**
 * The one key the resolve queue tests for in SQL.
 *
 * `payloadIsCurrent` parses the blob, which the queue cannot do per row, so the
 * queue matches on this key's presence in the stored text instead. It must stay
 * one of `REQUIRED_PAYLOAD_KEYS` and must be the newest of them — a payload
 * carrying it is one written after every field above was added. The key is
 * always written even when the value is an empty array, which is what makes
 * presence a safe test.
 */
// Bumped from 'keywords' when people gained ids. Every payload cached before
// that carries bare name strings, which the lenses can still read but cannot
// de-duplicate — so those rows have to be treated as outstanding and re-fetched,
// exactly as the keywords change did. `people` is a version marker rather than
// a field anything reads: it names the shape the people arrays are in.
const PAYLOAD_SENTINEL_KEY = 'people';

function payloadIsCurrent(payloadJson) {
  if (!payloadJson) return false;
  try {
    const payload = JSON.parse(payloadJson);
    return REQUIRED_PAYLOAD_KEYS.every((key) => key in payload);
  } catch { return false; }
}

/**
 * Make sure a film's details are cached, and carry an IMDb id.
 *
 * A row written before `imdb_id` — or before the audience score — was kept is
 * complete for the detail page but short of what the analytics page needs.
 * Treating either gap as a miss refills those rows the first time someone
 * actually needs them, rather than sweeping the whole table.
 */
async function ensureAnalyticsDetails(db, tmdbId) {
  const row = await get(
    db,
    'SELECT imdb_id, payload_json FROM title_details_cache WHERE media_type = ? AND tmdb_id = ?',
    ['movie', tmdbId]
  );
  // A row stored before the audience score was kept has everything else the
  // page needs but cannot answer "versus the crowd". Treating it as a miss
  // refills it on the next lookup rather than stranding it. The test is for the
  // key, not a value: an unrated film legitimately scores null.
  if (row && row.imdb_id && payloadIsCurrent(row.payload_json)) return false;
  const data = await fetchTitleWithCredits('movie', tmdbId);
  if (!data?.id) return false;
  await storeDetails(db, 'movie', tmdbId, data);
  return true;
}

/** The stored schedule fields for a set of TMDB series ids, keyed by id. */
async function readSeriesStatuses(db, tmdbIds) {
  if (!tmdbIds.length) return new Map();
  const placeholders = tmdbIds.map(() => '?').join(',');
  const rows = await all(
    db,
    `SELECT tmdb_id, series_status, next_air_date, last_air_date, fetched_at
       FROM title_details_cache
      WHERE media_type = 'tv' AND tmdb_id IN (${placeholders})`,
    tmdbIds
  );
  return new Map(
    rows.map((row) => [
      row.tmdb_id,
      {
        status: row.series_status,
        nextAirDate: row.next_air_date,
        lastAirDate: row.last_air_date,
        fetchedAt: row.fetched_at,
      },
    ])
  );
}

module.exports = {
  ensureTitleCacheTables,
  normalizeDetails,
  seriesFields,
  readCachedDetails,
  readCachedDetailsBulk,
  storeDetails,
  getTitleDetails,
  ensureAnalyticsDetails,
  PAYLOAD_SENTINEL_KEY,
  payloadIsCurrent,
  readSeriesStatuses,
};
