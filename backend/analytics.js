'use strict';

const { PAYLOAD_SENTINEL_KEY } = require('./titleCache');

/**
 * Turning an imported Letterboxd diary into the analytics page.
 *
 * Two rules shape this module:
 *
 * 1. **The CSVs are the source of truth.** Ratings, dates, rewatches, tags and
 *    release years all come from the files the user uploaded — never from the
 *    app's own watched list, and never from TMDB. Everything in `summary`,
 *    `rating`, `eras` and `collection` is computable the second the import lands,
 *    with no network at all.
 *
 * 2. **Genre and people are the one exception, and they are opt-in.** No
 *    Letterboxd export contains a director, a cast list or a genre — the files
 *    have five columns and none of them is that. Those sections join to
 *    `title_details_cache`, which fills in only when the user asks for it, and
 *    the payload always says how much of the history has resolved so the page
 *    can be honest about a partial answer.
 */


/** Below this, a mean is an anecdote rather than a preference. */
const MIN_FILMS_FOR_AFFINITY = 3;
const TOP_N = 12;
// Posters shown in the mosaic — a full screen of artwork without paging.
const MOSAIC_SIZE = 24;
// Genres plotted on the taste map. Beyond about this many the points crowd each
// other on a phone no matter how they are labelled.
const QUADRANT_POINTS = 10;
// Entries per lens on the overview. Three was a teaser; five is enough to
// recognise yourself in the list without turning the page into every ranking.
const HIGHLIGHT_DEPTH = 5;

function run(db, sql, params = []) {
  return new Promise((resolve, reject) =>
    db.run(sql, params, function onRun(err) { err ? reject(err) : resolve(this); })
  );
}

function all(db, sql, params = []) {
  return new Promise((resolve, reject) =>
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])))
  );
}

