// Entry point — creates the real database, wires up the app, and starts listening.
require('dotenv').config();
const { Database } = require('./db');
const { ensureCatalogTables } = require('./catalogCache');
const { ensureListTables, reconcileLists, renamePvodToVod, purgeNegativeLookups } = require('./lists');
const { createApp } = require('./app');

const PORT = process.env.PORT || 4000;

const db = new Database(process.env.DB_PATH || './db.sqlite', (err) => {
  if (err) {
    console.error('Could not connect to database', err);
  } else {
    console.log('Connected to SQLite database');
  }
});

// Bootstrap schema.
//
// Order matters here: the migrations read the columns the CREATE above them
// made. ./db runs every statement as it is issued, so written order is run order.
db.serialize(() => {
// Readers no longer wait for a writer, and a brief lock is waited out.
db.get('PRAGMA journal_mode = WAL', () => {});
db.get('PRAGMA busy_timeout = 5000', () => {});
db.run(`CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password TEXT NOT NULL,
  platforms TEXT DEFAULT '[]',
  languages TEXT DEFAULT '[]'
)`);

db.all('PRAGMA table_info(users)', [], (err, columns) => {
  if (err || !Array.isArray(columns)) return;
  db.serialize(() => {
  // A bad migration should be a logged warning that names the column.
  const addColumn = (name, ddl) => {
    if (columns.some((col) => col.name === name)) return;
    db.run(`ALTER TABLE users ADD COLUMN ${ddl}`, (alterErr) => {
      if (alterErr) console.warn(`Could not add users.${name}: ${alterErr.message}`);
    });
  };
  addColumn('languages', "languages TEXT DEFAULT '[]'");
  addColumn('email', 'email TEXT');
  addColumn('profile_pic', 'profile_pic TEXT');
  addColumn('token_version', 'token_version INTEGER NOT NULL DEFAULT 0');

  // Password reset resolves an account by email, so two accounts sharing one
  // address makes that flow ambiguous — it would always reset whichever row
  // SQLite reached first. The partial index ignores NULLs, since email is
  // optional. Existing duplicates must be cleared before it can be created;
  // log and carry on rather than refusing to boot.
  db.run(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique ON users(email) WHERE email IS NOT NULL',
    (indexErr) => {
      if (!indexErr) return;
      console.warn(
        `Could not enforce unique emails: ${indexErr.message}. ` +
          'Resolve duplicate email addresses in the users table, then restart.'
      );
    }
  );
  });
});

db.run(`CREATE TABLE IF NOT EXISTS watched_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  item_id TEXT NOT NULL,
  media_type TEXT,
  title TEXT,
  poster_url TEXT,
  watched_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, item_id),
  FOREIGN KEY (user_id) REFERENCES users(id)
)`);

db.run(`CREATE TABLE IF NOT EXISTS watchlist_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  item_id TEXT NOT NULL,
  media_type TEXT,
  title TEXT,
  poster_url TEXT,
  added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, item_id),
  FOREIGN KEY (user_id) REFERENCES users(id)
)`);

db.run(`CREATE TABLE IF NOT EXISTS reset_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  token_hash TEXT NOT NULL,
  email TEXT NOT NULL,
  expires_at DATETIME NOT NULL,
  used INTEGER DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
)`);

// Counts wrong guesses at a reset code. Databases made before it lack it.
db.all('PRAGMA table_info(reset_tokens)', [], (err, columns) => {
  if (err || columns.some((col) => col.name === 'attempts')) return;
  db.run('ALTER TABLE reset_tokens ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0', (alterErr) => {
    if (alterErr) console.warn(`Could not add reset_tokens.attempts: ${alterErr.message}`);
  });
});
});

// Held onto rather than fired and forgotten: the lookup-cache purge below needs
// `title_lookup_cache` to exist, and that table is created here.
const catalogTablesReady = ensureCatalogTables(db).catch((error) => {
  console.error('Failed to initialize catalog cache tables:', error);
  throw error;
});
catalogTablesReady.catch(() => {});

// The three lists are exclusive, and until that rule was centralised it was
// enforced in some write paths and not others — so existing databases hold
// titles sitting in two lists at once. Repaired once, then never again.
//
// After the catalog tables, because Currently Watching is created with them and
// the repair reads it.
catalogTablesReady
  .then(() => ensureListTables(db))
  .then(async () => {
    // Before the overlap repair, because both write to the same ledger and the
    // rename has to land whether or not the repair has already run.
    const renamed = await renamePvodToVod(db);
    if (renamed?.users) {
      console.log(`[lists] moved ${renamed.users} platform selection(s) from pvod to vod`);
    }
  })
  .then(() => reconcileLists(db))
  .then((repaired) => {
    if (repaired) {
      console.log(
        `[lists] repaired overlapping rows: ${repaired.watchlist} from the watchlist, ` +
        `${repaired.watching} from currently watching`
      );
    }
  })
  .catch((error) => {
    console.error('Failed to initialize list tables:', error);
  })
  // Separate chain, and deliberately after both table sets exist: this one
  // reads the repair ledger (list tables) and writes the lookup cache (catalog
  // tables). Its own catch, so a failure here is not reported as the list
  // tables failing to initialise.
  .then(() => catalogTablesReady)
  .then(() => purgeNegativeLookups(db))
  .then((purged) => {
    if (purged?.purged) {
      console.log(
        `[lookup] cleared ${purged.purged} remembered miss(es) so the corrected ` +
        'title matcher can search for them again'
      );
    }
  })
  .catch((error) => {
    console.error('Failed to purge remembered title lookups:', error);
  });

// No scheduled job runs here. A catalog more than a day old is refreshed when
// someone next opens it, or when the Refresh Catalog button asks. See the note
// above AUTO_SYNC_MS in catalogCache.js.

const app = createApp(db);

const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

// Railway stops the old copy with SIGTERM on every deploy: finish open requests,
// close the database, then exit.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    server.close(() => db.close(() => process.exit(0)));
    setTimeout(() => process.exit(0), 8000).unref();
  });
}
