'use strict';

/**
 * The database, on Node's own SQLite.
 *
 * This replaces the `sqlite3` package, which its maintainers have stopped
 * updating. The rest of the server was written against that package's callback
 * API, so this keeps the part of it the server uses — run, get, all, serialize
 * and close, with `this.lastID` and `this.changes` in a run callback — and
 * nothing else had to change.
 *
 * node:sqlite does its work before the call returns, so statements run strictly
 * in the order they are issued. Callbacks still arrive on a later turn of the
 * event loop, as callers expect.
 */

const { DatabaseSync } = require('node:sqlite');

/** node:sqlite refuses undefined, booleans and dates, which sqlite3 accepted. */
function toSql(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1n : 0n;
  if (value instanceof Date) return BigInt(value.getTime());
  // Numbers bind as REAL here. A whole number has to go in as an integer, or it
  // lands in a TEXT column as "5.0" and stops matching the "5" already there.
  if (Number.isSafeInteger(value) && !Object.is(value, -0)) return BigInt(value);
  return value;
}

function bindings(params) {
  if (params === undefined || params === null) return [];
  return Array.isArray(params) ? params.map(toSql) : [toSql(params)];
}

class Database {
  constructor(path, callback) {
    let error = null;
    try {
      // Both match what the sqlite3 package did: foreign keys unenforced, and
      // double-quoted text accepted as a string.
      this.sqlite = new DatabaseSync(path, {
        enableForeignKeyConstraints: false,
        enableDoubleQuotedStringLiterals: true,
      });
    } catch (err) {
      if (!callback) throw err;
      error = err;
    }
    if (callback) setImmediate(() => callback(error));
  }

  #call(sql, params, callback, work) {
    // The parameters are optional: run(sql, callback).
    if (typeof params === 'function') [params, callback] = [undefined, params];
    let error = null;
    let value;
    try {
      value = work(this.sqlite.prepare(sql), bindings(params));
    } catch (err) {
      error = err;
    }
    if (callback) {
      setImmediate(() => callback(error, value));
    } else if (error) {
      console.error('[db] statement failed:', error.message);
    }
    return this;
  }

  run(sql, params, callback) {
    const done = typeof params === 'function' ? params : callback;
    return this.#call(
      sql,
      typeof params === 'function' ? undefined : params,
      done && ((error, result) => done.call(
        { lastID: Number(result?.lastInsertRowid ?? 0), changes: Number(result?.changes ?? 0) },
        error
      )),
      (statement, values) => statement.run(...values)
    );
  }

  // Rows are copied because node:sqlite returns them without a prototype.
  get(sql, params, callback) {
    return this.#call(sql, params, callback, (statement, values) => {
      const row = statement.get(...values);
      return row === undefined ? undefined : { ...row };
    });
  }

  all(sql, params, callback) {
    return this.#call(sql, params, callback, (statement, values) =>
      statement.all(...values).map((row) => ({ ...row })));
  }

  /** Statements already run one after another. */
  serialize(callback) {
    callback?.();
  }

  close(callback) {
    let error = null;
    try {
      this.sqlite.close();
    } catch (err) {
      error = err;
    }
    if (callback) setImmediate(() => callback(error));
    else if (error) throw error;
  }
}

module.exports = { Database };