function mean(values) {
  if (!values.length) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function round(value, places = 2) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Group rows by a key each row can supply several of — a film has many genres,
 * many cast members — and summarise each group.
 */
function groupBy(rows, keysOf) {
  const groups = new Map();
  for (const row of rows) {
    for (const entry of keysOf(row)) {
      if (!entry) continue;
      // Two shapes go through here. A genre, a decade or a keyword is its own
      // identity, so it arrives as a string and the label is the key. A person
      // arrives as {key, label} because the two differ — see `toPeople`.
      const key = typeof entry === 'string' ? entry : entry.key;
      const label = typeof entry === 'string' ? entry : entry.label;
      if (!key) continue;
      let group = groups.get(key);
      if (!group) { group = { key, label, rows: [] }; groups.set(key, group); }
      group.rows.push(row);
    }
  }
  return groups;
}

function summarise(key, rows, label = key) {
  // Per film, not per viewing — see `ratedFilms`. A director whose one film the
  // reader has watched five times was otherwise counted as five ratings, which
  // both inflated the evidence behind their average and let one film outweigh
  // a body of work.
  const perFilm = ratedFilms(rows);
  const rated = perFilm.map((r) => r.rating);
  const crowd = perFilm.filter((r) => r.crowdRating !== null).map((r) => r.crowdRating);
  // You against the crowd, film by film, over the films that have both. The
  // difference of the two means above can compare different films (a rated
  // film with no crowd score counts in one and not the other).
  const gaps = perFilm.filter((r) => r.crowdRating !== null).map((r) => r.rating - r.crowdRating);
  const films = new Set(rows.map((r) => r.filmKey));
  return {
    name: key,
    // What to show. Equal to `name` for everything that is its own identity;
    // for a person it is the display name behind the id.
    label,
    films: films.size,
    rated: rated.length,
    meanRating: round(mean(rated)),
    crowdMean: round(mean(crowd)),
    crowdGap: round(mean(gaps)),
    crowdPaired: gaps.length,
    // Both are endorsements the star rating does not carry, and both are worth
    // ranking on: a heart is unambiguous where a 4 is not, and returning to a
    // film is the strongest signal a diary holds.
    liked: new Set(rows.filter((r) => r.isLiked).map((r) => r.filmKey)).size,
    rewatches: rows.filter((r) => r.isRewatch).length,
  };
}

/**
 * How much a small sample is pulled toward the reader's own average before it
 * is ranked on rating.
 *
 * Sorting by a raw mean is the one thing that makes a "highest rated" list
 * useless: a director with a single five-star film beats one with twenty at
 * four and a half, every time, so the top of the list is always strangers.
 * Weighting the mean by the evidence behind it fixes that without hiding
 * anything — the entry is still listed, still shows its real average, and
 * simply does not outrank a body of work on the strength of one viewing.
 *
 * At K = 4 a single 5.0 against a 3.5 average ranks as 3.8, while ten films at
 * 4.2 rank as 4.0. Raising K would bury genuinely small bodies of work; lowering
 * it lets one-offs back to the top. It is not applied to the displayed figure,
 * only to the ordering.
 */
const SHRINK_K = 4;

function shrunkMean(entry, prior) {
  if (entry.meanRating === null || prior === null) return entry.meanRating;
  return (entry.rated * entry.meanRating + SHRINK_K * prior) / (entry.rated + SHRINK_K);
}

/**
 * The orderings a lens can be read in. `films` is the default because "what do
 * I watch" is the question people arrive with; the rest exist because it is not
 * the only question, and the counts alone were hiding the answers to the others.
 *
 * `needsRating` marks the ones that are meaningless on an unrated entry — those
 * drop entries with no rating rather than sorting them as zero, which would
 * park every unrated director at the bottom of "highest rated" as though they
 * had been judged.
 */
const SORTS = {
  films:     { title: 'Most watched', of: (e) => e.films },
  rating:    { title: 'Highest rated', needsRating: true, of: (e, prior) => shrunkMean(e, prior) },
  delta:     { title: 'Above your average', needsRating: true, of: (e, prior) => shrunkMean(e, prior) - prior },
  // Where the reader and the crowd disagree. `crowdMean` has been carried on
  // every entry since the TMDB vote average was cached and has never been
  // ranked on: this is "who do I rate higher than everyone else does".
  //
  // The gap itself is what gets weighted: film by film, pulled toward how far
  // you usually sit from the crowd. Weighting your rating toward your average
  // and then subtracting the crowd's score put someone with one film the crowd
  // disliked near the top, however you rated it, ahead of a director you rate
  // well above the crowd ten films running.
  vsCrowd:   {
    title: 'Above the crowd', needsRating: true, needsCrowd: true,
    of: (e, prior, offset = 0) => (e.crowdPaired
      ? (e.crowdGap * e.crowdPaired + SHRINK_K * offset) / (e.crowdPaired + SHRINK_K)
      : null),
  },
  liked:     { title: 'Most liked', of: (e) => e.liked },
  rewatched: { title: 'Most rewatched', of: (e) => e.rewatches },
};

const DEFAULT_SORT = 'films';

/** Ties break on film count, then name, so a list never reorders at random. */
function compareBy(sort, prior, offset = 0) {
  const spec = SORTS[sort] || SORTS[DEFAULT_SORT];
  return (a, b) => {
    const av = spec.of(a, prior, offset);
    const bv = spec.of(b, prior, offset);
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    return bv - av || b.films - a.films || String(a.name).localeCompare(String(b.name));
  };
}

function rankBy(groups, minFilms = 1) {
  return [...groups.values()]
    .map((g) => summarise(g.key, g.rows, g.label))
    .filter((g) => g.films >= minFilms)
    .sort((a, b) => b.films - a.films || (b.meanRating ?? 0) - (a.meanRating ?? 0));
}

async function ensureAnalyticsTables(db) {
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS letterboxd_entries (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     INTEGER NOT NULL,
      name        TEXT    NOT NULL,
      year        INTEGER,
      -- Lowercased "name|year". Groups the viewings of one film together, and
      -- is what the TMDB resolve step is keyed on.
      film_key    TEXT    NOT NULL,
      rating      REAL,
      watched_on  TEXT,
      is_rewatch  INTEGER NOT NULL DEFAULT 0,
      tags_json   TEXT    NOT NULL DEFAULT '[]',
      uri         TEXT,
      source      TEXT,
      -- movie-550 once resolved; NULL until someone asks for genres and people.
      item_id     TEXT,
      imported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`
  );
  // Added after the table shipped. Both come out of files the import already
  // read and then dropped on the floor: whether the viewing carried a review,
  // and whether the film is in likes.csv.
  for (const [name, ddl] of [
    ['has_review', 'has_review INTEGER NOT NULL DEFAULT 0'],
    ['is_liked', 'is_liked INTEGER NOT NULL DEFAULT 0'],
  ]) {
    const columns = await all(db, 'PRAGMA table_info(letterboxd_entries)');
    if (columns.some((c) => c.name === name)) continue;
    await run(db, `ALTER TABLE letterboxd_entries ADD COLUMN ${ddl}`);
  }

  await run(db, 'CREATE INDEX IF NOT EXISTS idx_lbx_entries_user ON letterboxd_entries(user_id)');
  await run(db, 'CREATE INDEX IF NOT EXISTS idx_lbx_entries_film ON letterboxd_entries(user_id, film_key)');
  // Hide Watched asks this table "has this reader seen movie-550?" once per
  // title in a catalog page, and the diary can run to five figures. Without the
  // index each of those is a scan of the reader's whole history.
  await run(db, 'CREATE INDEX IF NOT EXISTS idx_lbx_entries_item ON letterboxd_entries(user_id, item_id)');

  // One-off repair, and it has to be genuinely one-off: clearing on every boot
  // would put the films TMDB really has nothing for back in the queue each
  // restart, so the page would keep offering a lookup that can never finish.
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS analytics_repairs (
      name       TEXT PRIMARY KEY,
      applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`
  );
  const { changes } = await run(
    db,
    "INSERT OR IGNORE INTO analytics_repairs (name) VALUES ('clear-unreliable-miss-markers')"
  );
  if (changes > 0) {
    // The empty string means "the film database has nothing under this name",
    // and a film carrying it is never searched again. It used to be written for
    // a failed request too, so one TMDB outage could retire a whole history —
    // and the page it fed would stay empty with nothing left to press. Every
    // marker written under that rule is unreliable, so they are cleared and
    // earned back a search at a time.
    await run(db, "UPDATE letterboxd_entries SET item_id = NULL WHERE item_id = ''");
  }
}

/**
 * The films saved for later. Kept in the same table under `source='watchlist'`
 * and deliberately never mixed into the watched history — the interesting thing
 * about them is precisely that they are the other list.
 */
async function readWatchlist(db, userId) {
  const rows = await all(
    db,
    `SELECT name, year, film_key, item_id FROM letterboxd_entries
      WHERE user_id = ? AND source = 'watchlist'`,
    [userId]
  );
  return rows.map((row) => ({
    name: row.name,
    year: row.year,
    filmKey: row.film_key,
    // NULL means the title search has not run yet, so this film is not on the
    // real watchlist either — the id is what puts it there. The empty string is
    // a finished search that found nothing.
    itemId: row.item_id,
  }));
}

/** Saved films still waiting on a title search, counted once per film. */
function countUnresolvedWatchlist(watchlistRows) {
  return new Set(
    watchlistRows.filter((row) => row.itemId === null || row.itemId === undefined)
      .map((row) => row.filmKey)
  ).size;
}

/**
 * Intent against history: how much of the watchlist you have since watched, and
 * how much is still queued. Both sides are matched on `film_key`, so this needs
 * no TMDB lookup at all — it is a set comparison over names and years.
 */
function buildWatchlist(watchlistRows, watchedRows) {
  const saved = new Map();
  for (const row of watchlistRows) if (!saved.has(row.filmKey)) saved.set(row.filmKey, row);
  if (!saved.size) return null;

  const watched = new Set(watchedRows.map((r) => r.filmKey));
  const seen = [...saved.keys()].filter((key) => watched.has(key));
  const waiting = [...saved.values()].filter((row) => !watched.has(row.filmKey));

  return {
    saved: saved.size,
    watched: seen.length,
    waiting: waiting.length,
    // The share of everything you meant to watch that you actually did.
    conversion: saved.size ? round((seen.length / saved.size) * 100) : null,
    // A few of the oldest still-unwatched entries, as a nudge.
    stillWaiting: waiting.slice(0, TOP_N).map((row) => ({ name: row.name, year: row.year })),
  };
}

/** A /5 crowd score from whichever source has one, or null. */
function pickCrowdRating(imdbRating, details) {
  const imdb = imdbRating === null || imdbRating === undefined ? null : Number(imdbRating);
  if (imdb !== null && Number.isFinite(imdb) && imdb > 0) return imdb / 2;
  const tmdb = details?.voteAverage;
  // TMDB reports an unrated film as 0, which is an absence, not an opinion.
  if (typeof tmdb === 'number' && Number.isFinite(tmdb) && tmdb > 0) return tmdb / 2;
  return null;
}

/**
 * Every diary row, with whatever metadata has resolved for its film.
 *
 * A LEFT JOIN, deliberately: a film whose details have never been fetched still
 * has a rating and a date, and must still count in every section that does not
 * need TMDB.
 */
/**
 * Rows that are films you have *seen*. Watchlist rows share the table but are a
 * record of intent, not history — counting them here would inflate every total
 * on the page, so they are excluded everywhere except `readWatchlist`.
 */
const WATCHED_ONLY = `(e.source IS NULL OR e.source <> 'watchlist')`;

/**
 * The parsed diary, kept between requests.
 *
 * Reading and parsing the diary is ~95% of what an analytics request costs: the
 * scan itself is cheap, but `JSON.parse` over every film's stored payload is
 * not, and it was repeated in full on every lens switch and every filter toggle
 * even though nothing about the history had changed. The aggregation on top of
 * it is a couple of dozen milliseconds, so this is the difference between a tap
 * costing hundreds of milliseconds and costing almost nothing — and because the
 * parse is synchronous, it is also the difference between one large history
 * blocking the event loop for every other user and not.
 *
 * Correctness rests on invalidation, never on expiry. An entry is dropped the
 * moment the rows behind it change, so a stale answer is not something a caller
 * can wait out — see `invalidateDiary`.
 *
 * Keyed by database first so that each connection has its own cache. Tests open
 * a fresh in-memory database per case and reuse low user ids; a cache keyed on
 * the id alone would serve one test's history to the next.
 */
const diaryCaches = new WeakMap();
/** Enough for the readers a small deployment has at once, bounded so a busy one cannot grow without limit. */
const DIARY_CACHE_LIMIT = 8;

function diaryCacheFor(db) {
  let cache = diaryCaches.get(db);
  if (!cache) { cache = new Map(); diaryCaches.set(db, cache); }
  return cache;
}

/**
 * Drop cached diaries whose underlying rows have just changed.
 *
 * With a user id, only that user's entry goes. Without one, the whole database's
 * cache is cleared — which is what a write to `title_details_cache` needs, since
 * those rows are shared and a film resolved for one user changes the answer for
 * everyone who has watched it.
 */
function invalidateDiary(db, userId = null) {
  const cache = diaryCaches.get(db);
  if (!cache) return;
  if (userId === null || userId === undefined) cache.clear();
  else cache.delete(Number(userId));
}

/**
 * A person, as something that can be counted.
 *
 * `key` is what a history is grouped and filtered on; `label` is what a reader
 * sees. They are different because a name is not an identity: TMDB carries more
 * than one actor called "Vijay", and grouping on the display string merges them
 * into one row belonging to neither. Where an id exists it decides; where it
 * does not — a payload cached before ids were kept, or a company with no id —
 * the name stands in, which is exactly the old behaviour for exactly the rows
 * that used to have it.
 *
 * Accepts both shapes so a stale payload still renders: those rows are already
 * counted as outstanding by the resolve queue, but they must not crash the page
 * in the meantime.
 */
function toPeople(list) {
  if (!Array.isArray(list)) return [];
  return list.map((entry) => (
    typeof entry === 'string'
      ? { key: `n:${entry}`, label: entry }
      : {
          key: entry?.id === null || entry?.id === undefined
            ? `n:${entry?.name || ''}`
            : `p:${entry.id}`,
          label: entry?.name || '',
        }
  )).filter((p) => p.label);
}

/**
 * How far down a film's billing an actor still counts toward their own record.
 *
 * The cache keeps twenty-five names per film so the detail sheet and the
 * person pages have a full cast to draw on. Counting all of them here put
 * bit parts on the same footing as leads: someone with a line in a dozen big
 * films you loved came out as one of your highest-rated actors, ahead of
 * people who carried the films. TMDB orders the cast by billing, so the leads
 * and the main supporting roles come first; ten covers those on an ensemble
 * film and leaves out the walk-ons below them.
 */
const CAST_BILLING_DEPTH = 10;

/** Character credits TMDB marks as uncredited: cameos and extras. */
const UNCREDITED = /\buncredited\b/i;

/**
 * The part of a cast list that counts toward the Cast lens, its filter and
 * every insight built on actors: the top of the billing, minus uncredited
 * appearances wherever they sit in it.
 */
function billedCast(list) {
  if (!Array.isArray(list)) return [];
  return list
    .slice(0, CAST_BILLING_DEPTH)
    .filter((person) => !(person && typeof person === 'object' && UNCREDITED.test(person.character || '')));
}

function mapDiaryRows(rows) {
  // Every viewing of a film carries the same payload, so parse it once and let
  // the rewatches share the result. This saves the repeated parse and, because
  // the arrays inside are shared rather than copied, most of the memory the
  // cache above would otherwise hold.
  const detailsByItem = new Map();
  const parseDetails = (itemId, json) => {
    if (!json) return null;
    if (detailsByItem.has(itemId)) return detailsByItem.get(itemId);
    let parsed = null;
    try { parsed = JSON.parse(json); } catch { /* ignore */ }
    // Derived once per film for the same reason: `cast` is the largest array in
    // the payload and every section that reads it wants the same shape. Only
    // the billed roles count — see `billedCast`.
    if (parsed) parsed.castPeople = toPeople(billedCast(parsed.cast));
    detailsByItem.set(itemId, parsed);
    return parsed;
  };

  return rows.map((row) => {
    const details = parseDetails(row.item_id, row.payload_json);
    let tags = [];
    try { tags = JSON.parse(row.tags_json || '[]'); } catch { /* ignore */ }
    return {
      name: row.name,
      year: row.year,
      filmKey: row.film_key,
      rating: row.rating === null || row.rating === undefined ? null : Number(row.rating),
      watchedOn: row.watched_on,
      isRewatch: Boolean(row.is_rewatch),
      // Both from the export, both previously dropped on import.
      hasReview: Boolean(row.has_review),
      isLiked: Boolean(row.is_liked),
      tags,
      // Not `|| null`: the empty string is the marker for a film the database
      // has nothing for, and coalescing it away would hide those films back
      // into the pending count the lookup has already finished with.
      itemId: row.item_id === null || row.item_id === undefined ? null : String(row.item_id),
      // Resolved means "carries what this page reads", not merely "has a cached
      // row". A payload written before the crew and keyword fields existed
      // would otherwise report the history as fully looked up while half the
      // lenses sat empty and the button that would fill them was hidden. The
      // resolve queue tests for the same key, so the two agree on what is left
      // to do.
      resolved: Boolean(details) && PAYLOAD_SENTINEL_KEY in details,
      genres: details?.genres || [],
      directors: toPeople(details?.directors),
      cast: details?.castPeople || [],
      runtime: details?.runtime || null,
      language: row.original_language || null,
      // Stored for every resolved film and, until now, read by nothing.
      countries: details?.productionCountries || [],
      posterUrl: details?.posterUrl || null,
      // All of these ride in on responses the app was already making and used
      // to be thrown away with the rest of the payload.
      writers: toPeople(details?.writers),
      cinematographers: toPeople(details?.cinematographers),
      composers: toPeople(details?.composers),
      studios: toPeople(details?.studios),
      keywords: details?.keywords || [],
      certification: details?.certification || null,
      collection: details?.collection || null,
      voteCount: typeof details?.voteCount === 'number' ? details.voteCount : null,
      budget: typeof details?.budget === 'number' ? details.budget : null,
      revenue: typeof details?.revenue === 'number' ? details.revenue : null,
      releaseDate: details?.releaseDate || null,
      // The audience score, rebased from /10 to the same 5-star scale the user's
      // own ratings use, so "you versus the crowd" subtracts like for like.
      // IMDb's is preferred where the catalog happens to have fetched it;
      // otherwise TMDB's, which arrives free with the details every looked-up
      // film already needs. Without the fallback the whole comparison — the
      // offset, the per-person deltas, the biggest disagreements — stays empty
      // for an imported history, since nothing fetches IMDb scores for it.
      crowdRating: pickCrowdRating(row.crowd_rating, details),
    };
  });
}

async function readDiary(db, userId) {
  const cache = diaryCacheFor(db);
  const key = Number(userId);
  if (cache.has(key)) {
    const rows = cache.get(key);
    // Re-inserting moves the entry to the end, so the eviction below drops the
    // reader who has been away longest rather than an active one.
    cache.delete(key);
    cache.set(key, rows);
    return rows;
  }

  const rows = mapDiaryRows(await all(
    db,
    `SELECT e.name, e.year, e.film_key, e.rating, e.watched_on, e.is_rewatch,
            e.tags_json, e.item_id, e.has_review, e.is_liked,
            d.payload_json, d.original_language,
            tr.rating_imdb_num AS crowd_rating
       FROM letterboxd_entries e
       -- Matched on the id column rather than on a string built from it. The
       -- concatenated form ('movie-' || d.tmdb_id) is not something an index
       -- can answer, so SQLite could only narrow to media_type and then scan
       -- every cached film for each diary row in turn — the join was quadratic
       -- in the size of the history, which is why a large one fell off a cliff
       -- rather than simply taking proportionally longer. Comparing the integer
       -- lets it seek straight down the primary key. The LIKE guard carries the
       -- other half of the old condition: without it a 'tv-3' row would take
       -- the substring '3' and match the film with tmdb_id 3.
       LEFT JOIN title_details_cache d
              ON d.media_type = 'movie'
             AND e.item_id LIKE 'movie-%'
             AND d.tmdb_id = CAST(SUBSTR(e.item_id, 7) AS INTEGER)
       LEFT JOIN title_ratings tr ON tr.imdb_id = d.imdb_id
      WHERE e.user_id = ? AND ${WATCHED_ONLY}`,
    [userId]
  ));

  cache.set(key, rows);
  while (cache.size > DIARY_CACHE_LIMIT) cache.delete(cache.keys().next().value);
  // Callers only ever read these rows, and every sort in this module runs on a
  // derived array, so one parse can be handed to every reader of it.
  return rows;
}
/**
 * One row per film, so a rewatch cannot vote twice.
 *
 * Every mean on this page used to be taken over *viewings*. A film logged three
 * times contributed its rating three times, so the reader's own average was
 * pulled toward whatever they rewatch — which is, by definition, what they like
 * best. The headline said "your mean rating" and meant "your mean rating,
 * weighted by how often you go back to something".
 *
 * Where a film carries several ratings (a diary entry and a rewatch scored
 * differently) they are averaged into one, so the film speaks once.
 *
 * Runtime deliberately stays per viewing: "time in the dark" is time spent, and
 * watching a film three times is three times the hours.
 */
function ratedFilms(rows) {
  const byFilm = new Map();
  for (const row of rows) {
    if (row.rating === null) continue;
    const existing = byFilm.get(row.filmKey);
    // The most recent scoring wins, which is what a rating *is* on Letterboxd:
    // one number per film, the reader's current opinion, revised in place.
    //
    // Averaging the log entries instead would have been worse than the bug it
    // replaced: a 4.5 and a later 5 average to 4.75, which is not a value the
    // half-star scale can hold, so the film would drop out of the rating
    // histogram altogether. Undated rows keep the last one seen, which is
    // import order — the rows arrive oldest first.
    if (!existing || (row.watchedOn || '') >= (existing.watchedOn || '')) {
      byFilm.set(row.filmKey, row);
    }
  }
  return [...byFilm.values()];
}

function buildSummary(rows) {
  const films = new Set(rows.map((r) => r.filmKey));
  const rated = ratedFilms(rows);
  const dated = rows.filter((r) => r.watchedOn).map((r) => r.watchedOn).sort();
  const runtimes = rows.filter((r) => r.runtime).map((r) => r.runtime);
  const paired = rated.filter((r) => r.crowdRating !== null);
  const userMean = mean(rated.map((r) => r.rating));
  const crowdMean = mean(paired.map((r) => r.crowdRating));

  return {
    films: films.size,
    viewings: rows.length,
    // Films you have rated, not ratings you have given.
    rated: rated.length,
    meanRating: round(userMean),
    // Only over the films where both exist — otherwise the two means describe
    // different collections and the difference between them means nothing.
    crowdMean: round(crowdMean),
    tasteOffset: round(mean(paired.map((r) => r.rating - r.crowdRating))),
    comparedOn: paired.length,
    runtimeMinutes: runtimes.reduce((sum, r) => sum + r, 0),
    runtimeKnownFor: runtimes.length,
    firstWatched: dated[0] || null,
    lastWatched: dated[dated.length - 1] || null,
  };
}

function buildRating(rows) {
  // The histogram's buckets are labelled `films` and used to count viewings, so
  // a film rated on two separate log entries stood in two columns at once and
  // the bars added up to more films than the reader owns.
  const rated = ratedFilms(rows);
  const buckets = [];
  for (let star = 0.5; star <= 5.0001; star += 0.5) {
    const value = round(star, 1);
    buckets.push({ rating: value, films: rated.filter((r) => r.rating === value).length });
  }

  const byYear = [...groupBy(rated.filter((r) => r.watchedOn), (r) => [r.watchedOn.slice(0, 4)]).values()]
    .map((g) => ({ year: g.key, films: g.rows.length, meanRating: round(mean(g.rows.map((r) => r.rating))) }))
    .sort((a, b) => a.year.localeCompare(b.year));

  const paired = rated.filter((r) => r.crowdRating !== null);
  const deltas = paired
    .map((r) => ({ name: r.name, year: r.year, rating: round(r.rating), crowd: round(r.crowdRating), delta: round(r.rating - r.crowdRating) }))
    .sort((a, b) => b.delta - a.delta || String(a.name).localeCompare(String(b.name)));

  return {
    histogram: buckets,
    mode: buckets.reduce((best, b) => (b.films > (best?.films ?? -1) ? b : best), null),
    byYear,
    hottestTakes: { above: deltas.slice(0, 5), below: deltas.slice(-5).reverse() },
    // Sorted. This was `filter(...).slice(0, TOP_N)` over the raw rows, which
    // is not "your highest rated" but "the first twelve rows at 4.5 or above,
    // in whatever order the database returned them" — and a film logged twice
    // appeared twice. Per film, highest first, ties broken by name so the list
    // is the same on every load.
    highest: rated
      .filter((r) => r.rating >= 4.5)
      .sort((a, b) => b.rating - a.rating || String(a.name).localeCompare(String(b.name)))
      .slice(0, TOP_N)
      .map((r) => ({ name: r.name, year: r.year, rating: round(r.rating) })),
  };
}

function buildEras(rows) {
  const withYear = rows.filter((r) => r.year);
  const decades = [...groupBy(withYear, (r) => [`${Math.floor(r.year / 10) * 10}s`]).values()]
    .map((g) => ({
      decade: g.key,
      films: new Set(g.rows.map((r) => r.filmKey)).size,
      meanRating: round(mean(g.rows.filter((r) => r.rating !== null).map((r) => r.rating))),
    }))
    .sort((a, b) => a.decade.localeCompare(b.decade));

  const lags = rows
    .filter((r) => r.year && r.watchedOn)
    .map((r) => parseInt(r.watchedOn.slice(0, 4), 10) - r.year)
    .filter((lag) => lag >= 0);

  const languages = [...groupBy(rows.filter((r) => r.language), (r) => [r.language]).values()]
    .map((g) => ({
      code: g.key,
      films: new Set(g.rows.map((r) => r.filmKey)).size,
      meanRating: round(mean(g.rows.filter((r) => r.rating !== null).map((r) => r.rating))),
    }))
    .sort((a, b) => b.films - a.films)
    .slice(0, TOP_N);

  return { decades, lagYearsMedian: round(median(lags), 1), lagSample: lags.length, languages };
}

/**
 * The two things worth keeping that need no watch date.
 *
 * There used to be a habits section here — films per month, a weekday chart, a
 * calendar heatmap, longest streak, busiest day. It is gone, for two reasons
 * that point the same way.
 *
 * The first is that nobody asked for it: the questions this page exists to
 * answer are which genres, directors and actors turn up in a history and how
 * they were rated, and "films watched in a day" is not one of them.
 *
 * The second is that it could not have been honest anyway. Letterboxd records a
 * watch date only on films logged to a diary or reviewed — on a real 1,782-film
 * export, 47 of them. Everything else carries the date the row was *entered*,
 * and a bulk rating session puts 161 films on one day. A busiest-day stat built
 * on that reads "161 films on 13 February", which is a data-entry session
 * described as a viewing.
 *
 * Rewatch counts went the same way at first, and for the first reason rather
 * than the second: they were reportable, just not wanted. That has since
 * changed — they are counted per entry and a lens can be ordered by them,
 * because returning to a film is the strongest endorsement a diary holds and
 * the star rating does not carry it.
 *
 * What stays out is any headline built on the flag. "You rewatch 12% of what
 * you see" is a claim about the reader, and it would be measured against a
 * history where most films were never logged to a diary at all — the same
 * unreliability that keeps the watch dates out. A per-entry count behind an
 * ordering claims nothing it cannot show.
 *
 * Tags survive because they need no date and answer a question about the films
 * themselves.
 */
function buildCollection(rows) {
  const tagCounts = new Map();
  for (const row of rows) for (const tag of row.tags) tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);

  return {
    topTags: [...tagCounts.entries()].map(([tag, films]) => ({ tag, films }))
      .sort((a, b) => b.films - a.films).slice(0, TOP_N),
  };
}


