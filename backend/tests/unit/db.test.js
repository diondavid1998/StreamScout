'use strict';

/** ./db stands in for the sqlite3 package; these are the parts callers rely on. */

const { Database } = require('../../db');

describe('db', () => {
  let db;
  const run = (sql, params) => new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(err) { err ? reject(err) : resolve(this); });
  });
  const get = (sql, params) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
  });

  beforeEach(async () => {
    db = new Database(':memory:');
    await run('CREATE TABLE t (id INTEGER PRIMARY KEY, label TEXT UNIQUE, score REAL)');
  });
  afterEach(() => new Promise((resolve) => { db.close(resolve); }));

  it('reports lastID and changes', async () => {
    const inserted = await run('INSERT INTO t (label) VALUES (?)', ['a']);
    expect(inserted.lastID).toBe(1);
    expect(inserted.changes).toBe(1);
    expect((await run('DELETE FROM t WHERE label = ?', ['nobody'])).changes).toBe(0);
  });

  it('stores a whole number in a text column without a decimal point', async () => {
    await run('INSERT INTO t (label, score) VALUES (?, ?)', [5, 7.5]);
    expect(await get('SELECT label, score FROM t')).toEqual({ label: '5', score: 7.5 });
    expect(await get('SELECT id FROM t WHERE label = ?', [5])).toEqual({ id: 1 });
  });

  it('takes undefined, booleans and a missing parameter list', async () => {
    await run('INSERT INTO t (label, score) VALUES (?, ?)', [undefined, true]);
    const row = await new Promise((resolve, reject) => {
      db.get('SELECT label, score FROM t', (err, r) => (err ? reject(err) : resolve(r)));
    });
    expect(row).toEqual({ label: null, score: 1 });
  });

  it('answers undefined for no row and passes errors to the callback', async () => {
    expect(await get('SELECT * FROM t WHERE id = 99')).toBeUndefined();
    await run('INSERT INTO t (label) VALUES (?)', ['a']);
    await expect(run('INSERT INTO t (label) VALUES (?)', ['a'])).rejects.toThrow(/UNIQUE.*label/);
    await expect(get('SELECT nope FROM t')).rejects.toThrow(/no such column/);
  });
});
