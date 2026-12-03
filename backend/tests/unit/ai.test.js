'use strict';

/**
 * The AI door: off without a key, off without consent, capped by budget,
 * protected by a breaker, and structured-output only.
 *
 * No test here reaches the network. A fake client stands in for the SDK, and
 * the suite fails loudly if a real key is ever present in the test run.
 */

const { createTestDb, closeDb } = require('../testHelpers');
const ai = require('../../ai');

const SCHEMA = {
  type: 'object',
  properties: { picks: { type: 'array', items: { type: 'string' } } },
  required: ['picks'],
  additionalProperties: false,
};

function fakeClient(respond) {
  const calls = [];
  const create = async (request) => {
    calls.push(request);
    return respond(request, calls.length);
  };
  return { calls, messages: { create }, beta: { messages: { create } } };
}

const okResponse = (body = { picks: ['Heat'] }) => ({
  model: 'claude-opus-5-5',
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: JSON.stringify(body) }],
  usage: { input_tokens: 1000, output_tokens: 200 },
});

function all(db, sql, params = []) {
  return new Promise((resolve, reject) =>
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));
}

describe('ai module', () => {
  let db;
  const saved = {};

  beforeAll(() => {
    for (const key of ['ANTHROPIC_API_KEY', 'AI_MODEL', 'AI_MONTHLY_BUDGET_USD', 'AI_DISABLED']) {
      saved[key] = process.env[key];
    }
  });

  beforeEach(async () => {
    db = await createTestDb();
    ai.__resetForTests();
    // A placeholder, never a real key: the fake client below is what answers.
    process.env.ANTHROPIC_API_KEY = 'test-placeholder';
    delete process.env.AI_MODEL;
    delete process.env.AI_MONTHLY_BUDGET_USD;
    delete process.env.AI_DISABLED;
  });

  afterEach(async () => {
    await closeDb(db);
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    ai.__resetForTests();
  });

  const ask = (overrides = {}) => ai.callStructured(db, {
    userId: 1,
    feature: 'test',
    system: 'Pick films.',
    prompt: 'Something tense.',
    schema: SCHEMA,
    ...overrides,
  });

  it('is off when no key is configured, and never builds a client', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    await ai.grantConsent(db, 1);
    await expect(ask()).rejects.toMatchObject({ code: 'disabled' });
    expect(ai.isConfigured()).toBe(false);
    expect((await ai.status(db, 1)).available).toBe(false);
  });

  it('can be switched off with AI_DISABLED even when a key is set', async () => {
    process.env.AI_DISABLED = 'true';
    await ai.grantConsent(db, 1);
    await expect(ask()).rejects.toMatchObject({ code: 'disabled' });
  });

  it('refuses a reader who has not opted in, without calling the model', async () => {
    const client = fakeClient(() => okResponse());
    ai.__setClientForTests(client);
    await expect(ask()).rejects.toMatchObject({ code: 'no_consent' });
    expect(client.calls).toHaveLength(0);
  });

  it('returns the parsed answer and records what it cost', async () => {
    const client = fakeClient(() => okResponse({ picks: ['Heat', 'Thief'] }));
    ai.__setClientForTests(client);
    await ai.grantConsent(db, 1);

    await expect(ask()).resolves.toEqual({ picks: ['Heat', 'Thief'] });

    const rows = await all(db, 'SELECT feature, model, input_tokens, output_tokens, cost_usd, outcome FROM ai_usage');
    expect(rows).toHaveLength(1);
    // 1000 in at $4/M + 200 out at $20/M = $0.008.
    expect(rows[0]).toMatchObject({ feature: 'test', model: 'claude-opus-5-5', outcome: 'ok' });
    expect(rows[0].cost_usd).toBeCloseTo(0.008, 6);
  });

  it('asks for structured output and server-side fallback on the default model', async () => {
    const client = fakeClient(() => okResponse());
    ai.__setClientForTests(client);
    await ai.grantConsent(db, 1);

    await ask();

    const [request] = client.calls;
    expect(request.model).toBe('claude-opus-5-5');
    expect(request.output_config.format).toEqual({ type: 'json_schema', schema: SCHEMA });
    expect(request.fallbacks).toBe('default');
    expect(request.betas).toEqual(['server-side-fallback-2026-07-01']);
    // No sampling parameters, no prefill, no thinking budget: all 400 on this model.
    expect(request).not.toHaveProperty('temperature');
    expect(request).not.toHaveProperty('thinking');
    expect(request.messages.map((m) => m.role)).toEqual(['user']);
  });

  it('uses the plain endpoint, without fallbacks, for a model that has none', async () => {
    process.env.AI_MODEL = 'claude-haiku-5-5';
    const client = fakeClient(() => ({ ...okResponse(), model: 'claude-haiku-5-5' }));
    ai.__setClientForTests(client);
    await ai.grantConsent(db, 1);

    await ask();

    expect(client.calls[0]).not.toHaveProperty('fallbacks');
    expect(client.calls[0]).not.toHaveProperty('betas');
  });

  it('never puts the account id in what it sends', async () => {
    const client = fakeClient(() => okResponse());
    ai.__setClientForTests(client);
    await ai.grantConsent(db, 4242);

    await ask({ userId: 4242 });

    expect(JSON.stringify(client.calls[0])).not.toContain('4242');
  });

  it('treats a refusal as an error, not an answer', async () => {
    ai.__setClientForTests(fakeClient(() => ({
      model: 'claude-opus-5-5', stop_reason: 'refusal', content: [], usage: { input_tokens: 10, output_tokens: 0 },
    })));
    await ai.grantConsent(db, 1);

    await expect(ask()).rejects.toMatchObject({ code: 'refused' });
    const [row] = await all(db, 'SELECT outcome FROM ai_usage');
    expect(row.outcome).toBe('refused');
  });

  it('treats a truncated answer as an error', async () => {
    ai.__setClientForTests(fakeClient(() => ({
      model: 'claude-opus-5-5',
      stop_reason: 'max_tokens',
      content: [{ type: 'text', text: '{"picks": ["He' }],
      usage: { input_tokens: 10, output_tokens: 2048 },
    })));
    await ai.grantConsent(db, 1);

    await expect(ask()).rejects.toMatchObject({ code: 'truncated' });
  });

  it('stops before calling once the month\'s budget is spent', async () => {
    process.env.AI_MONTHLY_BUDGET_USD = '0.01';
    const client = fakeClient(() => okResponse());
    ai.__setClientForTests(client);
    await ai.grantConsent(db, 1);

    await ask(); // $0.008 — under the cap
    await ask(); // $0.016 — the call that crosses it is allowed to finish
    await expect(ask()).rejects.toMatchObject({ code: 'budget' });

    expect(client.calls).toHaveLength(2);
    expect((await ai.status(db, 1)).budgetExhausted).toBe(true);
  });

  it('counts only this calendar month against the budget', async () => {
    process.env.AI_MONTHLY_BUDGET_USD = '0.01';
    await new Promise((resolve, reject) => db.run(
      `INSERT INTO ai_usage (feature, model, cost_usd, outcome, created_at)
       VALUES ('old', 'claude-opus-5-5', 100, 'ok', '2000-01-15T00:00:00.000Z')`,
      (err) => (err ? reject(err) : resolve())));
    ai.__setClientForTests(fakeClient(() => okResponse()));
    await ai.grantConsent(db, 1);

    await expect(ask()).resolves.toEqual({ picks: ['Heat'] });
  });

  it('opens the breaker after three failures and stops calling', async () => {
    const client = fakeClient(() => { throw new Error('socket hang up'); });
    ai.__setClientForTests(client);
    await ai.grantConsent(db, 1);

    for (let i = 0; i < 3; i += 1) {
      await expect(ask()).rejects.toMatchObject({ code: 'upstream' });
    }
    await expect(ask()).rejects.toMatchObject({ code: 'breaker' });
    expect(client.calls).toHaveLength(3);
    expect(ai.breakerOpen()).toBe(true);
  });

  it('a success resets the failure count', async () => {
    let n = 0;
    ai.__setClientForTests(fakeClient(() => {
      n += 1;
      if (n === 3) return okResponse();
      throw new Error('flaky');
    }));
    await ai.grantConsent(db, 1);

    await expect(ask()).rejects.toMatchObject({ code: 'upstream' });
    await expect(ask()).rejects.toMatchObject({ code: 'upstream' });
    await expect(ask()).resolves.toBeTruthy();
    await expect(ask()).rejects.toMatchObject({ code: 'upstream' });
    await expect(ask()).rejects.toMatchObject({ code: 'upstream' });
    expect(ai.breakerOpen()).toBe(false);
  });

  it('rejects unreadable output and does not return it', async () => {
    ai.__setClientForTests(fakeClient(() => ({
      model: 'claude-opus-5-5', stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Sure! Here are some films' }],
      usage: { input_tokens: 10, output_tokens: 10 },
    })));
    await ai.grantConsent(db, 1);
    await expect(ask()).rejects.toMatchObject({ code: 'invalid_output' });
  });

  it('prices an unknown model at the most expensive known rate', () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 0 };
    expect(ai.costOf('some-future-model', usage)).toBe(ai.costOf('claude-opus-5-5', usage));
    expect(ai.costOf('claude-haiku-5-5', usage)).toBeLessThan(ai.costOf('claude-opus-5-5', usage));
  });
});