/**
 * Human names for the language codes TMDB returns. Only the ones a film history
 * actually turns up; anything else falls back to the uppercased code, which is
 * still a usable label.
 */
const LANGUAGE_NAMES = {
  en: 'English', fr: 'French', es: 'Spanish', de: 'German', it: 'Italian',
  ja: 'Japanese', ko: 'Korean', zh: 'Chinese', cn: 'Chinese', hi: 'Hindi',
  ru: 'Russian', pt: 'Portuguese', sv: 'Swedish', da: 'Danish', no: 'Norwegian',
  nn: 'Norwegian', fi: 'Finnish', nl: 'Dutch', pl: 'Polish', cs: 'Czech',
  hu: 'Hungarian', el: 'Greek', tr: 'Turkish', fa: 'Persian', ar: 'Arabic',
  he: 'Hebrew', th: 'Thai', vi: 'Vietnamese', id: 'Indonesian', ta: 'Tamil',
  te: 'Telugu', ml: 'Malayalam', bn: 'Bengali', mr: 'Marathi', pa: 'Punjabi',
  ro: 'Romanian', uk: 'Ukrainian', sr: 'Serbian', hr: 'Croatian', bg: 'Bulgarian',
  is: 'Icelandic', et: 'Estonian', lv: 'Latvian', lt: 'Lithuanian', ka: 'Georgian',
  eu: 'Basque', ca: 'Catalan', gl: 'Galician', af: 'Afrikaans', sw: 'Swahili',
  tl: 'Tagalog', ms: 'Malay', ur: 'Urdu', xx: 'No dialogue',
};

const languageName = (code) => LANGUAGE_NAMES[String(code).toLowerCase()] || String(code).toUpperCase();

const decadeOf = (year) => (year ? `${Math.floor(year / 10) * 10}s` : null);

/**
 * The lenses the page can be pointed at.
 *
 * The old page was one long scroll of every section at once, which meant the
 * reader did the filtering by thumb. A dimension names one question — who
 * directed these, what language were they in — and the payload answers only
 * that, so each view is short enough to read.
 *
 * `keysOf` is what makes a dimension rankable: a film belongs to several genres
 * and many cast members, so the same grouping machinery serves all of them.
 */
const DIMENSIONS = {
  overview:  { title: 'Overview' },
  ratings:   { title: 'Ratings' },
  directors: {
    title: 'Directors', unit: 'director', filterKey: 'director',
    keysOf: (r) => r.directors, needsResolved: true,
  },
  cast: {
    title: 'Cast', unit: 'actor', filterKey: 'actor',
    keysOf: (r) => r.cast, needsResolved: true,
  },
  genres: {
    title: 'Genres', unit: 'genre', filterKey: 'genre',
    keysOf: (r) => r.genres, needsResolved: true,
  },
  languages: {
    title: 'Languages', unit: 'language', filterKey: 'language',
    keysOf: (r) => [r.language], label: languageName, needsResolved: true,
  },
  countries: {
    title: 'Countries', unit: 'country', filterKey: 'country',
    keysOf: (r) => r.countries, needsResolved: true,
  },
  decades: {
    title: 'Decades', unit: 'decade', filterKey: 'decade',
    keysOf: (r) => [decadeOf(r.year)],
  },
  tags: {
    title: 'Tags', unit: 'tag', filterKey: 'tag',
    keysOf: (r) => r.tags,
  },

  // ── Lenses on crew and description the app was already fetching ───────────

  writers: {
    title: 'Writers', unit: 'writer', filterKey: 'writer',
    keysOf: (r) => r.writers, needsResolved: true,
  },
  cinematographers: {
    title: 'Cinematography', unit: 'cinematographer', filterKey: 'cinematographer',
    keysOf: (r) => r.cinematographers, needsResolved: true,
  },
  composers: {
    title: 'Composers', unit: 'composer', filterKey: 'composer',
    keysOf: (r) => r.composers, needsResolved: true,
  },
  studios: {
    title: 'Studios', unit: 'studio', filterKey: 'studio',
    keysOf: (r) => r.studios, needsResolved: true,
  },
  // What the films are *about*, where genre only says what shelf they sit on.
  keywords: {
    title: 'Themes', unit: 'theme', filterKey: 'keyword',
    keysOf: (r) => r.keywords, needsResolved: true,
  },
};

const DEFAULT_DIMENSION = 'overview';

/** How deep a focused dimension goes. Far longer than the old top-12 teaser. */
const DIMENSION_DEPTH = 60;

function matchesPerson(list, value) {
  return (list || []).some((p) => p.key === value || p.label === value);
}

/** The filters, and how each one tests a single diary row. */
const FILTERS = {
  language: (row, value) => row.language === value,
  genre:    (row, value) => row.genres.includes(value),
  country:  (row, value) => row.countries.includes(value),
  // Matches the identity key the app sends, and still matches a plain name so a
  // hand-written query or a bookmark from before ids existed keeps working. The
  // name path carries the old ambiguity — two people called Vijay both match —
  // which is precisely why the app sends the key.
  director: (row, value) => matchesPerson(row.directors, value),
  actor:    (row, value) => matchesPerson(row.cast, value),
  tag:      (row, value) => row.tags.includes(value),
  decade:   (row, value) => decadeOf(row.year) === value,
  yearMin:  (row, value) => row.year !== null && row.year >= value,
  yearMax:  (row, value) => row.year !== null && row.year <= value,
  ratingMin:(row, value) => row.rating !== null && row.rating >= value,
  ratingMax:(row, value) => row.rating !== null && row.rating <= value,
  // "Only the ones I scored" and its complement, which is a genuinely different
  // question on an export where a third of the history is unrated.
  rated:    (row, value) => (value === 'no' ? row.rating === null : row.rating !== null),
  writer:   (row, value) => matchesPerson(row.writers, value),
  cinematographer: (row, value) => matchesPerson(row.cinematographers, value),
  composer: (row, value) => matchesPerson(row.composers, value),
  studio:   (row, value) => matchesPerson(row.studios, value),
  keyword:  (row, value) => row.keywords.includes(value),
  certification: (row, value) => row.certification === value,
  // The two flags the export carries and nothing used to read.
  liked:    (row, value) => (value === 'no' ? !row.isLiked : row.isLiked),
  reviewed: (row, value) => (value === 'no' ? !row.hasReview : row.hasReview),
};

const NUMERIC_FILTERS = new Set(['yearMin', 'yearMax', 'ratingMin', 'ratingMax']);

/**
 * Read filters out of a query string, keeping only the ones that were actually
 * given. An unknown key or an unparseable number is dropped rather than
 * rejected: a stale bookmark should still return a page.
 */
function parseFilters(query = {}) {
  const applied = {};
  for (const key of Object.keys(FILTERS)) {
    const raw = query[key];
    if (raw === undefined || raw === null || raw === '') continue;
    if (NUMERIC_FILTERS.has(key)) {
      const num = Number(raw);
      if (Number.isFinite(num)) applied[key] = num;
    } else if (key === 'rated') {
      const v = String(raw).toLowerCase();
      if (v === 'yes' || v === 'no') applied[key] = v;
    } else {
      applied[key] = String(raw);
    }
  }
  return applied;
}

/**
 * A filter, described the way a removable chip should read it.
 *
 * The client gets a label rather than the raw value, because `ja` and `3` are
 * not chip text — and the mapping from code to name already lives here.
 */
function describeFilter(key, value) {
  switch (key) {
    case 'language': return languageName(value);
    case 'ratingMin': return `${value}\u2605 and up`;
    case 'ratingMax': return `up to ${value}\u2605`;
    case 'yearMin': return `${value} and later`;
    case 'yearMax': return `${value} and earlier`;
    case 'rated': return value === 'no' ? 'Unrated only' : 'Rated only';
    case 'liked': return value === 'no' ? 'Not liked' : 'Liked only';
    case 'reviewed': return value === 'no' ? 'Not reviewed' : 'Reviewed only';
    case 'certification': return `Rated ${value}`;
    default: return String(value);
  }
}

/** Applied filters as an ordered, labelled list the client can render directly. */
/** Key and label out of either shape — a bare string, or a person. */
function entryKey(entry) { return typeof entry === 'string' ? entry : entry?.key; }
function entryLabel(entry) { return typeof entry === 'string' ? entry : entry?.label; }

/**
 * The display name behind a filter value.
 *
 * A person filter carries an id, so the chip cannot be labelled from the value
 * alone the way a genre can — the name has to come back out of the history. The
 * first row carrying that key has it.
 */
function labelForValue(rows, filterKey, value) {
  const spec = Object.entries(DIMENSIONS).find(([, d]) => d.filterKey === filterKey);
  const keysOf = spec?.[1]?.keysOf;
  if (!keysOf) return null;
  for (const row of rows) {
    for (const entry of keysOf(row)) {
      // Only people need looking up. A genre or a decade *is* its own label, and
      // a language is relabelled by `describeFilter` — answering for those here
      // would hand back the raw code and undo it.
      if (typeof entry !== 'string' && entryKey(entry) === value) return entryLabel(entry);
    }
  }
  return null;
}

function describeApplied(applied, rows = []) {
  return Object.keys(FILTERS)
    .filter((key) => applied[key] !== undefined)
    .map((key) => ({
      key,
      value: String(applied[key]),
      label: labelForValue(rows, key, applied[key]) || describeFilter(key, applied[key]),
    }));
}

/** Rows matching every applied filter. `skip` leaves one filter out. */
function applyFilters(rows, applied, skip = null) {
  const keys = Object.keys(applied).filter((k) => k !== skip);
  if (!keys.length) return rows;
  return rows.filter((row) => keys.every((key) => FILTERS[key](row, applied[key])));
}

function countFilms(rows) {
  return new Set(rows.map((r) => r.filmKey)).size;
}

/**
 * The option lists behind the filter controls.
 *
 * Each facet is counted against every filter *except its own*, which is what
 * makes a multi-select feel right: having picked English, the language list
 * still shows what switching to Japanese would give you, while the genre list
 * narrows to what English films offer.
 */
function buildFacets(rows, applied) {
  const facet = (key, keysOf, label) => {
    const scoped = applyFilters(rows, applied, key);
    const counts = new Map();
    const labels = new Map();
    for (const row of scoped) {
      for (const entry of keysOf(row)) {
        const value = entryKey(entry);
        if (!value) continue;
        if (!labels.has(value)) labels.set(value, entryLabel(entry));
        let films = counts.get(value);
        if (!films) { films = new Set(); counts.set(value, films); }
        films.add(row.filmKey);
      }
    }
    const list = [...counts.entries()]
      .map(([value, films]) => ({
        value,
        label: label ? label(value) : (labels.get(value) ?? value),
        films: films.size,
      }))
      .sort((a, b) => b.films - a.films || String(a.label).localeCompare(String(b.label)));
    // A value the user has already picked stays listed even when the other
    // filters have counted it down to nothing, or it could never be cleared.
    if (applied[key] !== undefined && !list.some((o) => o.value === applied[key])) {
      list.unshift({
        value: applied[key],
        label: label ? label(applied[key]) : (labels.get(applied[key]) ?? applied[key]),
        films: 0,
      });
    }
    return list;
  };

  return {
    languages: facet('language', (r) => [r.language], languageName),
    genres:    facet('genre',    (r) => r.genres),
    countries: facet('country',  (r) => r.countries).slice(0, DIMENSION_DEPTH),
    decades:   facet('decade',   (r) => [decadeOf(r.year)]).sort((a, b) => a.value.localeCompare(b.value)),
    directors: facet('director', (r) => r.directors).slice(0, DIMENSION_DEPTH),
    cast:      facet('actor',    (r) => r.cast).slice(0, DIMENSION_DEPTH),
    tags:      facet('tag',      (r) => r.tags).slice(0, DIMENSION_DEPTH),
    writers:   facet('writer',   (r) => r.writers).slice(0, DIMENSION_DEPTH),
    cinematographers: facet('cinematographer', (r) => r.cinematographers).slice(0, DIMENSION_DEPTH),
    composers: facet('composer', (r) => r.composers).slice(0, DIMENSION_DEPTH),
    studios:   facet('studio',   (r) => r.studios).slice(0, DIMENSION_DEPTH),
    keywords:  facet('keyword',  (r) => r.keywords).slice(0, DIMENSION_DEPTH),
    certifications: facet('certification', (r) => [r.certification]),
  };
}

/**
 * One dimension, ranked — the list the focused view is built around.
 *
 * Every entry carries both halves of the question: how much of the history it
 * accounts for, and how it was rated against the reader's own average. `best`
 * and `worst` come off the same ranking so the two ends are measured alike.
 */
