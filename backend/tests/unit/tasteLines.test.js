'use strict';

/**
 * "Your taste in a sentence" used to be one sentence built from whole-history
 * averages, so it read the same on every visit. It is now several true
 * sentences, one of them about the last few months — the part that changes.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'taste-lines-secret';

const { buildInsights, buildSummary, toPeople } = require('../../analytics');

const NOW = new Date('2026-12-25T12:00:00Z');
let seq = 0;
const people = new Map();
/** One id per name, so a director is the same person across their films. */
const personId = (name) => {
  if (!people.has(name)) people.set(name, 5000 + people.size);
  return people.get(name);
};

function film(name, { rating, genres, watchedOn, year = 2000, director = `Director of ${name}` }) {
  seq += 1;
  return {
    name, year, filmKey: `${name.toLowerCase()}|${year}`, rating, watchedOn,
    isRewatch: false, isLiked: false, hasReview: false, tags: [],
    itemId: `movie-${seq}`, resolved: true, genres,
    directors: toPeople([{ id: personId(director), name: director }]), cast: [],
    writers: [], cinematographers: [], composers: [], studios: [], keywords: [], countries: [],
    language: 'en', runtime: 100, crowdRating: null, posterUrl: null, certification: null,
    collection: null, voteCount: null, budget: null, revenue: null, releaseDate: null,
  };
}

/** A settled history from 2024–25: dramas at 3, crime at 4.5. */
function olderHistory() {
  const rows = [];
  for (let i = 0; i < 24; i += 1) {
    rows.push(film(`Drama ${i}`, { rating: 3, genres: ['Drama'], watchedOn: `2025-0${(i % 9) + 1}-10` }));
  }
  for (let i = 0; i < 8; i += 1) {
    rows.push(film(`Crime ${i}`, { rating: 4.5, genres: ['Crime'], watchedOn: '2024-06-01', year: 1975 }));
  }
  return rows;
}

const lines = (rows) => buildInsights(rows, buildSummary(rows), { now: NOW }).tasteLines;

describe('taste lines', () => {
  test('keep the original summary first, and say more than one thing', () => {
    const rows = olderHistory();
    const insights = buildInsights(rows, buildSummary(rows), { now: NOW });
    expect(insights.tasteLines[0]).toBe(insights.tasteLine);
    expect(insights.tasteLines.length).toBeGreaterThan(1);
    expect(new Set(insights.tasteLines).size).toBe(insights.tasteLines.length);
  });

  test('say what has changed lately: more of a genre, and higher ratings', () => {
    const rows = olderHistory();
    for (let i = 0; i < 6; i += 1) {
      rows.push(film(`Horror ${i}`, { rating: 4.5, genres: ['Horror'], watchedOn: '2026-11-0' + (i + 1) }));
    }
    for (let i = 0; i < 4; i += 1) {
      rows.push(film(`New drama ${i}`, { rating: 4, genres: ['Drama'], watchedOn: '2026-12-1' + i }));
    }
    const recent = lines(rows).find((l) => l.startsWith('Over the last three months'));
    expect(recent).toMatch(/watched more Horror than usual \(6 of your 10 films, against 0% before\)/);
    expect(recent).toMatch(/rating higher than usual/);
  });

  test('widen to the last year when three months is too thin', () => {
    const rows = olderHistory().map((r) => ({ ...r, watchedOn: r.watchedOn.replace('2025', '2024') }));
    for (let i = 0; i < 9; i += 1) {
      rows.push(film(`Western ${i}`, { rating: 3, genres: ['Western'], watchedOn: '2026-03-1' + i }));
    }
    const recent = lines(rows).find((l) => l.startsWith('Over the last'));
    expect(recent).toMatch(/^Over the last year, you've watched more Western/);
  });

  test('say nothing about "lately" when there is no recent viewing', () => {
    expect(lines(olderHistory()).some((l) => l.startsWith('Over the last'))).toBe(false);
  });

  test('name the best decade, weighted so a handful of films cannot win it', () => {
    const rows = olderHistory();
    // Four perfect 1950s films: under the five-film floor, so they cannot take
    // it from eight 1970s crime films at 4.5 however well they are rated.
    for (let i = 0; i < 4; i += 1) {
      rows.push(film(`Old ${i}`, { rating: 5, genres: ['Drama'], watchedOn: '2024-01-0' + (i + 1), year: 1950 + i }));
    }
    expect(lines(rows)).toContain('The 1970s are your best decade: 4.5★ on average over 8 films.');
  });

  test('name the director who rarely misses', () => {
    const rows = olderHistory();
    for (let i = 0; i < 5; i += 1) {
      rows.push(film(`Steady ${i}`, { rating: 4.5, genres: ['Drama'], watchedOn: '2024-02-01', director: 'Steady Hand' }));
    }
    expect(lines(rows)).toContain("Steady Hand's films rarely miss: 5 of 5 at 4.0★ or more.");
  });
});
