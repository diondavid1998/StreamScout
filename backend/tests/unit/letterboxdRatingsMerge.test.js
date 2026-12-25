'use strict';

/**
 * ratings.csv holds a film's *current* score; diary.csv only what was given on
 * the day it was logged. The import used to skip every ratings.csv row for a
 * film already in the diary, so a film logged without stars and rated later —
 * Dune: Part Three in the report that found this — counted as unrated and
 * dropped out of its director's average.
 */

const { readExport } = require('../../letterboxd');

const DIARY_HEADER = 'Date,Name,Year,Letterboxd URI,Rating,Rewatch,Tags,Watched Date';
const RATINGS_HEADER = 'Date,Name,Year,Letterboxd URI,Rating';

const exportOf = ({ diary = [], ratings = [] }) => readExport([
  { name: 'diary.csv', text: [DIARY_HEADER, ...diary].join('\n') },
  { name: 'ratings.csv', text: [RATINGS_HEADER, ...ratings].join('\n') },
]);

const rowsFor = (result, name) => result.entries.filter((e) => e.name === name);

describe('ratings.csv and the diary', () => {
  test('a film logged without stars takes its rating from ratings.csv', () => {
    const result = exportOf({
      diary: ['2026-12-20,Dune: Part Three,2026,https://boxd.it/a,,,,2026-12-20'],
      ratings: ['2026-12-21,Dune: Part Three,2026,https://boxd.it/a,4.5'],
    });
    expect(rowsFor(result, 'Dune: Part Three')).toEqual([
      expect.objectContaining({ rating: 4.5, watchedOn: '2026-12-20' }),
    ]);
    expect(result.stats.rated).toBe(1);
  });

  test('a film re-rated later shows the new rating', () => {
    const result = exportOf({
      diary: ['2025-03-01,Arrival,2016,https://boxd.it/b,3.5,,,2025-03-01'],
      ratings: ['2026-01-05,Arrival,2016,https://boxd.it/b,4'],
    });
    expect(rowsFor(result, 'Arrival')[0].rating).toBe(4);
  });

  test('only the latest viewing takes the current rating; earlier ones keep theirs', () => {
    const result = exportOf({
      diary: [
        '2019-05-01,Sicario,2015,https://boxd.it/c,3,,,2019-05-01',
        '2026-02-01,Sicario,2015,https://boxd.it/c,4,Yes,,2026-02-01',
      ],
      ratings: ['2026-02-02,Sicario,2015,https://boxd.it/c,4.5'],
    });
    const byDate = Object.fromEntries(rowsFor(result, 'Sicario').map((e) => [e.watchedOn, e.rating]));
    expect(byDate).toEqual({ '2019-05-01': 3, '2026-02-01': 4.5 });
  });

  test('an older ratings.csv score does not undo a later re-log', () => {
    const result = exportOf({
      diary: [
        '2026-01-05,Dune: Part Two,2024,https://boxd.it/f,4.5,,,2026-01-05',
        '2026-03-02,Dune: Part Two,2024,https://boxd.it/f,5,Yes,,2026-03-02',
      ],
      ratings: ['2026-01-05,Dune: Part Two,2024,https://boxd.it/f,4.5'],
    });
    const byDate = Object.fromEntries(rowsFor(result, 'Dune: Part Two').map((e) => [e.watchedOn, e.rating]));
    expect(byDate).toEqual({ '2026-01-05': 4.5, '2026-03-02': 5 });
  });

  test('a diary rating stands when ratings.csv has none for the film', () => {
    const result = exportOf({
      diary: ['2024-01-01,Enemy,2013,https://boxd.it/d,3.5,,,2024-01-01'],
      ratings: [],
    });
    expect(rowsFor(result, 'Enemy')[0].rating).toBe(3.5);
  });

  test('a film only in ratings.csv is still added once', () => {
    const result = exportOf({
      diary: [],
      ratings: ['2023-01-01,Prisoners,2013,https://boxd.it/e,5'],
    });
    expect(rowsFor(result, 'Prisoners')).toEqual([expect.objectContaining({ rating: 5, watchedOn: null })]);
  });
});