function buildBreakdown(dimension, rows, overallMean, sort = DEFAULT_SORT, minFilms = 1) {
  const spec = DIMENSIONS[dimension];
  if (!spec || !spec.keysOf) return null;

  const sortId = SORTS[sort] ? sort : DEFAULT_SORT;
  const sortSpec = SORTS[sortId];

  const pool = spec.needsResolved ? rows.filter((r) => r.resolved) : rows;
  // How far you usually sit from the crowd, over the same rows: what a small
  // sample's gap is pulled toward in the "Above the crowd" ordering.
  const offset = mean(ratedFilms(rows).filter((r) => r.crowdRating !== null).map((r) => r.rating - r.crowdRating)) ?? 0;
  const ranked = rankBy(groupBy(pool, spec.keysOf)).map((entry) => ({
    ...entry,
    // The lens may relabel (a language code becomes "Japanese"); otherwise the
    // group's own label, which for a person is their name rather than their id.
    label: spec.label ? spec.label(entry.name) : entry.label,
    delta: entry.meanRating !== null && overallMean !== null
      ? round(entry.meanRating - overallMean)
      : null,
    // What the reader sees against the crowd, rounded for display. The ordering
    // uses the weighted figure; this is the plain difference.
    crowdDelta: entry.crowdPaired ? entry.crowdGap : null,
  }));

  // A rating sort drops the unrated rather than ordering them as zero: an
  // unrated director has not been judged badly, they have not been judged.
  // Every sort honours the floor, so "highest rated" over three films and over
  // ten are both reachable and neither is the only option.
  const eligible = ranked.filter((e) => {
    if (e.films < minFilms) return false;
    if (sortSpec.needsRating && e.meanRating === null) return false;
    if (sortSpec.needsCrowd && !e.crowdPaired) return false;
    return true;
  });
  const entries = [...eligible].sort(compareBy(sortId, overallMean, offset));

  // Ordered on the weighted difference, like "Highest rated": on the plain one,
  // three films at five stars outranked fifteen at 4.6. The shown figure is
  // still the plain difference.
  const weightedDelta = (e) => shrunkMean(e, overallMean) - overallMean;
  const byDelta = ranked
    .filter((e) => e.delta !== null && e.films >= MIN_FILMS_FOR_AFFINITY)
    .sort((a, b) => weightedDelta(b) - weightedDelta(a) || b.films - a.films);

  return {
    id: dimension,
    title: spec.title,
    unit: spec.unit,
    // The filter key tapping an entry should set, so the client needs no map
    // of its own and drill-down is just "add a filter".
    filterKey: spec.filterKey || null,
    total: ranked.length,
    // What the ordering currently is, what it could be, and how many entries
    // the floor removed — so the page can say why a name is missing rather
    // than leaving the reader to wonder.
    sort: sortId,
    sorts: Object.entries(SORTS).map(([id, s]) => ({ id, title: s.title })),
    minFilms,
    hidden: ranked.length - eligible.length,
    entries: entries.slice(0, DIMENSION_DEPTH),
    best: byDelta.slice(0, TOP_N),
    worst: byDelta.slice(-TOP_N).reverse(),
    // Only meaningful where the dimension needs TMDB — say so rather than
    // showing an empty list and letting the reader guess why.
    needsLookup: Boolean(spec.needsResolved),
  };
}

/**
 * Genres placed on two axes: how often you watch one against how highly you
 * rate it. The medians travel with the points so the client can draw the
 * crosshair — the four corners are the whole idea, and they only mean anything
 * relative to the rest of *this* history, never an absolute scale.
 */
function buildQuadrant(rows) {
  const resolved = rows.filter((r) => r.resolved);
  const points = rankBy(groupBy(resolved, (r) => r.genres))
    .filter((entry) => entry.meanRating !== null && entry.films >= MIN_FILMS_FOR_AFFINITY)
    .map((entry) => ({ name: entry.name, films: entry.films, meanRating: entry.meanRating }))
    // Capped. TMDB carries nineteen film genres and a broad history qualifies
    // under most of them, which put nineteen points and nineteen labels into a
    // chart a couple of hundred points tall — unreadable, and the tail of it
    // was the genres the reader has seen three films of. `rankBy` has already
    // sorted by how much of the history each accounts for, so this keeps the
    // ones the map is actually about.
    .slice(0, QUADRANT_POINTS);
  if (points.length < 3) return null;

  return {
    points,
    filmsMedian: round(median(points.map((p) => p.films))),
    ratingMedian: round(median(points.map((p) => p.meanRating))),
  };
}

/**
 * Your best-rated films, with the artwork. Analytics is the only screen in a
 * film app with no film on it; these are the posters that fix that.
 */
function buildMosaic(rows) {
  const byFilm = new Map();
  for (const row of rows) {
    if (!row.posterUrl || row.rating === null) continue;
    const existing = byFilm.get(row.filmKey);
    if (!existing || row.rating > existing.rating) {
      byFilm.set(row.filmKey, {
        name: row.name, year: row.year, rating: row.rating, posterUrl: row.posterUrl,
      });
    }
  }
  return [...byFilm.values()]
    .sort((a, b) => b.rating - a.rating || a.name.localeCompare(b.name))
    .slice(0, MOSAIC_SIZE);
}

/**
 * The things a diary can say about you once the film database is joined to it,
 * none of which the export contains on its own.
 *
 * This is what took the poster wall's place on the overview. A grid of the
 * artwork you rated highest looked well but answered nothing — it was a list of
 * favourites, which the diary already knew, arranged prettily. Each block below
 * is a distribution instead, and each one comes from a field that was already
 * being fetched and thrown away.
 *
 * Every block returns null rather than an empty shell when the history has
 * nothing to say on it, so a page with an unresolved library shows fewer
 * sections rather than a screenful of zeroes.
 */
function buildProfile(rows) {
  // One row per film. A rewatch should not count its budget twice.
  const films = new Map();
  for (const row of rows) if (!films.has(row.filmKey)) films.set(row.filmKey, row);
  const unique = [...films.values()];
  if (!unique.length) return null;

  /** Films per bucket, with the mean rating of each, dropping empty buckets. */
  const distribution = (values, buckets, valueOf) => {
    const counted = buckets.map((bucket) => ({ ...bucket, films: 0, ratings: [] }));
    let placed = 0;
    for (const row of values) {
      const value = valueOf(row);
      if (value === null || value === undefined) continue;
      const bucket = counted.find((b) => value >= b.min && (b.max === null || value < b.max));
      if (!bucket) continue;
      bucket.films += 1;
      if (row.rating !== null) bucket.ratings.push(row.rating);
      placed += 1;
    }
    if (!placed) return null;
    return {
      covered: placed,
      buckets: counted
        .filter((b) => b.films > 0)
        .map((b) => ({ label: b.label, films: b.films, meanRating: round(mean(b.ratings)) })),
    };
  };

  // How widely seen the films are, by the number of people who have scored them
  // on TMDB. Not a measure of quality — of reach. It is the only thing here
  // that can say whether someone watches what everyone watches, and for a
  // Letterboxd user that is usually the more interesting question.
  const reach = distribution(unique, [
    { label: 'Barely seen',  min: 0,     max: 250 },
    { label: 'Under the radar', min: 250, max: 2000 },
    { label: 'Well known',   min: 2000,  max: 10000 },
    { label: 'Everyone has seen it', min: 10000, max: null },
  ], (r) => r.voteCount);

  // What a film cost to make, which separates a festival film from a franchise
  // one far more cleanly than genre does.
  const scale = distribution(unique, [
    { label: 'Under $1M',  min: 0,          max: 1e6 },
    { label: '$1-10M',     min: 1e6,        max: 1e7 },
    { label: '$10-50M',    min: 1e7,        max: 5e7 },
    { label: '$50-100M',   min: 5e7,        max: 1e8 },
    { label: 'Over $100M', min: 1e8,        max: null },
  ], (r) => r.budget);

  // The US certificate, in the order a cinema would list them rather than
  // alphabetically.
  const CERT_ORDER = ['G', 'PG', 'PG-13', 'R', 'NC-17', 'NR'];
  const certCounts = new Map();
  const certRatings = new Map();
  for (const row of unique) {
    if (!row.certification) continue;
    certCounts.set(row.certification, (certCounts.get(row.certification) || 0) + 1);
    if (row.rating !== null) {
      certRatings.set(row.certification, [...(certRatings.get(row.certification) || []), row.rating]);
    }
  }
  const certifications = certCounts.size
    ? [...certCounts.entries()]
        .map(([label, filmCount]) => ({
          label, films: filmCount, meanRating: round(mean(certRatings.get(label) || [])),
        }))
        .sort((a, b) => {
          const ai = CERT_ORDER.indexOf(a.label);
          const bi = CERT_ORDER.indexOf(b.label);
          return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
        })
    : null;

  // How much of the history is franchise films — anything TMDB files under a
  // collection.
  const inCollection = unique.filter((r) => r.collection).length;
  const resolvedFilms = unique.filter((r) => r.resolved).length;
  const franchise = resolvedFilms
    ? {
        films: inCollection,
        resolved: resolvedFilms,
        share: round((inCollection / resolvedFilms) * 100),
      }
    : null;

  // The two columns the export carries that nothing used to read. Free of any
  // lookup: these come straight out of the CSVs.
  const liked = unique.filter((r) => r.isLiked).length;
  const reviewed = unique.filter((r) => r.hasReview).length;
  const engagement = liked || reviewed
    ? {
        films: unique.length,
        liked,
        reviewed,
        // A film can be liked without being scored, which is its own signal.
        likedUnrated: unique.filter((r) => r.isLiked && r.rating === null).length,
      }
    : null;

  if (!reach && !scale && !certifications && !franchise && !engagement) return null;
  return { reach, scale, certifications, franchise, engagement };
}

// ── Insights: the overview's answers ────────────────────────────────────────
//
// Everything above ranks one lens at a time and leaves the reader to draw the
// conclusion. The blocks below draw it: which genres you rate above your own
// average, where you part company with the crowd, who never lets you down,
// what on your watchlist fits, and so on. Each one is computed over the same
// filtered rows as the rest of the page, and each returns null rather than an
// empty shell when the history is too thin to say anything — a short honest
// page beats a long one full of anecdotes.

/** Rated films the taste model needs before its guesses mean anything. */
const MIN_FILMS_FOR_MODEL = 20;
/** Actors counted as leads when guessing a rating: the top of the billing. */
const LEAD_BILLING = 5;
/** Watchlist films returned as picks. */
const PICKS_DEPTH = 12;
/** How far apart two averages must be before a line says they differ. */
const MEANINGFUL_GAP = 0.15;

/** Sample standard deviation, or null below two values. */
function stdev(values) {
  if (values.length < 2) return null;
  const m = mean(values);
  return Math.sqrt(values.reduce((sum, v) => sum + (v - m) ** 2, 0) / (values.length - 1));
}

/** A share as a whole-number percentage. */
const percent = (part, whole) => (whole ? Math.round((part / whole) * 100) : null);

/**
 * A mean pulled toward `prior` by the same evidence weighting the lens sorts
 * use (`SHRINK_K`), so three films at 5 do not outrank thirty at 4.5.
 */
const shrinkToward = (sum, n, prior) => (sum + SHRINK_K * prior) / (n + SHRINK_K);

const starText = (value) => `${value.toFixed(1)}★`;
const gapText = (value) => `${Math.abs(value).toFixed(1)}★`;

/** One {key, label} per distinct key: a film lists a genre or person once. */
function distinct(entries) {
  const seen = new Set();
  const out = [];
  for (const entry of entries || []) {
    const key = entryKey(entry);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, label: entryLabel(entry) || key });
  }
  return out;
}

/** Accumulate `value` (and the film's rating) under every key a film carries. */
function tally(map, entries, value, rating) {
  tallyDistinct(map, distinct(entries), value, rating);
}

/** `tally` for keys already made distinct. */
function tallyDistinct(map, keys, value, rating) {
  for (const { key, label } of keys) {
    let s = map.get(key);
    if (!s) { s = { key, label, n: 0, sum: 0, ratingSum: 0 }; map.set(key, s); }
    s.n += 1;
    s.sum += value;
    s.ratingSum += rating;
  }
}

/**
 * The film features taste is measured over, shared by the model, the blind
 * spots and the crowd comparison so all three describe a film the same way.
 */
const TASTE_FEATURES = [
  { id: 'genre', filterKey: 'genre', weight: 1, keysOf: (f) => f.genres },
  { id: 'director', filterKey: 'director', weight: 1, keysOf: (f) => f.directors },
  // Leads only. A supporting player says less about a film than its stars, and
  // counting the whole billed cast let ensemble films outvote everything else.
  { id: 'actor', filterKey: 'actor', weight: 0.7, keysOf: (f) => f.cast.slice(0, LEAD_BILLING) },
  {
    id: 'language', filterKey: 'language', weight: 0.5,
    keysOf: (f) => (f.language ? [{ key: f.language, label: languageName(f.language) }] : []),
  },
  { id: 'decade', filterKey: 'decade', weight: 0.5, keysOf: (f) => [decadeOf(f.year)] },
];

/**
 * A rating guess for a film you have not rated, learned from the ones you have.
 *
 * Deliberately simple, so every guess can be explained in a line. The starting
 * point is the crowd's score plus your usual offset from it (or your own
 * average where there is no crowd score). Each genre, director, lead actor,
 * language and decade then moves the guess by how far your ratings of its other
 * films sat from their own starting points, damped toward zero by the evidence
 * behind it.
 *
 * How hard those adjustments push is not guessed: it is chosen per history, by
 * predicting every rated film with that film left out and keeping whichever
 * strength lands closest. The same pass gives the error the page quotes, and
 * the crowd-only error beside it, so the reader can see what the taste part
 * adds rather than take it on trust.
 */
