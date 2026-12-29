'use strict';

/** Password resets, changing a password, and deleting an account. */

process.env.JWT_SECRET = 'account-security-test-secret';

const request = require('supertest');
const { createTestDb, closeDb } = require('../testHelpers');
const { createApp } = require('../../app');

const EMAIL = 'reader@example.com';
const PASSWORD = 'first-password';

let db;
let app;
let codes;
let logSpy;

const run = (sql, params = []) => new Promise((resolve, reject) => {
  db.run(sql, params, function onRun(err) { err ? reject(err) : resolve(this); });
});
const all = (sql, params = []) => new Promise((resolve, reject) => {
  db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
});

async function register(username, email) {
  const res = await request(app).post('/register').send({ username, password: PASSWORD, email });
  return res.body.token;
}

/** Ask for a code and wait for the one that would have been emailed, if any. */
async function requestCode() {
  const before = codes.length;
  await request(app).post('/auth/forgot-password').send({ email: EMAIL });
  for (let i = 0; i < 60 && codes.length === before; i += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  return codes.length > before ? codes[codes.length - 1] : null;
}
const reset = (code, newPassword = 'second-password') =>
  request(app).post('/auth/reset-password').send({ email: EMAIL, code, newPassword });
const login = (password, username = 'reader') =>
  request(app).post('/login').send({ username, password });
const wrong = (code) => (code === '100000' ? '100001' : '100000');

beforeEach(async () => {
  codes = [];
  logSpy = jest.spyOn(console, 'log').mockImplementation((line) => {
    const code = /reset code for .*: (\d{6})$/.exec(String(line))?.[1];
    if (code) codes.push(code);
  });
  db = await createTestDb();
  app = createApp(db, { disableRateLimit: true });
});

afterEach(async () => {
  logSpy.mockRestore();
  await closeDb(db);
});

describe('password reset codes', () => {
  beforeEach(() => register('reader', EMAIL));

  it('resets the password once', async () => {
    const code = await requestCode();
    expect((await reset(code)).status).toBe(200);
    expect((await login('second-password')).status).toBe(200);
    expect((await reset(code, 'third-password')).status).toBe(400);
  });

  it('stops working after fifteen minutes', async () => {
    const code = await requestCode();
    const [{ expires_at: expiresAt }] = await all('SELECT expires_at FROM reset_tokens');
    const minutes = (new Date(expiresAt) - Date.now()) / 60000;
    expect(minutes).toBeGreaterThan(14);
    expect(minutes).toBeLessThanOrEqual(15);

    // A minute past its time, which is the same UTC day but for one minute in it.
    await run('UPDATE reset_tokens SET expires_at = ?', [new Date(Date.now() - 60000).toISOString()]);
    expect((await reset(code)).status).toBe(400);
    expect((await login(PASSWORD)).status).toBe(200);
  });

  it('stops working after five wrong guesses', async () => {
    const code = await requestCode();
    for (let i = 0; i < 5; i += 1) expect((await reset(wrong(code))).status).toBe(400);
    expect((await reset(code)).status).toBe(400);
  });

  it('counts guesses sent at the same moment', async () => {
    const code = await requestCode();
    await Promise.all(Array.from({ length: 12 }, () => reset(wrong(code))));
    const [{ attempts }] = await all('SELECT attempts FROM reset_tokens');
    expect(attempts).toBe(5);
  });

  it('retires a code when a newer one is asked for', async () => {
    const first = await requestCode();
    const second = await requestCode();
    if (first !== second) expect((await reset(first)).status).toBe(400);
    expect((await reset(second)).status).toBe(200);
  });

  it('sends an account at most five codes an hour', async () => {
    for (let i = 0; i < 5; i += 1) expect(await requestCode()).not.toBeNull();
    expect(await requestCode()).toBeNull();
  });
});

describe('changing a password', () => {
  let token;
  beforeEach(async () => { token = await register('reader', EMAIL); });
  const change = (body) => request(app).put('/account').set('Authorization', `Bearer ${token}`).send(body);

  it('changes it from the fields the app sends', async () => {
    const res = await change({ username: 'reader', currentPassword: PASSWORD, newPassword: 'second-password' });
    expect(res.status).toBe(200);
    expect((await login('second-password')).status).toBe(200);
    expect((await login(PASSWORD)).status).toBe(401);
  });

  it('needs the right current password', async () => {
    expect((await change({ currentPassword: 'not-it', newPassword: 'second-password' })).status).toBe(400);
    expect((await change({ newPassword: 'second-password' })).status).toBe(400);
    expect((await login(PASSWORD)).status).toBe(200);
  });
});

describe('deleting an account', () => {
  let token;
  beforeEach(async () => { token = await register('reader', EMAIL); });
  const remove = (password) => request(app).post('/account/delete').set('Authorization', `Bearer ${token}`).send({ password });

  it('refuses without the right password', async () => {
    expect((await remove('not-it')).status).toBe(400);
    expect((await remove(undefined)).status).toBe(400);
    expect((await login(PASSWORD)).status).toBe(200);
  });

  it('removes everything the account saved and nothing of anyone else\'s', async () => {
    const other = await register('neighbour', 'neighbour@example.com');
    for (const t of [token, other]) {
      await request(app).post('/watched').set('Authorization', `Bearer ${t}`).send({ itemId: 'movie-1', title: 'One' });
      await request(app).post('/watchlist').set('Authorization', `Bearer ${t}`).send({ itemId: 'movie-2', title: 'Two' });
    }
    // This table keeps the account id as text.
    await run("INSERT INTO watchlist_streaming_cache (user_id, item_id, checked_at) VALUES ('1', 'movie-2', 'x'), ('2', 'movie-2', 'x')");
    await run("INSERT INTO ai_usage (user_id, feature, model, cost_usd, outcome, created_at) VALUES (1, 'ask', 'm', 0.5, 'ok', 'x')");

    expect((await remove(PASSWORD)).status).toBe(200);

    const tables = await all("SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table' AND c.name = 'user_id'");
    expect(tables.length).toBeGreaterThan(5);
    for (const { name } of tables) {
      expect(await all(`SELECT * FROM "${name}" WHERE user_id = ?`, [1])).toEqual([]);
    }
    expect((await all('SELECT username FROM users')).map((u) => u.username)).toEqual(['neighbour']);
    expect(await all('SELECT item_id FROM watched_items')).toEqual([{ item_id: 'movie-1' }]);
    expect(await all('SELECT user_id FROM watchlist_streaming_cache')).toEqual([{ user_id: '2' }]);
    expect(await all('SELECT user_id, cost_usd FROM ai_usage')).toEqual([{ user_id: null, cost_usd: 0.5 }]);

    expect((await login(PASSWORD)).status).toBe(401);
    expect((await request(app).get('/account').set('Authorization', `Bearer ${token}`)).status).toBe(401);
  });
});
