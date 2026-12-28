'use strict';

/**
 * Tonight: "what should we watch?" answered from the reader's own services.
 *
 * Two ways in, one engine:
 *
 *   - The slate. Genre, running time, who is watching, and mood. Every one of
 *     those is a rule over data the catalog already has, so it works with no
 *     model at all and costs nothing to ask.
 *   - Ask. A sentence ("something tense, not horror, under two hours") that a
 *     model turns into the same slate, then chooses from the candidates the
 *     slate found and says why. The model never invents titles: it picks from
 *     a list the server built, by id, and anything it returns that is not on
 *     that list is thrown away.
 *
 * Mood is read from genres for now. "Light-hearted" means comedies, animation
 * and romance rise and horror sinks — honest about what it is, and the reason
 * line says so ("Light-hearted: Comedy") rather than pretending to more.
 */

const ai = require('./ai');
const { buildTasteProfile, scoreCandidate, blendWeight } = require('./discovery');
const { readDiary } = require('./analytics');

// The same minimum-rating rule the catalog uses, required lazily for the same
// reason readCachedCatalog is: catalogCache is the schema bootstrap.
function normalizeRatingFilter(input) {
  return require('./catalogCache').normalizeRatingFilter(input);
}

// TV and film use different genre names for the same shelf ("Science Fiction"
// on a film, "Sci-Fi & Fantasy" on a series), so every rule below lists both.
const RUNTIME_BANDS = {
  short: { min: null, max: 89, label: 'under 90 minutes' },
  feature: { min: 90, max: 150, label: 'about two hours' },
  epic: { min: 150, max: null, label: 'two and a half hours or more' },
};

const CREW_RULES = {
  solo: { prefer: [], avoid: [], exclude: [], label: 'Solo' },
  date: {
    prefer: ['Romance', 'Comedy', 'Drama'],
    avoid: ['Horror', 'War', 'War & Politics'],
    exclude: [],
    label: 'Date night',
  },
  family: {
    prefer: ['Family', 'Animation', 'Adventure', 'Comedy', 'Fantasy', 'Kids', 'Action & Adventure'],
    avoid: [],
    // Hard rules: nobody asking for a family film wants to be shown a horror.
    exclude: ['Horror', 'Thriller', 'Crime', 'War', 'War & Politics'],
    label: 'Family',
  },
  friends: {
    prefer: ['Comedy', 'Action', 'Horror', 'Thriller', 'Adventure', 'Action & Adventure'],
    avoid: [],
    exclude: [],
    label: 'Friends',
  },
};

const TONE_RULES = {
  light: {
    prefer: ['Comedy', 'Animation', 'Family', 'Romance', 'Adventure', 'Music', 'Kids'],
    avoid: ['Horror', 'Thriller', 'Crime', 'War', 'War & Politics'],
    label: 'Light-hearted',
  },
  dark: {
    prefer: ['Thriller', 'Horror', 'Crime', 'Mystery', 'War', 'War & Politics', 'Drama'],
    avoid: ['Comedy', 'Family', 'Animation', 'Kids'],
    label: 'Dark',
  },
};

const SCALE_RULES = {
  cosy: {
    prefer: ['Drama', 'Romance', 'Comedy', 'Documentary', 'Animation', 'Family'],
    avoid: ['War', 'War & Politics', 'Action', 'Action & Adventure'],
    label: 'Cosy',
  },
  epic: {
    prefer: ['Action', 'Adventure', 'Science Fiction', 'Fantasy', 'War', 'History',
      'Action & Adventure', 'Sci-Fi & Fantasy', 'War & Politics', 'Western'],
    avoid: [],
    label: 'Epic',
  },
};

const KNOWN_GENRES = [
  'Action', 'Adventure', 'Animation', 'Comedy', 'Crime', 'Documentary', 'Drama',
  'Family', 'Fantasy', 'History', 'Horror', 'Music', 'Mystery', 'Romance',
  'Science Fiction', 'Thriller', 'War', 'Western',
  'Action & Adventure', 'Kids', 'Sci-Fi & Fantasy', 'War & Politics',
];

const PREFER_BONUS = 0.35;
const AVOID_PENALTY = 0.6;
const WATCHLIST_BONUS = 0.4;
const HIDDEN_GEM_MIN_RATING = 7.0;
const HIDDEN_GEM_MAX_VOTES = 1500;
const DEFAULT_LIMIT = 8;
const POOL_SIZE = 400;
const ASK_CANDIDATES = 30;
const ASK_PICKS = 5;