function buildTasteModel(rated, summary) {
  const films = rated.filter((f) => f.resolved);
  if (films.length < MIN_FILMS_FOR_MODEL || summary.meanRating === null) return null;

  const offset = summary.tasteOffset ?? 0;
  const userMean = summary.meanRating;
  const baseOf = (f) => (f.crowdRating !== null && f.crowdRating !== undefined ? f.crowdRating + offset : userMean);
  const clampRating = (v) => Math.min(5, Math.max(0.5, v));

  // Each film's keys, worked out once: the fit below reads them for every
  // film more than once, and on a long history that repetition was most of
  // the cost of the page.
  const keysOf = (film) => TASTE_FEATURES.map((feature) => distinct(feature.keysOf(film)));
  const filmKeys = new Map(films.map((film) => [film, keysOf(film)]));

  const stats = TASTE_FEATURES.map(() => new Map());
  for (const film of films) {
    const residual = film.rating - baseOf(film);
    filmKeys.get(film).forEach((keys, i) => tallyDistinct(stats[i], keys, residual, film.rating));
  }

  /** Per feature, the evidence behind each key this film carries. */
  const evidenceFor = (film, self = null) => (filmKeys.get(film) || keysOf(film)).map((keys, i) => {
    const feature = TASTE_FEATURES[i];
    const parts = [];
    for (const { key } of keys) {
      const s = stats[i].get(key);
      if (!s) continue;
      let { n, sum, ratingSum } = s;
      // Leaving the film itself out, so a rated film is not used to predict
      // its own score.
      if (self) { n -= 1; sum -= self.residual; ratingSum -= self.rating; }
      if (n < 1) continue;
      parts.push({ feature, key, label: s.label, n, effect: sum / (n + SHRINK_K), meanRating: ratingSum / n });
    }
    return parts;
  });

  const adjustment = (evidence, strength) => strength * evidence.reduce(
    (total, parts) => (parts.length ? total + parts[0].feature.weight * mean(parts.map((p) => p.effect)) : total),
    0
  );

  const heldOut = films.map((film) => ({
    film,
    base: baseOf(film),
    evidence: evidenceFor(film, { residual: film.rating - baseOf(film), rating: film.rating }),
  }));
  const errorAt = (strength) => mean(heldOut.map(({ film, base, evidence }) =>
    Math.abs(film.rating - clampRating(base + adjustment(evidence, strength)))));

  let strength = 0;
  let error = errorAt(0);
  const baselineError = error;
  for (const candidate of [0.25, 0.5, 0.75, 1, 1.25, 1.5]) {
    const e = errorAt(candidate);
    if (e < error - 1e-9) { strength = candidate; error = e; }
  }

  /** The strongest pulls behind a guess, as short lines. */
  const reasonsFrom = (evidence) => evidence.flat()
    .filter((p) => p.n >= 2 && p.effect * p.feature.weight * strength >= 0.05)
    .sort((a, b) => b.effect * b.feature.weight - a.effect * a.feature.weight)
    .slice(0, 2)
    .map((p) => `${p.label} · ${starText(p.meanRating)} over ${p.n}`);

  return {
    films: films.length,
    strength,
    error: round(error),
    baselineError: round(baselineError),
    predict(film) {
      const evidence = evidenceFor(film);
      return { value: clampRating(baseOf(film) + adjustment(evidence, strength)), reasons: reasonsFrom(evidence) };
    },
    /** Every rated film against the guess made without it. */
    heldOut: () => heldOut.map(({ film, base, evidence }) => ({
      film, expected: clampRating(base + adjustment(evidence, strength)),
    })),
  };
}

/** A film in a short list: enough to name it and draw its poster. */
const filmRef = (f) => ({ name: f.name, year: f.year, rating: round(f.rating), posterUrl: f.posterUrl || null });

/**
 * Genres you watch, each against your own average — the question the taste
 * map was trying to answer, as a list that names every genre.
 */
function buildGenreScorecard(rows, rated, userMean) {
  if (userMean === null) return null;
  const resolvedFilms = new Map();
  for (const row of rows) if (row.resolved && !resolvedFilms.has(row.filmKey)) resolvedFilms.set(row.filmKey, row);
  const filmCount = new Map();
  for (const film of resolvedFilms.values()) {
    for (const genre of distinct(film.genres)) filmCount.set(genre.key, (filmCount.get(genre.key) || 0) + 1);
  }
  const byGenre = new Map();
  for (const film of rated) {
    if (!film.resolved) continue;
    for (const genre of distinct(film.genres)) {
      if (!byGenre.has(genre.key)) byGenre.set(genre.key, []);
      byGenre.get(genre.key).push(film);
    }
  }
  const overallSpread = stdev(rated.map((r) => r.rating));

  const genres = [...filmCount.entries()]
    .filter(([, films]) => films >= MIN_FILMS_FOR_AFFINITY)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([name, films]) => {
      const scored = byGenre.get(name) || [];
      const ratings = scored.map((f) => f.rating);
      const paired = scored.filter((f) => f.crowdRating !== null);
      const meanRating = mean(ratings);
      const spread = ratings.length >= 4 ? stdev(ratings) : null;
      let pattern = null;
      if (spread !== null && overallSpread !== null && ratings.length >= 6) {
        if (spread >= overallSpread + 0.2) pattern = 'split';
        else if (spread <= overallSpread - 0.25) pattern = 'steady';
      }
      return {
        name,
        films,
        rated: ratings.length,
        meanRating: round(meanRating),
        delta: meanRating === null ? null : round(meanRating - userMean),
        // What the ordering of the taste line uses: the same damping as the
        // lens sorts, so a genre seen three times cannot headline.
        weightedDelta: ratings.length
          ? round(shrinkToward(ratings.reduce((s, v) => s + v, 0), ratings.length, userMean) - userMean)
          : null,
        crowdDelta: paired.length >= MIN_FILMS_FOR_AFFINITY
          ? round(mean(paired.map((f) => f.rating - f.crowdRating)))
          : null,
        spread: round(spread),
        highShare: ratings.length ? percent(ratings.filter((v) => v >= 4).length, ratings.length) : null,
        pattern,
      };
    });
  return genres.length ? { overallSpread: round(overallSpread), genres } : null;
}

/**
 * Where you and the crowd part company, across genres, directors, decades and
 * languages at once. Each figure is your average minus the crowd's over the
 * same films, damped toward your usual offset by the evidence behind it.
 */
function buildCrowdSplits(rated, offset) {
  const paired = rated.filter((f) => f.crowdRating !== null);
  if (paired.length < 10) return null;
  const kinds = [
    { kind: 'genre', filterKey: 'genre', min: 5, keysOf: (f) => f.genres },
    { kind: 'director', filterKey: 'director', min: 3, keysOf: (f) => f.directors },
    { kind: 'decade', filterKey: 'decade', min: 5, keysOf: (f) => [decadeOf(f.year)] },
    {
      kind: 'language', filterKey: 'language', min: 5,
      keysOf: (f) => (f.language ? [{ key: f.language, label: languageName(f.language) }] : []),
    },
  ];
  const prior = offset ?? 0;
  const entries = [];
  for (const spec of kinds) {
    const stats = new Map();
    for (const film of paired) tally(stats, spec.keysOf(film), film.rating - film.crowdRating, film.rating);
    for (const s of stats.values()) {
      if (s.n < spec.min) continue;
      const weighted = shrinkToward(s.sum, s.n, prior);
      entries.push({
        kind: spec.kind,
        filterKey: spec.filterKey,
        value: s.key,
        label: s.label,
        films: s.n,
        meanRating: round(s.ratingSum / s.n),
        crowdMean: round((s.ratingSum - s.sum) / s.n),
        delta: round(s.sum / s.n),
        weighted,
      });
    }
  }
  const strip = ({ weighted, ...rest }) => rest;
  const above = entries.filter((e) => e.weighted >= 0.25).sort((a, b) => b.weighted - a.weighted).slice(0, 5);
  const below = entries.filter((e) => e.weighted <= -0.25).sort((a, b) => a.weighted - b.weighted).slice(0, 5);
  if (!above.length && !below.length) return null;
  return { offset: round(offset), comparedOn: paired.length, above: above.map(strip), below: below.map(strip) };
}

/**
 * Directors and actors who rarely miss: names with three or more rated films,
 * at least three in four of them at or above the line. Actors are counted on
 * the same billed cast as the Cast lens, so the two agree on film counts. The line moves up for a generous
 * rater, for whom a 4 is an ordinary score rather than a good one.
 */
function buildSureThings(rated, userMean) {
  if (userMean === null) return null;
  const hitLine = userMean >= 3.75 ? 4.5 : 4;
  // How often any film of yours clears the line: what a short record is pulled
  // toward. Laplace's +1/+2 assumed half of everything does, which let three
  // out of three outrank ten out of twelve for someone who rarely gives a 4.
  const resolved = rated.filter((f) => f.resolved);
  const baseRate = resolved.length ? resolved.filter((f) => f.rating >= hitLine).length / resolved.length : 0.5;
  const roles = [
    { role: 'director', filterKey: 'director', keysOf: (f) => f.directors },
    { role: 'actor', filterKey: 'actor', keysOf: (f) => f.cast },
  ];
  const people = [];
  for (const spec of roles) {
    const stats = new Map();
    for (const film of rated) {
      if (!film.resolved) continue;
      tally(stats, spec.keysOf(film), film.rating >= hitLine ? 1 : 0, film.rating);
    }
    for (const s of stats.values()) {
      if (s.n < MIN_FILMS_FOR_AFFINITY || s.sum / s.n < 0.75) continue;
      people.push({
        role: spec.role,
        filterKey: spec.filterKey,
        value: s.key,
        label: s.label,
        films: s.n,
        hits: s.sum,
        meanRating: round(s.ratingSum / s.n),
        // Hit rate weighted by the evidence, toward your own: five out of five
        // outranks three of three, and twelve hits in fourteen outrank both.
        score: (s.sum + SHRINK_K * baseRate) / (s.n + SHRINK_K),
      });
    }
  }
  people.sort((a, b) => b.score - a.score || b.films - a.films || b.meanRating - a.meanRating
    || a.label.localeCompare(b.label));
  if (!people.length) return null;
  return { hitLine, people: people.slice(0, 8).map(({ score, ...rest }) => rest) };
}

/** How you use the scale, plus your average by decade and by running time. */
function buildRatingStyle(rated, offset) {
  if (rated.length < 10) return null;
  const ratings = rated.map((r) => r.rating);
  const paired = rated.filter((r) => r.crowdRating !== null);

  const byDecade = [...groupBy(rated, (r) => [decadeOf(r.year)]).values()]
    .filter((g) => g.rows.length >= MIN_FILMS_FOR_AFFINITY)
    .map((g) => ({ decade: g.key, films: g.rows.length, meanRating: round(mean(g.rows.map((r) => r.rating))) }))
    .sort((a, b) => a.decade.localeCompare(b.decade));

  const RUNTIME_BUCKETS = [
    { label: 'Under 90 min', min: 0, max: 90 },
    { label: '90–120 min', min: 90, max: 120 },
    { label: '2–2½ hours', min: 120, max: 150 },
    { label: 'Over 2½ hours', min: 150, max: Infinity },
  ];
  const byRuntime = RUNTIME_BUCKETS
    .map((bucket) => {
      const inside = rated.filter((r) => r.runtime && r.runtime >= bucket.min && r.runtime < bucket.max);
      return { label: bucket.label, films: inside.length, meanRating: round(mean(inside.map((r) => r.rating))) };
    })
    .filter((b) => b.films > 0);

  let leaning = null;
  if (offset !== null && offset !== undefined && paired.length >= 10) {
    if (offset >= 0.25) leaning = 'generous';
    else if (offset <= -0.25) leaning = 'tough';
    else leaning = 'level';
  }

  return {
    rated: rated.length,
    highShare: percent(ratings.filter((v) => v >= 4).length, ratings.length),
    lowShare: percent(ratings.filter((v) => v <= 2).length, ratings.length),
    spread: round(stdev(ratings)),
    // Like for like: the same films, your score against the crowd's.
    comparedOn: paired.length,
    aboveCrowd: paired.length ? percent(paired.filter((r) => r.rating - r.crowdRating >= 0.5).length, paired.length) : null,
    belowCrowd: paired.length ? percent(paired.filter((r) => r.rating - r.crowdRating <= -0.5).length, paired.length) : null,
    leaning,
    byDecade,
    byRuntime,
  };
}

/** Genre pairs, which explain more than either genre alone. */
function buildGenrePairs(rated, userMean) {
  if (userMean === null) return null;
  const stats = new Map();
  for (const film of rated) {
    if (!film.resolved) continue;
    const genres = distinct(film.genres).map((g) => g.key).sort();
    for (let i = 0; i < genres.length; i += 1) {
      for (let j = i + 1; j < genres.length; j += 1) {
        const key = `${genres[i]} + ${genres[j]}`;
        let s = stats.get(key);
        if (!s) { s = { key, genres: [genres[i], genres[j]], n: 0, sum: 0 }; stats.set(key, s); }
        s.n += 1;
        s.sum += film.rating;
      }
    }
  }
  const entries = [...stats.values()]
    .filter((s) => s.n >= 4)
    .map((s) => ({
      label: s.key,
      genres: s.genres,
      films: s.n,
      meanRating: round(s.sum / s.n),
      delta: round(shrinkToward(s.sum, s.n, userMean) - userMean),
    }));
  const best = entries.filter((e) => e.delta >= 0.1).sort((a, b) => b.delta - a.delta).slice(0, 4);
  const worst = entries.filter((e) => e.delta <= -0.1).sort((a, b) => a.delta - b.delta).slice(0, 3);
  return best.length || worst.length ? { best, worst } : null;
}

/**
 * The people behind your favourites that the director lists do not show: the
 * writer, composer, cinematographer or actor who turns up again and again in
 * the films you rated highest. A writer-director is skipped where every one of
 * those films is also theirs as director — that thread is not hidden.
 */
