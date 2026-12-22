'use strict';

/**
 * Small samples against bodies of work, and one person in two roles, on
 * made-up histories where the right order is known.
 */
const { buildBreakdown, buildSureThings, personHistory } = require('../../analytics');

let n = 0;
/** One rated viewing. `crowd` is on the same 5-star scale as `rating`. */
function film({ rating, crowd = null, directors = [], cast = [], ...rest }) {
  n += 1;
  return {
    name: `Film ${n}`, year: 2000 + (n % 20), filmKey: `film ${n}|${2000 + (n % 20)}`, itemId: `movie-${n}`,
    rating, crowdRating: crowd, resolved: true, isLiked: false, isRewatch: false, watchedOn: null,
    genres: [], directors, cast, writers: [], composers: [], cinematographers: [], ...rest,
  };
}
const person = (id, name = `Person ${id}`) => ({ key: `p:${id}`, label: name });
const times = (count, make) => Array.from({ length: count }, (_, i) => make(i));
/** Films by strangers that set the reader's average and their usual gap to the crowd. */
const filler = (count, rating, crowd = rating) =>
  times(count, () => film({ rating, crowd, directors: [person(9000 + n)] }));

describe('Above the crowd', () => {
  test('ranks a steady gap over many films above one film the crowd disliked', () => {
    const rows = [
      // One film, rated only half a star above a low crowd score.
      film({ rating: 3, crowd: 2.5, directors: [person(1, 'One Off')] }),
      // Ten films, each rated 0.7 above the crowd.
      ...times(10, () => film({ rating: 4.5, crowd: 3.8, directors: [person(2, 'Body Of Work')] })),
      ...filler(20, 3.5),
    ];
    const b = buildBreakdown('directors', rows, 3.5, 'vsCrowd', 1);
    expect(b.entries[0].label).toBe('Body Of Work');
    const oneOff = b.entries.find((e) => e.label === 'One Off');
    // The shown figure is the plain gap, film by film.
    expect(oneOff.crowdDelta).toBe(0.5);
  });
});

describe('Rated well above your average', () => {
  test('a long run of high ratings outranks three perfect scores', () => {
    const rows = [
      ...times(3, () => film({ rating: 5, directors: [person(3, 'Three Perfect')] })),
      ...times(15, () => film({ rating: 4.6, directors: [person(4, 'Fifteen Strong')] })),
      ...filler(40, 3.2),
    ];
    const b = buildBreakdown('directors', rows, 3.5, 'films', 1);
    expect(b.best.map((e) => e.label).slice(0, 2)).toEqual(['Fifteen Strong', 'Three Perfect']);
    // Still showing the real difference, not the weighted one.
    expect(b.best.find((e) => e.label === 'Three Perfect').delta).toBe(1.5);
  });
});

describe('Sure things', () => {
  test('ten hits in twelve outrank three in three for a reader who rarely gives a 4', () => {
    const rated = [
      ...times(3, () => film({ rating: 4.5, directors: [person(5, 'Short Record')] })),
      ...times(12, (i) => film({ rating: i < 10 ? 4.5 : 3, directors: [person(6, 'Long Record')] })),
      ...filler(40, 3),
    ];
    const mean = rated.reduce((s, f) => s + f.rating, 0) / rated.length;
    const sure = buildSureThings(rated, mean);
    expect(sure.people.map((p) => p.label).slice(0, 2)).toEqual(['Long Record', 'Short Record']);
  });
});

describe('A person in two roles', () => {
  const both = person(7, 'Actor Director');
  const directedOnly = film({ name: 'Directed', rating: 4, directors: [both] });
  const directedAndStarred = film({ name: 'Both', rating: 5, directors: [both], cast: [both] });
  const actedOnly = film({ name: 'Acted', rating: 2.5, directors: [person(70)], cast: [person(71), both] });
  const unrelated = film({ name: 'Other', rating: 3, directors: [person(72)] });
  const rows = [directedOnly, directedAndStarred, actedOnly, unrelated];
  const names = (h) => h.entries.map((e) => e.name);

  test('opened from Directors, only what they directed counts', () => {
    const h = personHistory(rows, { personId: 7, role: 'director' });
    expect(names(h)).toEqual(['Both', 'Directed']);
    expect(h.meanRating).toBe(4.5);
  });

  test('opened from Cast, only what they acted in counts', () => {
    const h = personHistory(rows, { personId: 7, role: 'actor' });
    expect(names(h)).toEqual(['Both', 'Acted']);
    expect(h.meanRating).toBe(3.75);
  });

  test('opened from a film, every role counts, and each film once', () => {
    const h = personHistory(rows, { personId: 7 });
    expect(names(h)).toEqual(['Both', 'Directed', 'Acted']);
    expect(h.entries.map((e) => e.rating)).toEqual([5, 4, 2.5]);
  });

  test('the latest rating of a rewatched film is the one shown', () => {
    const first = film({ name: 'Rewatched', rating: 3, directors: [both], watchedOn: '2020-01-01' });
    const again = { ...first, rating: 4.5, watchedOn: '2024-06-01', isRewatch: true };
    const h = personHistory([first, again], { personId: 7, role: 'director' });
    expect(h.films).toBe(1);
    expect(h.entries[0].rating).toBe(4.5);
  });

  test('a name only matches credits the import could not tie to an id', () => {
    const namesake = film({ name: 'Namesake', rating: 4, directors: [person(80, 'Actor Director')] });
    const unresolved = film({ name: 'Unresolved', rating: 3, directors: [{ key: 'n:Actor Director', label: 'Actor Director' }] });
    const h = personHistory([namesake, unresolved], { name: 'Actor Director', role: 'director' });
    expect(names(h)).toEqual(['Unresolved']);
  });
});