function pickEnum(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

/** A slate from whatever arrived, with anything unrecognised dropped. */
function normalizeSlate(input = {}) {
  const genres = Array.isArray(input.genres)
    ? [...new Set(input.genres.filter((g) => KNOWN_GENRES.includes(g)))]
    : [];
  return {
    genres,
    runtime: pickEnum(input.runtime, ['any', ...Object.keys(RUNTIME_BANDS)], 'any'),
    crew: pickEnum(input.crew, ['any', ...Object.keys(CREW_RULES)], 'any'),
    tone: pickEnum(input.tone, ['any', ...Object.keys(TONE_RULES)], 'any'),
    scale: pickEnum(input.scale, ['any', ...Object.keys(SCALE_RULES)], 'any'),
    mediaType: pickEnum(input.mediaType, ['all', 'movie', 'tv'], 'all'),
    // { source, value } or null. Set from the slate only; Ask leaves it alone.
    minRating: normalizeRatingFilter(input.minRating),
    // Released in this year or later, or null for any year.
    yearMin: normalizeYear(input.yearMin),
  };
}

/** A four-digit year the catalog could hold, or null. */
function normalizeYear(value) {
  const year = typeof value === 'number' ? value : parseInt(value, 10);
  return Number.isInteger(year) && year >= 1870 && year <= 2100 ? year : null;
}

function crowdRating(item) {
  const imdb = item.ratings?.imdb ? parseFloat(item.ratings.imdb) : null;
  const tmdb = typeof item.ratings?.tmdb === 'number' ? item.ratings.tmdb : null;
  const value = Number.isFinite(imdb) ? imdb : tmdb;
  return Number.isFinite(value) ? value : null;
}

/** Well rated, little seen. Both halves have to hold. */
function isHiddenGem(item) {
  const rating = crowdRating(item);
  const votes = item.tmdbVoteCount;
  return rating !== null && rating >= HIDDEN_GEM_MIN_RATING
    && Number.isFinite(votes) && votes > 0 && votes < HIDDEN_GEM_MAX_VOTES;
}

function formatRuntime(minutes) {
  if (!minutes) return null;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

/**
 * Score one title against the slate on top of the reader's taste.
 *
 * Returns null for a title the slate rules out entirely.
 */
function scoreForSlate(item, slate, profile, { onWatchlist = false } = {}) {
  const genres = item.genres || [];
  const has = (list) => genres.filter((g) => list.includes(g));

  const crew = CREW_RULES[slate.crew];
  if (crew && has(crew.exclude).length) return null;

  const taste = scoreCandidate(item, profile, ['genres', 'languages', 'decades']);
  let score = taste.score;
  const why = [];

  const moodRules = [TONE_RULES[slate.tone], SCALE_RULES[slate.scale], crew].filter(Boolean);
  for (const rule of moodRules) {
    const preferred = has(rule.prefer);
    const avoided = has(rule.avoid);
    // Capped at two matches: a film tagged with five comedy-adjacent genres is
    // not five times as light-hearted.
    score += Math.min(preferred.length, 2) * PREFER_BONUS;
    score -= avoided.length ? AVOID_PENALTY : 0;
    if (preferred.length && rule.label !== 'Solo') why.push(`${rule.label}: ${preferred[0]}`);
  }

  if (onWatchlist) {
    score += WATCHLIST_BONUS;
    why.unshift('On your watchlist');
  }

  const personal = taste.reasons[0];
  if (personal) why.push(`${personal.value}: ${personal.detail}`);

  const runtimeText = formatRuntime(item.runtime);
  if (runtimeText && slate.runtime !== 'any') why.push(runtimeText);

  const rating = crowdRating(item);
  if (rating !== null && rating >= 7.5) why.push(`Rated ${rating.toFixed(1)}`);

  return { score, why: why.slice(0, 3) };
}

function toPick(entry, rank) {
  const item = entry.item;
  return {
    rank,
    itemId: item.id,
    title: item.title,
    year: item.year,
    mediaType: item.mediaType,
    posterUrl: item.posterUrl,
    overview: item.overview,
    genres: item.genres || [],
    runtime: item.runtime || null,
    availableOn: item.availableOn || [],
    purchaseOn: item.purchaseOn || [],
    ratings: item.ratings || null,
    why: entry.why,
    hiddenGem: isHiddenGem(item),
    onWatchlist: Boolean(entry.onWatchlist),
  };
}

/** Fisher–Yates over a copy, with an injectable source of randomness. */
function shuffled(list, random) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Every candidate that survives the slate, best first.
 *
 * Shared by the slate route and by Ask, which hands the top of this list to
 * the model as the only titles it may choose from.
 */
async function rankCandidates(db, userId, { scopeKey, platforms, slate, hideWatched = true, exclude = [] }) {
  const { readCachedCatalog } = require('./catalogCache');
  const band = RUNTIME_BANDS[slate.runtime];

  const { items } = await readCachedCatalog(db, {
    scopeKey,
    mediaType: slate.mediaType,
    sortBy: 'popularity',
    page: 1,
    pageSize: POOL_SIZE,
    serviceFilters: platforms,
    genreFilters: slate.genres,
    runtimeMin: band?.min ?? null,
    runtimeMax: band?.max ?? null,
    minRating: slate.minRating,
    yearMin: slate.yearMin,
    excludeWatchedForUserId: hideWatched ? userId : null,
  });

  const [diary, passed, watchlist] = await Promise.all([
    readDiary(db, userId),
    all(db, "SELECT item_id FROM discovery_swipes WHERE user_id = ? AND direction = 'left'", [userId]),
    all(db, 'SELECT item_id FROM watchlist_items WHERE user_id = ?', [userId]),
  ]);
  const profile = buildTasteProfile(diary);
  const skip = new Set([...exclude, ...passed.map((r) => r.item_id)]);
  const onWatchlist = new Set(watchlist.map((r) => r.item_id));

  const ranked = [];
  for (const item of items) {
    if (skip.has(item.id)) continue;
    const scored = scoreForSlate(item, slate, profile, { onWatchlist: onWatchlist.has(item.id) });
    if (!scored) continue;
    ranked.push({ item, ...scored, onWatchlist: onWatchlist.has(item.id) });
  }
  ranked.sort((a, b) => b.score - a.score);
  return { ranked, profile, poolSize: items.length };
}

function describeBasis(profile) {
  const weight = blendWeight(profile);
  return weight === 0 ? 'crowd' : weight < 1 ? 'blended' : 'diary';
}

/** The slate route. */
async function tonightPicks(db, userId, {
  scopeKey, platforms, slate: rawSlate, hideWatched = true, exclude = [],
  surprise = false, limit = DEFAULT_LIMIT, random = Math.random,
}) {
  const slate = normalizeSlate(rawSlate);
  const { ranked, profile, poolSize } = await rankCandidates(db, userId, {
    scopeKey, platforms, slate, hideWatched, exclude,
  });

  // Surprise me draws from the strongest few dozen rather than the whole
  // pool: a surprise should still be a good one.
  const ordered = surprise ? shuffled(ranked.slice(0, limit * 4), random) : ranked;
  const picks = ordered.slice(0, limit).map((entry, i) => toPick(entry, i + 1));
  const gems = ranked.filter((entry) => isHiddenGem(entry.item))
    .slice(0, limit)
    .map((entry, i) => toPick(entry, i + 1));

  return { slate, picks, gems, basis: describeBasis(profile), poolSize };
}

// ── Ask ─────────────────────────────────────────────────────────────────────

const PARSE_SCHEMA = {
  type: 'object',
  properties: {
    genres: { type: 'array', items: { type: 'string', enum: KNOWN_GENRES } },
    runtime: { type: 'string', enum: ['any', 'short', 'feature', 'epic'] },
    crew: { type: 'string', enum: ['any', 'solo', 'date', 'family', 'friends'] },
    tone: { type: 'string', enum: ['any', 'light', 'dark'] },
    scale: { type: 'string', enum: ['any', 'cosy', 'epic'] },
    mediaType: { type: 'string', enum: ['all', 'movie', 'tv'] },
  },
  required: ['genres', 'runtime', 'crew', 'tone', 'scale', 'mediaType'],
  additionalProperties: false,
};

const PARSE_SYSTEM = `You turn a viewer's description of what they want to watch tonight into filters for a streaming catalog.

Filters:
- genres: only genres the viewer clearly asks for. Leave empty when they name none; an empty list means any genre. Use film genre names for films and the series names ("Sci-Fi & Fantasy", "Action & Adventure", "War & Politics", "Kids") when they want a series.
- runtime: "short" is under 90 minutes, "feature" is about two hours, "epic" is two and a half hours or more. "any" unless they mention length or time available.
- crew: who is watching. "any" unless they say.
- tone: "light" for funny, feel-good or easy; "dark" for tense, bleak, scary or heavy. "any" otherwise.
- scale: "cosy" for small, intimate or comforting; "epic" for big, sweeping or spectacular. "any" otherwise.
- mediaType: "movie" for a film, "tv" for a series, "all" when they do not say.

Something the viewer says they do not want is not a genre to include. When unsure, choose "any".`;

const PICK_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    picks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['id', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['summary', 'picks'],
  additionalProperties: false,
};

const PICK_SYSTEM = `You help a viewer choose what to watch tonight from a list of titles available on their streaming services.

Choose up to ${ASK_PICKS} titles from the list that best match what they asked for, best first. Use only ids that appear in the list. Skip anything that clashes with what they said they do not want.

For each pick, write one short sentence (under 20 words) on why it fits their request, drawn from the title's details in the list. Do not invent plot points, cast or awards that the list does not mention.

Also write a one-sentence summary of what you looked for.`;

function describeCandidate(entry) {
  const item = entry.item;
  const parts = [
    `id: ${item.id}`,
    `title: ${item.title}${item.year ? ` (${item.year})` : ''}`,
    `type: ${item.mediaType === 'tv' ? 'series' : 'film'}`,
    `genres: ${(item.genres || []).join(', ') || 'unknown'}`,
  ];
  const runtime = formatRuntime(item.runtime);
  if (runtime) parts.push(`runtime: ${runtime}`);
  const rating = crowdRating(item);
  if (rating !== null) parts.push(`rating: ${rating.toFixed(1)}/10`);
  if (item.overview) parts.push(`about: ${item.overview.slice(0, 220)}`);
  return parts.join(' | ');
}

/**
 * Ask: a sentence in, picks with reasons out.
 *
 * Two small model calls rather than one large one. The first only reads the
 * sentence; the server then does what it is good at, narrowing a catalog of
 * thousands to thirty that fit; the second only chooses among those thirty.
 * Neither call sees who the reader is — only their sentence and the titles.
 */
async function askTonight(db, userId, {
  text, scopeKey, platforms, hideWatched = true, exclude = [],
}) {
  const sentence = String(text || '').trim().slice(0, 500);
  if (!sentence) throw new ai.AiError('invalid_input', 'Say what you are in the mood for.');

  const parsed = await ai.callStructured(db, {
    userId,
    feature: 'tonight_parse',
    system: PARSE_SYSTEM,
    prompt: sentence,
    schema: PARSE_SCHEMA,
    maxTokens: 400,
  });
  const slate = normalizeSlate(parsed);

  let { ranked, profile, poolSize } = await rankCandidates(db, userId, {
    scopeKey, platforms, slate, hideWatched, exclude,
  });

  // A slate read too narrowly can rule out everything. Loosen it the way a
  // person would — drop the genres first, then the running time — rather than
  // come back empty-handed.
  let loosened = false;
  if (!ranked.length && (slate.genres.length || slate.runtime !== 'any')) {
    const looser = { ...slate, genres: [], runtime: 'any' };
    ({ ranked, profile, poolSize } = await rankCandidates(db, userId, {
      scopeKey, platforms, slate: looser, hideWatched, exclude,
    }));
    loosened = true;
  }

  const candidates = ranked.slice(0, ASK_CANDIDATES);
  const gems = ranked.filter((entry) => isHiddenGem(entry.item))
    .slice(0, DEFAULT_LIMIT)
    .map((entry, i) => toPick(entry, i + 1));
  const result = { slate, loosened, gems, basis: describeBasis(profile), poolSize };

  if (!candidates.length) {
    return { ...result, picks: [], summary: null, aiPicked: false };
  }

  let choice = null;
  try {
    choice = await ai.callStructured(db, {
      userId,
      feature: 'tonight_pick',
      system: PICK_SYSTEM,
      prompt: `What they asked for: ${sentence}\n\nTitles available to them:\n${candidates.map(describeCandidate).join('\n')}`,
      schema: PICK_SCHEMA,
      maxTokens: 900,
    });
  } catch (error) {
    // The sentence was understood; only the choosing failed. The ranked list
    // is a perfectly good answer to fall back on.
    if (!(error instanceof ai.AiError)) throw error;
  }

  const byId = new Map(candidates.map((entry) => [entry.item.id, entry]));
  const seen = new Set();
  const chosen = [];
  for (const pick of choice?.picks || []) {
    const entry = byId.get(pick?.id);
    // Only titles the server offered, once each. A model that names something
    // else — a film it remembers, an id it garbled — is ignored, not trusted.
    if (!entry || seen.has(pick.id)) continue;
    seen.add(pick.id);
    const reason = String(pick.reason || '').trim().slice(0, 200);
    chosen.push({ ...entry, why: reason ? [reason, ...entry.why].slice(0, 3) : entry.why });
    if (chosen.length >= ASK_PICKS) break;
  }

  if (!chosen.length) {
    return {
      ...result,
      picks: candidates.slice(0, ASK_PICKS).map((entry, i) => toPick(entry, i + 1)),
      summary: null,
      aiPicked: false,
    };
  }
  return {
    ...result,
    picks: chosen.map((entry, i) => toPick(entry, i + 1)),
    summary: choice?.summary ? String(choice.summary).trim().slice(0, 300) : null,
    aiPicked: true,
  };
}

function all(db, sql, params = []) {
  return new Promise((resolve, reject) =>
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
}

module.exports = {
  tonightPicks,
  askTonight,
  normalizeSlate,
  isHiddenGem,
  scoreForSlate,
  RUNTIME_BANDS,
  KNOWN_GENRES,
  PARSE_SCHEMA,
  PICK_SCHEMA,
};