function buildHiddenThreads(rows, rated) {
  let line = 4.5;
  let favourites = rated.filter((f) => f.resolved && f.rating >= line);
  if (favourites.length < 8) {
    line = 4;
    favourites = rated.filter((f) => f.resolved && f.rating >= line);
  }
  if (favourites.length < 5) return null;
  const floor = favourites.length >= 40 ? 3 : 2;

  const allFilms = new Map();
  for (const row of rows) if (row.resolved && !allFilms.has(row.filmKey)) allFilms.set(row.filmKey, row);

  const roles = [
    { role: 'writer', filterKey: 'writer', keysOf: (f) => f.writers },
    { role: 'composer', filterKey: 'composer', keysOf: (f) => f.composers },
    { role: 'cinematographer', filterKey: 'cinematographer', keysOf: (f) => f.cinematographers },
    { role: 'actor', filterKey: 'actor', keysOf: (f) => f.cast },
  ];
  const people = [];
  for (const spec of roles) {
    const totals = new Map();
    for (const film of allFilms.values()) {
      for (const { key } of distinct(spec.keysOf(film))) totals.set(key, (totals.get(key) || 0) + 1);
    }
    const favs = new Map();
    for (const film of favourites) {
      for (const person of distinct(spec.keysOf(film))) {
        if (!favs.has(person.key)) favs.set(person.key, { ...person, films: [] });
        favs.get(person.key).films.push(film);
      }
    }
    for (const person of favs.values()) {
      if (person.films.length < floor) continue;
      if (person.films.every((f) => distinct(f.directors).some((d) => d.key === person.key))) continue;
      const total = totals.get(person.key) || person.films.length;
      people.push({
        role: spec.role,
        filterKey: spec.filterKey,
        value: person.key,
        label: person.label,
        favourites: person.films.length,
        films: total,
        titles: person.films
          .sort((a, b) => b.rating - a.rating || String(a.name).localeCompare(String(b.name)))
          .slice(0, 3)
          .map((f) => f.name),
      });
    }
  }
  people.sort((a, b) => b.favourites - a.favourites || b.favourites / b.films - a.favourites / a.films
    || a.label.localeCompare(b.label));
  return people.length ? { line, favourites: favourites.length, people: people.slice(0, 6) } : null;
}

/** Your top film in each of the genres you watch most, a different film each where possible. */
function buildGenreBests(rated) {
  const byGenre = new Map();
  for (const film of rated) {
    if (!film.resolved) continue;
    for (const genre of distinct(film.genres)) {
      if (!byGenre.has(genre.key)) byGenre.set(genre.key, []);
      byGenre.get(genre.key).push(film);
    }
  }
  const order = (a, b) => b.rating - a.rating || Number(b.isLiked) - Number(a.isLiked)
    || (b.crowdRating ?? 0) - (a.crowdRating ?? 0) || String(a.name).localeCompare(String(b.name));
  const used = new Set();
  const bests = [];
  const genres = [...byGenre.entries()]
    .filter(([, films]) => films.length >= MIN_FILMS_FOR_AFFINITY)
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .slice(0, 10);
  for (const [genre, films] of genres) {
    const sorted = [...films].sort(order);
    if (sorted[0].rating < 3.5) continue;
    // The best film you have not already shown, as long as it is as good as
    // the genre's best; otherwise the same film twice is the honest answer.
    const pick = sorted.find((f) => !used.has(f.filmKey) && f.rating === sorted[0].rating) || sorted[0];
    used.add(pick.filmKey);
    bests.push({ genre, ...filmRef(pick) });
  }
  return bests.length ? bests : null;
}

/**
 * Hearts against stars: films you liked but scored low, and, for a reader who
 * normally hearts their favourites, top scores that went without one.
 */
function buildLikesVsStars(rows, rated) {
  const liked = new Set(rows.filter((r) => r.isLiked).map((r) => r.filmKey));
  if (liked.size < 5) return null;
  const guilty = rated
    .filter((f) => liked.has(f.filmKey) && f.rating <= 2.5)
    .sort((a, b) => a.rating - b.rating || String(a.name).localeCompare(String(b.name)))
    .slice(0, 6)
    .map(filmRef);
  const top = rated.filter((f) => f.rating >= 4.5);
  const likedTop = top.filter((f) => liked.has(f.filmKey));
  const unloved = liked.size >= 10 && top.length && likedTop.length / top.length >= 0.5
    ? top.filter((f) => !liked.has(f.filmKey))
        .sort((a, b) => b.rating - a.rating || String(a.name).localeCompare(String(b.name)))
        .slice(0, 6)
        .map(filmRef)
    : [];
  return guilty.length || unloved.length ? { guilty, unloved } : null;
}

/** The films you rated furthest from what the rest of your history predicts. */
function buildSurprises(model) {
  if (!model) return null;
  const scored = model.heldOut().map(({ film, expected }) => ({
    ...filmRef(film), expected: round(expected, 1), gap: film.rating - expected,
  }));
  const strip = ({ gap, ...rest }) => rest;
  const above = scored.filter((f) => f.gap >= 1).sort((a, b) => b.gap - a.gap).slice(0, 5).map(strip);
  const below = scored.filter((f) => f.gap <= -1).sort((a, b) => a.gap - b.gap).slice(0, 5).map(strip);
  return above.length || below.length ? { above, below } : null;
}

/** First films in a franchise against what followed, over the franchises you rated two of. */
function buildSequels(rated) {
  const byCollection = new Map();
  for (const film of rated) {
    if (!film.resolved || !film.collection) continue;
    if (!byCollection.has(film.collection)) byCollection.set(film.collection, []);
    byCollection.get(film.collection).push(film);
  }
  const released = (f) => f.releaseDate || (f.year ? String(f.year) : '9999');
  const collections = [...byCollection.entries()]
    .filter(([, films]) => films.length >= 2)
    .map(([name, films]) => {
      const sorted = [...films].sort((a, b) => released(a).localeCompare(released(b)));
      const [first, ...rest] = sorted;
      return { name, original: filmRef(first), sequels: rest };
    });
  if (collections.length < 3) return null;
  const originalMean = mean(collections.map((c) => c.original.rating));
  const sequelMean = mean(collections.flatMap((c) => c.sequels.map((f) => f.rating)));
  return {
    collections: collections.length,
    originalMean: round(originalMean),
    sequelMean: round(sequelMean),
    sequelsWon: collections.filter((c) => Math.max(...c.sequels.map((f) => f.rating)) > c.original.rating).length,
    examples: collections
      .map((c) => ({
        name: c.name,
        original: c.original.name,
        originalRating: c.original.rating,
        sequelRating: round(mean(c.sequels.map((f) => f.rating))),
        sequels: c.sequels.length,
      }))
      .sort((a, b) => (a.sequelRating - a.originalRating) - (b.sequelRating - b.originalRating)
        || a.name.localeCompare(b.name))
      .slice(0, 4),
  };
}

/** Compare two slices of the rated films and say which you rate higher. */
function compareSlices(rated, test, minEach = 5) {
  const a = rated.filter((f) => test(f) === 'a');
  const b = rated.filter((f) => test(f) === 'b');
  if (a.length < minEach || b.length < minEach) return null;
  const meanA = mean(a.map((f) => f.rating));
  const meanB = mean(b.map((f) => f.rating));
  return { a: a.length, b: b.length, meanA, meanB, gap: meanA - meanB };
}

/**
 * The one-line takeaways: each compares two halves of the history on a single
 * property and says which you rate higher, or that you rate them alike.
 */
function buildFacts(rows, rated, styles) {
  const facts = [];
  const resolvedRated = rated.filter((f) => f.resolved);

  const reach = compareSlices(resolvedRated, (f) => {
    if (f.voteCount === null) return null;
    if (f.voteCount < 2000) return 'a';
    return f.voteCount >= 10000 ? 'b' : null;
  });
  if (reach) {
    facts.push({
      id: 'reach',
      text: Math.abs(reach.gap) < MEANINGFUL_GAP
        ? 'You rate lesser-known films and the ones everyone has seen about the same.'
        : reach.gap > 0
          ? `You rate lesser-known films ${gapText(reach.gap)} higher than the ones everyone has seen.`
          : `You rate the films everyone has seen ${gapText(reach.gap)} higher than lesser-known ones.`,
    });
  }

  const budget = compareSlices(resolvedRated, (f) => {
    if (f.budget === null) return null;
    if (f.budget < 1e7) return 'a';
    return f.budget >= 1e8 ? 'b' : null;
  });
  if (budget) {
    facts.push({
      id: 'budget',
      text: Math.abs(budget.gap) < MEANINGFUL_GAP
        ? 'Small films and $100M blockbusters get about the same scores from you.'
        : budget.gap > 0
          ? `Films made for under $10M get ${gapText(budget.gap)} more from you than $100M blockbusters.`
          : `$100M blockbusters get ${gapText(budget.gap)} more from you than films made for under $10M.`,
    });
  }

  const films = new Map();
  for (const row of rows) if (row.resolved && row.language && !films.has(row.filmKey)) films.set(row.filmKey, row);
  if (films.size >= 10) {
    const foreign = [...films.values()].filter((f) => f.language !== 'en').length;
    const countries = new Set([...films.values()].flatMap((f) => f.countries)).size;
    const share = percent(foreign, films.size);
    const split = compareSlices(resolvedRated, (f) => {
      if (!f.language) return null;
      return f.language === 'en' ? 'b' : 'a';
    });
    let text = `${share}% of your films aren't in English, from ${countries} ${countries === 1 ? 'country' : 'countries'} in all.`;
    if (split) {
      text += Math.abs(split.gap) < MEANINGFUL_GAP
        ? ' You rate them about the same as English-language ones.'
        : ` You rate them ${gapText(split.gap)} ${split.gap > 0 ? 'higher' : 'lower'} than English-language ones.`;
    }
    facts.push({ id: 'international', text });
  }

  const decades = (styles?.byDecade || []).filter((d) => d.films >= 5 && d.meanRating !== null);
  if (decades.length >= 2) {
    const best = [...decades].sort((a, b) => b.meanRating - a.meanRating || b.films - a.films)[0];
    facts.push({
      id: 'decade',
      text: `Your highest-rated decade is the ${best.decade}: ${starText(best.meanRating)} on average over ${best.films} films.`,
    });
  }

  const runtimes = (styles?.byRuntime || []).filter((b) => b.films >= 5 && b.meanRating !== null);
  if (runtimes.length >= 2) {
    const sorted = [...runtimes].sort((a, b) => b.meanRating - a.meanRating);
    const best = sorted[0];
    const worst = sorted[sorted.length - 1];
    facts.push({
      id: 'runtime',
      text: best.meanRating - worst.meanRating < MEANINGFUL_GAP
        ? 'Running time makes little difference to how you rate a film.'
        : `Your sweet spot is ${best.label.toLowerCase()}: ${starText(best.meanRating)} on average, against ${starText(worst.meanRating)} for ${worst.label.toLowerCase()}.`,
    });
  }

  return facts.length ? facts : null;
}

/** Themes (TMDB keywords) you rate above your average, ignoring the near-universal ones. */
function buildThemes(rated, userMean) {
  if (userMean === null) return null;
  const pool = rated.filter((f) => f.resolved);
  if (pool.length < 20) return null;
  const stats = new Map();
  for (const film of pool) tally(stats, film.keywords, film.rating, film.rating);
  const themes = [...stats.values()]
    .filter((s) => s.n >= 5 && s.n <= pool.length * 0.25)
    .map((s) => ({
      label: s.label,
      value: s.key,
      filterKey: 'keyword',
      films: s.n,
      meanRating: round(s.sum / s.n),
      delta: round(shrinkToward(s.sum, s.n, userMean) - userMean),
    }))
    .filter((t) => t.delta >= 0.2)
    .sort((a, b) => b.delta - a.delta || b.films - a.films)
    .slice(0, 5);
  return themes.length ? themes : null;
}

/**
 * Genres, languages, countries and decades you rate well above your average
 * but have seen little of — each with what on your watchlist would fill it.
 */
function buildBlindSpots(rows, rated, userMean, picks) {
  if (userMean === null) return null;
  const total = countFilms(rows);
  const rare = Math.max(5, Math.round(total * 0.05));
  const kinds = [
    { kind: 'genre', filterKey: 'genre', keysOf: (f) => f.genres, needsResolved: true },
    {
      kind: 'language', filterKey: 'language', needsResolved: true,
      keysOf: (f) => (f.language ? [{ key: f.language, label: languageName(f.language) }] : []),
    },
    { kind: 'country', filterKey: 'country', keysOf: (f) => f.countries, needsResolved: true },
    { kind: 'decade', filterKey: 'decade', keysOf: (f) => [decadeOf(f.year)] },
  ];
  const spots = [];
  for (const spec of kinds) {
    const seen = new Map();
    for (const row of rows) {
      if (spec.needsResolved && !row.resolved) continue;
      for (const { key } of distinct(spec.keysOf(row))) {
        if (!seen.has(key)) seen.set(key, new Set());
        seen.get(key).add(row.filmKey);
      }
    }
    const stats = new Map();
    for (const film of rated) {
      if (spec.needsResolved && !film.resolved) continue;
      tally(stats, spec.keysOf(film), film.rating, film.rating);
    }
    for (const s of stats.values()) {
      const films = seen.get(s.key)?.size || 0;
      if (s.n < MIN_FILMS_FOR_AFFINITY || films > rare) continue;
      const delta = shrinkToward(s.sum, s.n, userMean) - userMean;
      if (delta < 0.2) continue;
      const matches = (picks?.all || []).filter((c) => distinct(spec.keysOf(c)).some((k) => k.key === s.key));
      spots.push({
        kind: spec.kind,
        filterKey: spec.filterKey,
        value: s.key,
        label: s.label,
        films,
        meanRating: round(s.sum / s.n),
        delta: round(delta),
        onWatchlist: matches.length,
        suggestions: matches.slice(0, 2).map((c) => c.name),
        filmKeys: seen.get(s.key),
      });
    }
  }
  spots.sort((a, b) => b.delta - a.delta || b.meanRating - a.meanRating);
  // Four Korean thrillers are a genre, a language and a country at once.
  // Listing all three would be one finding said three ways, so a spot that is
  // mostly the same films as one already chosen is skipped.
  const chosen = [];
  for (const spot of spots) {
    const overlaps = chosen.some((c) => {
      let shared = 0;
      for (const key of spot.filmKeys) if (c.filmKeys.has(key)) shared += 1;
      return shared / Math.min(spot.filmKeys.size, c.filmKeys.size) >= 0.8;
    });
    if (!overlaps) chosen.push(spot);
    if (chosen.length === 4) break;
  }
  return chosen.length ? chosen.map(({ filmKeys, ...rest }) => rest) : null;
}

/**
 * Your watchlist, best guess first. Only films: the model learned from films,
 * and a series is a different kind of commitment.
 */
function buildPicks(model, candidates, userMean) {
  if (!model || !candidates.length) return null;
  const all = candidates
    .map((c) => {
      const guess = model.predict(c);
      return { ...c, predicted: guess.value, reasons: guess.reasons };
    })
    .sort((a, b) => b.predicted - a.predicted || (b.crowdRating ?? 0) - (a.crowdRating ?? 0)
      || String(a.name).localeCompare(String(b.name)));
  const strong = (c) => c.predicted >= userMean + 0.25;
  const toPick = (c) => ({
    itemId: c.itemId,
    name: c.name,
    year: c.year,
    posterUrl: c.posterUrl,
    genres: c.genres.map(entryLabel),
    predicted: round(c.predicted, 1),
    reasons: c.reasons,
    streamingOn: c.streamingOn,
  });
  const onServices = all.filter((c) => c.streamingOn.length);
  return {
    all,
    payload: {
      saved: candidates.length,
      checked: candidates.filter((c) => c.availabilityKnown).length,
      model: { films: model.films, error: model.error, baselineError: model.baselineError },
      films: all.slice(0, PICKS_DEPTH).map(toPick),
      // Picked separately rather than filtered client-side, so a watchlist
      // whose best fits are all elsewhere still offers a full row for tonight.
      onYourServices: onServices.slice(0, PICKS_DEPTH).map(toPick),
      strong: all.filter(strong).length,
    },
  };
}

/** Which of your services carries the most of your watchlist, and of its best fits. */
function buildServiceTally(picks, userMean) {
  const known = (picks?.all || []).filter((c) => c.availabilityKnown);
  if (!known.length) return null;
  const byService = new Map();
  for (const film of known) {
    for (const service of film.streamingOn) {
      if (!byService.has(service)) byService.set(service, { name: service, watchlist: 0, strong: 0 });
      const s = byService.get(service);
      s.watchlist += 1;
      if (film.predicted >= userMean + 0.25) s.strong += 1;
    }
  }
  return {
    checked: known.length,
    nowhere: known.filter((f) => !f.streamingOn.length).length,
    services: [...byService.values()].sort((a, b) => b.watchlist - a.watchlist || b.strong - a.strong
      || a.name.localeCompare(b.name)),
  };
}

/** Genre mix of what you save against what you watch. */
function buildSavedVsWatched(rows, candidates) {
  const saved = candidates.filter((c) => c.genres.length);
  const watched = new Map();
  for (const row of rows) if (row.resolved && row.genres.length && !watched.has(row.filmKey)) watched.set(row.filmKey, row);
  if (saved.length < 10 || watched.size < 10) return null;
  const shares = (films) => {
    const counts = new Map();
    for (const film of films) for (const g of distinct(film.genres)) counts.set(g.key, (counts.get(g.key) || 0) + 1);
    return new Map([...counts.entries()].map(([k, v]) => [k, (v / films.length) * 100]));
  };
  const savedShare = shares(saved);
  const watchedShare = shares([...watched.values()]);
  const genres = new Set([...savedShare.keys(), ...watchedShare.keys()]);
  const entries = [...genres]
    .map((genre) => ({
      genre,
      savedShare: Math.round(savedShare.get(genre) || 0),
      watchedShare: Math.round(watchedShare.get(genre) || 0),
    }))
    .filter((e) => e.savedShare >= 5 || e.watchedShare >= 5);
  const more = entries.filter((e) => e.savedShare - e.watchedShare >= 5)
    .sort((a, b) => (b.savedShare - b.watchedShare) - (a.savedShare - a.watchedShare)).slice(0, 3);
  const less = entries.filter((e) => e.watchedShare - e.savedShare >= 5)
    .sort((a, b) => (b.watchedShare - b.savedShare) - (a.watchedShare - a.savedShare)).slice(0, 3);
  if (!more.length && !less.length) return null;
  let line = null;
  if (more.length && less.length) {
    line = `You save more ${more[0].genre} than you watch, and watch more ${less[0].genre} than you save.`;
  } else if (more.length) {
    line = `Your watchlist leans ${more[0].genre} more than your history does.`;
  } else {
    line = `You watch more ${less[0].genre} than your watchlist would suggest.`;
  }
  return { saved: saved.length, watched: watched.size, more, less, line };
}

/** What you pass on in Discover, by genre. */
function buildDiscoverPasses(swipes) {
  if (swipes.length < 10) return null;
  const byGenre = new Map();
  for (const swipe of swipes) {
    for (const genre of new Set(swipe.genres)) {
      if (!byGenre.has(genre)) byGenre.set(genre, { genre, swipes: 0, passes: 0 });
      const s = byGenre.get(genre);
      s.swipes += 1;
      if (swipe.direction === 'left') s.passes += 1;
    }
  }
  const genres = [...byGenre.values()]
    .filter((g) => g.swipes >= 5)
    .map((g) => ({ genre: g.genre, swipes: g.swipes, passRate: percent(g.passes, g.swipes) }))
    .sort((a, b) => b.passRate - a.passRate || b.swipes - a.swipes || a.genre.localeCompare(b.genre))
    .slice(0, 8);
  const passed = swipes.filter((s) => s.direction === 'left').length;
  return {
    swipes: swipes.length,
    saved: swipes.length - passed,
    passed,
    passRate: percent(passed, swipes.length),
    genres,
  };
}

/**
 * The page's opening sentence, built from the scorecard and the crowd splits:
 * what you rate above your average, where you part from the crowd, and the
 * genre you are hardest on. Nothing is said that a block below does not show.
 */
function buildTasteLine(scorecard, crowd) {
  const genres = (scorecard?.genres || []).filter((g) => g.rated >= 5 && g.weightedDelta !== null);
  const loves = genres.filter((g) => g.weightedDelta >= MEANINGFUL_GAP)
    .sort((a, b) => b.weightedDelta - a.weightedDelta).slice(0, 2);
  const tough = genres.filter((g) => g.weightedDelta <= -MEANINGFUL_GAP)
    .sort((a, b) => a.weightedDelta - b.weightedDelta)[0];
  // A genre already named as loved or as the toughest is not named again.
  const named = new Set([...loves.map((g) => g.name), tough?.name].filter(Boolean));
  const split = [...(crowd?.above || []), ...(crowd?.below || [])]
    .filter((e) => !(e.kind === 'genre' && named.has(e.label)))
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];

  const subject = (e) => {
    switch (e.kind) {
      case 'director': return `${e.label}'s films`;
      case 'decade': return `films from the ${e.label}`;
      default: return `${e.label} films`;
    }
  };
  const sentences = [];
  const parts = [];
  if (loves.length) parts.push(`rate ${loves.map((g) => g.name).join(' and ')} above your average`);
  if (split) {
    parts.push(`score ${subject(split)} ${gapText(split.delta)} ${split.delta > 0 ? 'higher' : 'lower'} than the crowd does`);
  }
  if (parts.length) sentences.push(`You ${parts.join(', and ')}.`);
  if (tough) sentences.push(`${tough.name} is your toughest genre, at ${starText(tough.meanRating)} on average.`);
  return sentences.length ? sentences.join(' ') : null;
}

/**
 * "Lately", against everything before it.
 *
 * The rest of the page describes a whole history, and a history of a thousand
 * films barely moves when ten more are logged — which is why the opening line
 * read the same on every visit. This is the part that does move: what the last
 * few months look like next to the reader's usual, in what they watch and how
 * they rate it. The window is the last three months, widened to a year when
 * three months is too thin to say anything about.
 */
const RECENT_WINDOWS = [{ days: 90, words: 'the last three months' }, { days: 365, words: 'the last year' }];
const RECENT_MIN_FILMS = 8;
const RECENT_MIN_GENRE_FILMS = 3;
const RECENT_MIN_SHARE_GAP = 0.1;
const RECENT_MIN_RATING_GAP = 0.25;

function buildRecentLine(rows, userMean, now = new Date()) {
  const dated = rows.filter((r) => r.watchedOn && r.resolved);
  if (!dated.length) return null;
  let window = null;
  for (const spec of RECENT_WINDOWS) {
    const cutoff = new Date(now.getTime() - spec.days * 86400000).toISOString().slice(0, 10);
    const recentRows = dated.filter((r) => r.watchedOn >= cutoff);
    const films = new Set(recentRows.map((r) => r.filmKey)).size;
    if (films >= RECENT_MIN_FILMS) { window = { ...spec, rows: recentRows, cutoff }; break; }
  }
  if (!window) return null;

  // Shares are per film, over films looked up, so a rewatch speaks once and an
  // unresolved title does not count as "no genre".
  const shareOf = (list) => {
    const byFilm = new Map();
    for (const r of list) if (!byFilm.has(r.filmKey)) byFilm.set(r.filmKey, r);
    const counts = new Map();
    for (const film of byFilm.values()) {
      for (const genre of distinct(film.genres)) counts.set(genre.key, (counts.get(genre.key) || 0) + 1);
    }
    return { counts, total: byFilm.size };
  };
  const recent = shareOf(window.rows);
  // "Usual" is everything before the window, so the recent films are not
  // half of what they are being compared with.
  const before = shareOf(dated.filter((r) => r.watchedOn < window.cutoff));
  if (before.total < RECENT_MIN_FILMS) return null;

  let rising = null;
  let falling = null;
  const genres = new Set([...recent.counts.keys(), ...before.counts.keys()]);
  for (const genre of genres) {
    const nowCount = recent.counts.get(genre) || 0;
    const nowShare = nowCount / recent.total;
    const thenShare = (before.counts.get(genre) || 0) / before.total;
    const gap = nowShare - thenShare;
    if (nowCount >= RECENT_MIN_GENRE_FILMS && gap >= RECENT_MIN_SHARE_GAP && (!rising || gap > rising.gap)) {
      rising = { genre, gap, nowCount, thenShare };
    }
    if (thenShare >= 0.15 && gap <= -RECENT_MIN_SHARE_GAP && (!falling || gap < falling.gap)) {
      falling = { genre, gap, nowCount, thenShare };
    }
  }

  // Ratings over the window only, against your overall average.
  const recentRatings = ratedFilms(window.rows).map((r) => r.rating);
  const recentMean = recentRatings.length >= 5 ? mean(recentRatings) : null;
  const ratingGap = recentMean !== null && userMean !== null ? recentMean - userMean : null;

  const parts = [];
  const shift = rising || falling;
  if (shift) {
    parts.push(`you've watched ${rising ? 'more' : 'less'} ${shift.genre} than usual `
      + `(${shift.nowCount} of your ${recent.total} films, against ${Math.round(shift.thenShare * 100)}% before)`);
  }
  if (ratingGap !== null && Math.abs(ratingGap) >= RECENT_MIN_RATING_GAP) {
    parts.push(`you've been rating ${ratingGap > 0 ? 'higher' : 'lower'} than usual `
      + `(${starText(recentMean)} against your ${starText(userMean)} average)`);
  }
  if (!parts.length) return null;
  return `Over ${window.words}, ${parts.join(', and ')}.`;
}

/** The decade you rate highest, weighted so a handful of films cannot win it. */
function buildDecadeLine(rated, userMean) {
  if (userMean === null) return null;
  const stats = new Map();
  for (const film of rated) {
    const decade = decadeOf(film.year);
    if (!decade) continue;
    const s = stats.get(decade) || { n: 0, sum: 0 };
    s.n += 1;
    s.sum += film.rating;
    stats.set(decade, s);
  }
  let best = null;
  for (const [decade, s] of stats) {
    if (s.n < 5) continue;
    const weighted = shrinkToward(s.sum, s.n, userMean) - userMean;
    if (weighted >= MEANINGFUL_GAP && (!best || weighted > best.weighted)) best = { decade, weighted, ...s };
  }
  return best
    ? `The ${best.decade} are your best decade: ${starText(best.sum / best.n)} on average over ${best.n} films.`
    : null;
}

/** The director or actor who most reliably lands for you. */
function buildSureThingLine(sureThings) {
  const top = sureThings?.people?.[0];
  if (!top) return null;
  const who = top.role === 'director' ? `${top.label}'s films` : `Films with ${top.label}`;
  return `${who} rarely miss: ${top.hits} of ${top.films} at ${starText(sureThings.hitLine)} or more.`;
}

/** A gap from the crowd the opening sentence did not already name. */
function buildCrowdLine(crowd, alreadySaid) {
  const pick = [...(crowd?.above || []), ...(crowd?.below || [])]
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .find((e) => !alreadySaid.includes(e.label));
  if (!pick) return null;
  const subject = pick.kind === 'director' ? `${pick.label}'s films`
    : pick.kind === 'decade' ? `films from the ${pick.label}`
      : pick.kind === 'language' ? `${pick.label}-language films`
        : `${pick.label} films`;
  return `You rate ${subject} ${gapText(pick.delta)} ${pick.delta > 0 ? 'above' : 'below'} the crowd, `
    + `over ${pick.films} films.`;
}

/**
 * Several true things rather than one, for the card to step through.
 *
 * The first is the original summary, so nothing that read well is lost; the
 * "lately" line follows it, because it is the one that changes from month to
 * month. Every sentence restates something the page shows further down.
 */
function buildTasteLines(rows, rated, userMean, { tasteLine, crowd, sureThings }, now) {
  const lines = [
    tasteLine,
    buildRecentLine(rows, userMean, now),
    buildSureThingLine(sureThings),
    buildDecadeLine(rated, userMean),
    buildCrowdLine(crowd, tasteLine || ''),
  ];
  return lines.filter(Boolean);
}

/**
 * Everything the overview leads with. `context` carries the watchlist and
 * Discover history read alongside the diary; both are optional and every
 * block that needs them drops out when they are missing.
 */
function buildInsights(rows, summary, context = {}) {
  const rated = ratedFilms(rows);
  if (rated.length < 5) return null;
  const userMean = summary.meanRating;
  const offset = summary.tasteOffset;

  const model = buildTasteModel(rated, summary);
  const picks = buildPicks(model, context.watchlist || [], userMean);
  const genres = buildGenreScorecard(rows, rated, userMean);
  const crowd = buildCrowdSplits(rated, offset);
  const ratingStyle = buildRatingStyle(rated, offset);
  const tasteLine = buildTasteLine(genres, crowd);
  const sureThings = buildSureThings(rated, userMean);

  return {
    tasteLine,
    tasteLines: buildTasteLines(rows, rated, userMean, { tasteLine, crowd, sureThings }, context.now),
    genres,
    crowd,
    sureThings,
    blindSpots: buildBlindSpots(rows, rated, userMean, picks),
    picks: picks ? picks.payload : null,
    ratingStyle,
    genrePairs: buildGenrePairs(rated, userMean),
    savedVsWatched: buildSavedVsWatched(rows, context.watchlist || []),
    services: buildServiceTally(picks, userMean),
    hiddenThreads: buildHiddenThreads(rows, rated),
    genreBests: buildGenreBests(rated),
    likesVsStars: buildLikesVsStars(rows, rated),
    surprises: buildSurprises(model),
    sequels: buildSequels(rated),
    facts: buildFacts(rows, rated, ratingStyle),
    discover: buildDiscoverPasses(context.swipes || []),
    themes: buildThemes(rated, userMean),
  };
}

/** A query that answers an empty list when its table does not exist yet. */
async function allOrNone(db, sql, params) {
  try { return await all(db, sql, params); } catch { return []; }
}

const parseList = (json) => {
  try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
};

/**
 * Unwatched films on your watchlist, described the way a diary row is so the
 * taste model can score them. Read from caches only — the details a lookup has
 * already stored, and where each title streams as of the last My List refresh —
 * so the overview never waits on the network.
 */
async function readWatchlistCandidates(db, userId, diaryRows) {
  const saved = new Map();
  for (const row of await allOrNone(db,
    `SELECT item_id, title, poster_url FROM watchlist_items
      WHERE user_id = ? AND item_id LIKE 'movie-%'`, [userId])) {
    saved.set(row.item_id, { itemId: row.item_id, name: row.title, year: null, posterUrl: row.poster_url });
  }
  for (const row of await allOrNone(db,
    `SELECT name, year, item_id FROM letterboxd_entries
      WHERE user_id = ? AND source = 'watchlist' AND item_id LIKE 'movie-%'`, [userId])) {
    if (!saved.has(row.item_id)) saved.set(row.item_id, { itemId: row.item_id, name: row.name, year: row.year, posterUrl: null });
  }
  if (!saved.size) return [];

  const seen = new Set(diaryRows.map((r) => r.itemId).filter(Boolean));
  for (const row of await allOrNone(db, 'SELECT item_id FROM watched_items WHERE user_id = ?', [userId])) {
    seen.add(row.item_id);
  }
  const ids = [...saved.keys()].filter((id) => !seen.has(id));
  if (!ids.length) return [];

  const details = new Map();
  const streaming = new Map();
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const marks = chunk.map(() => '?').join(',');
    const tmdbIds = chunk.map((id) => Number(id.slice(6)));
    for (const row of await allOrNone(db,
      `SELECT d.tmdb_id, d.payload_json, tr.rating_imdb_num AS crowd_rating
         FROM title_details_cache d
         LEFT JOIN title_ratings tr ON tr.imdb_id = d.imdb_id
        WHERE d.media_type = 'movie' AND d.tmdb_id IN (${marks})`, tmdbIds)) {
      try { details.set(`movie-${row.tmdb_id}`, { payload: JSON.parse(row.payload_json), crowd: row.crowd_rating }); }
      catch { /* an unreadable payload is treated as absent */ }
    }
    for (const row of await allOrNone(db,
      `SELECT item_id, title, poster_url, year, tmdb_rating, original_language, genres_json, available_on_json
         FROM watchlist_streaming_cache WHERE user_id = ? AND item_id IN (${marks})`,
      [String(userId), ...chunk])) {
      streaming.set(row.item_id, row);
    }
  }

  return ids.map((id) => {
    const base = saved.get(id);
    const found = details.get(id);
    const d = found?.payload || null;
    const s = streaming.get(id) || null;
    const year = Number((d?.releaseDate || '').slice(0, 4)) || Number(s?.year) || base.year || null;
    const streamCrowd = typeof s?.tmdb_rating === 'number' && s.tmdb_rating > 0 ? s.tmdb_rating / 2 : null;
    return {
      itemId: id,
      name: d?.title || s?.title || base.name || 'Untitled',
      year,
      posterUrl: d?.posterUrl || s?.poster_url || base.posterUrl || null,
      genres: d?.genres || parseList(s?.genres_json),
      directors: toPeople(d?.directors),
      cast: toPeople(billedCast(d?.cast)),
      language: d?.originalLanguage || s?.original_language || null,
      countries: d?.productionCountries || [],
      crowdRating: pickCrowdRating(found?.crowd, d) ?? streamCrowd,
      streamingOn: parseList(s?.available_on_json),
      availabilityKnown: Boolean(s),
    };
  });
}

/** Discover swipes, with the genres stored alongside each. */
async function readSwipes(db, userId) {
  const rows = await allOrNone(db,
    'SELECT direction, genres_json FROM discovery_swipes WHERE user_id = ?', [userId]);
  return rows.map((row) => ({ direction: row.direction, genres: parseList(row.genres_json) }));
}

/**
 * The payload for one lens over one filtered slice of the history.
 *
 * Two things changed here. Sections are now conditional on the dimension, so a
 * reader who asked about directors is not handed genre charts to scroll past;
 * and everything is computed over the filtered rows, so narrowing to Japanese
 * films re-answers every question rather than just hiding rows.
 *
 * `coverage` still comes first, because the page has to be able to say what it
 * has not resolved yet rather than quietly under-reporting.
 */
async function computeAnalytics(db, userId, options = {}) {
  const dimension = DIMENSIONS[options.dimension] ? options.dimension : DEFAULT_DIMENSION;
  const applied = options.filters || {};
  const sort = SORTS[options.sort] ? options.sort : DEFAULT_SORT;
  // Clamped rather than rejected: a floor of 400 would empty every list, and a
  // stale bookmark should still return a page.
  const minFilms = Math.min(Math.max(Math.trunc(Number(options.minFilms) || 1), 1), 50);

  const allRows = await readDiary(db, userId);
  const rows = applyFilters(allRows, applied);
  // Read on every lens, not just the overview that renders the card: the
  // resolve button lives on all of them and has to know about this work.
  const watchlistRows = await readWatchlist(db, userId);

  const films = new Set(rows.map((r) => r.filmKey));
  const resolvedFilms = new Set(rows.filter((r) => r.resolved).map((r) => r.filmKey));
  // Films the lookup has already given its final answer on: TMDB had nothing
  // under that name and year (the empty-string marker), or the only match was a
  // series, which has no entry in the film details cache. Counting these as
  // pending would leave the page permanently offering a lookup that can never
  // move, so they are reported on their own line instead.
  const unmatchedFilms = new Set(
    rows
      .filter((r) => !r.resolved && r.itemId !== null && !String(r.itemId).startsWith('movie-'))
      .map((r) => r.filmKey)
  );
  for (const key of resolvedFilms) unmatchedFilms.delete(key);

  const summary = buildSummary(rows);
  const overallMean = summary.meanRating;

  const payload = {
    dimension,
    // Every lens the client may offer, named by the server so the two cannot
    // drift out of step.
    dimensions: Object.entries(DIMENSIONS).map(([id, spec]) => ({
      id, title: spec.title, needsLookup: Boolean(spec.needsResolved),
    })),
    // At payload level as well as on the breakdown, because the overview has no
    // breakdown of its own and still orders every one of its lists by this.
    sort,
    sorts: Object.entries(SORTS).map(([id, spec]) => ({
      id, title: spec.title, needsRating: Boolean(spec.needsRating),
    })),
    minFilms,
    filters: {
      // Given the whole history rather than the filtered slice: a person filter
      // is labelled from a row carrying that id, and the filtered slice always
      // contains one, but the unfiltered set is the safer source when several
      // filters interact.
      applied: describeApplied(applied, allRows),
      // Counted against the whole history, minus each facet's own filter.
      available: buildFacets(allRows, applied),
    },
    // What the filters did, so the page can say "412 of 1,782 films" rather
    // than looking like the library shrank.
    scope: {
      films: films.size,
      filmsTotal: countFilms(allRows),
      filtered: Object.keys(applied).length > 0,
    },
    coverage: {
      films: films.size,
      resolved: resolvedFilms.size,
      pending: films.size - resolvedFilms.size - unmatchedFilms.size,
      unmatched: unmatchedFilms.size,
      // Saved films waiting on a search. Reported separately because they are
      // not history and no section here counts them — but the same button
      // resolves both, and a user who imported only a watchlist would otherwise
      // see nothing to press.
      pendingWatchlist: countUnresolvedWatchlist(watchlistRows),
      // The sections below that need TMDB; everything else works regardless.
      needsResolution: ['genres', 'directors', 'cast', 'affinity', 'runtime'],
    },
    // The headline numbers stay on every lens: they are the context the rest
    // of the view is read against, and they cost nothing to compute.
    summary,
    breakdown: buildBreakdown(dimension, rows, overallMean, sort, minFilms),
    rating: null,
    eras: null,
    collection: null,
    highlights: null,
    quadrant: null,
    mosaic: null,
    watchlist: null,
    profile: null,
    // The overview's answers — see `buildInsights`.
    insights: null,
  };

  // The posters and the quadrant belong to the overview — the lens people land
  // on — and the quadrant is repeated on the genre lens it is built from.
  // The mosaic rides on every lens, not just the overview: it is a couple of
  // dozen small rows, and the share card is built from whatever lens the reader
  // happens to be on — a card with no artwork would be a poor one.
  // Still computed on every lens, but no longer rendered on the page: the share
  // card is built from whichever lens the reader is on, and a card with no
  // artwork on it would be a poor one. The page itself now shows `profile`,
  // which answers something a wall of favourites could not.
  payload.mosaic = buildMosaic(rows);
  if (dimension === 'overview') {
    payload.profile = buildProfile(rows);
    payload.watchlist = buildWatchlist(watchlistRows, allRows);
    // The watchlist is matched against the whole history, not the filtered
    // slice: narrowing to Japanese films should not offer what you have
    // already seen in English as something to watch.
    payload.insights = buildInsights(rows, summary, {
      watchlist: await readWatchlistCandidates(db, userId, allRows),
      swipes: await readSwipes(db, userId),
    });
  }
  if (dimension === 'overview' || dimension === 'genres') {
    payload.quadrant = buildQuadrant(rows);
  }

  // Ratings, and the overview that leads with them.
  if (dimension === 'overview' || dimension === 'ratings') {
    payload.rating = buildRating(rows);
  }
  // The decade lens is the one place the release-year spread and the gap
  // between release and viewing belong.
  if (dimension === 'decades') {
    payload.eras = buildEras(rows);
  }
  if (dimension === 'tags') {
    payload.collection = buildCollection(rows);
  }
  // The overview's job is to point at the other lenses, so it carries the top
  // of each rather than a full ranking of any.
  if (dimension === 'overview') {
    const top = (id) => {
      // The overview honours the chosen ordering too, so "top five of every
      // lens, by rating" is one control rather than twelve visits.
      const b = buildBreakdown(id, rows, overallMean, sort, minFilms);
      if (!b || !b.entries.length) return null;
      return { id, title: b.title, entries: b.entries.slice(0, HIGHLIGHT_DEPTH) };
    };
    // Every lens, not a hand-picked five. The overview's job is to point at the
    // rest of the page, and leaving writers, studios and themes out of it meant
    // the lenses added most recently were the ones nothing pointed at. An empty
    // one drops out rather than showing a heading with nothing under it, so a
    // history with no lookups still gets a short, honest page.
    payload.highlights = Object.keys(DIMENSIONS)
      .filter((id) => DIMENSIONS[id].keysOf)
      .map(top)
      .filter(Boolean);
  }

  return payload;
}

/** Where each role lives on a diary row, for the person page. */
const PERSON_ROLE_LISTS = {
  director: (r) => r.directors,
  actor: (r) => r.cast,
  writer: (r) => r.writers,
  cinematographer: (r) => r.cinematographers,
  composer: (r) => r.composers,
};

/**
 * The films in a history that one person made, with your rating of each: the
 * person page's "You've seen" list. Opened from a lens, only that role counts
 * (an actor-director's acting from the Cast lens, their directing from the
 * Directors lens), on the same credits the lenses count. Opened from a film's
 * cast, every role does.
 *
 * `personId` matches resolved credits; `name` matches only the ones the import
 * could not tie to an id, since two people can share a name.
 */
function personHistory(rows, { personId = null, name = null, role = null } = {}) {
  const lists = PERSON_ROLE_LISTS[role] ? [PERSON_ROLE_LISTS[role]] : Object.values(PERSON_ROLE_LISTS);
  const idKey = personId ? `p:${personId}` : null;
  const wantedName = name ? String(name).trim().toLowerCase() : null;
  const isThem = (p) => (idKey && p.key === idKey)
    || (wantedName && p.key.startsWith('n:') && p.label.toLowerCase() === wantedName);
  const films = new Map();
  for (const row of rows) {
    if (!lists.some((of) => (of(row) || []).some(isThem))) continue;
    const existing = films.get(row.filmKey);
    // Your current rating of a film is its latest one, as on the rest of the page.
    if (!existing
      || (row.rating !== null && (existing.rating === null || (row.watchedOn || '') >= (existing.watchedOn || '')))) {
      films.set(row.filmKey, row);
    }
  }
  const entries = [...films.values()].map((r) => ({
    name: r.name,
    year: r.year || null,
    rating: r.rating,
    liked: r.isLiked,
    posterUrl: r.posterUrl || null,
    tmdbId: /^movie-\d+$/.test(r.itemId || '') ? Number(r.itemId.slice(6)) : null,
  }));
  entries.sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1) || (b.year || 0) - (a.year || 0)
    || String(a.name).localeCompare(String(b.name)));
  const ratings = entries.filter((e) => e.rating !== null).map((e) => e.rating);
  return { films: entries.length, rated: ratings.length, meanRating: round(mean(ratings)), entries };
}

/** Your current rating of every film in a history, by TMDB movie id. */
function ratingsByMovie(rows) {
  const out = new Map();
  for (const row of ratedFilms(rows)) {
    if (/^movie-\d+$/.test(row.itemId || '')) out.set(Number(row.itemId.slice(6)), row.rating);
  }
  return out;
}

module.exports = {
  personHistory,
  ratingsByMovie,
  parseFilters,
  toPeople,
  DIMENSIONS,
  ensureAnalyticsTables,
  computeAnalytics,
  readDiary,
  invalidateDiary,
  buildSummary,
  buildRating,
  buildEras,
  buildCollection,
  buildProfile,
  buildInsights,
  buildBreakdown,
  buildSureThings,
  billedCast,
  CAST_BILLING_DEPTH,
  MIN_FILMS_FOR_AFFINITY,
};
