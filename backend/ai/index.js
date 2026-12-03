'use strict';

/**
 * The one door every model call goes through.
 *
 * Nothing in the app talks to Claude except through `callStructured` below, so
 * the rules that keep AI features safe to switch on live in one place rather
 * than being re-remembered by each feature:
 *
 *   - Off unless ANTHROPIC_API_KEY is set on the server. The key lives in the
 *     host's environment only — never in the repository, never in the iOS app.
 *   - Off for a reader until they say yes (`ai_consent`). Turning it off again
 *     is one DELETE.
 *   - A monthly spending cap (AI_MONTHLY_BUDGET_USD). Every call is written to
 *     `ai_usage` with what it cost, and a call that would start past the cap is
 *     refused before it is made.
 *   - A breaker. Three failures in a row and calls stop for a few minutes,
 *     the same shape as the TMDB and OMDB breakers: a feature that cannot
 *     reach the model falls back to its non-AI answer rather than piling up
 *     requests.
 *   - Structured output only. A feature asks for JSON matching a schema and
 *     gets either that or an AiError — never free text it has to parse.
 *
 * What a feature may send: titles, years, genres, keywords, ratings, the
 * reader's own diary text when they opted in. Never a username, an email
 * address or an account id — the ledger records the user id locally, and it
 * is never part of a prompt.
 */

const Anthropic = require('@anthropic-ai/sdk');

const AnthropicClient = Anthropic.default || Anthropic;

const DEFAULT_MODEL = 'claude-opus-5-5';
const DEFAULT_MONTHLY_BUDGET_USD = 5;
const DEFAULT_TIMEOUT_MS = 30_000;
const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 5 * 60 * 1000;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

// US dollars per million tokens. Used for the budget, so where a price is not
// published here the model is charged at the most expensive row — the cap
// should trip early, never late.
const PRICES = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};
const CONSERVATIVE_PRICE = PRICES['claude-opus-5-5'];

class AiError extends Error {
  /**
   * @param {string} code  disabled | no_consent | budget | breaker | refused |
   *                       truncated | invalid_output | rate_limited | upstream
   */
  constructor(code, message) {
    super(message || code);
    this.name = 'AiError';
    this.code = code;
  }
}

function run(db, sql, params = []) {
  return new Promise((resolve, reject) =>
    db.run(sql, params, function onRun(err) { err ? reject(err) : resolve(this); })
  );
}

function get(db, sql, params = []) {
  return new Promise((resolve, reject) =>
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)))
  );
}

async function ensureAiTables(db) {
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS ai_usage (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       INTEGER,
      feature       TEXT    NOT NULL,
      model         TEXT    NOT NULL,
      input_tokens  INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd      REAL    NOT NULL DEFAULT 0,
      outcome       TEXT    NOT NULL,
      created_at    TEXT    NOT NULL
    )`
  );
  await run(db, 'CREATE INDEX IF NOT EXISTS idx_ai_usage_created ON ai_usage(created_at)');
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS ai_consent (
      user_id    INTEGER PRIMARY KEY,
      granted_at TEXT NOT NULL
    )`
  );
}

// ── Configuration ───────────────────────────────────────────────────────────

function isConfigured() {
  return Boolean(process.env.ANTHROPIC_API_KEY) && process.env.AI_DISABLED !== 'true';
}

function configuredModel() {
  return process.env.AI_MODEL || DEFAULT_MODEL;
}

function monthlyBudgetUsd() {
  const value = Number(process.env.AI_MONTHLY_BUDGET_USD);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_MONTHLY_BUDGET_USD;
}

let client = null;
function getClient() {
  if (!client) {
    client = new AnthropicClient({
      // A feature waits on this inside a request the reader is looking at, so
      // it gives up long before the SDK's ten-minute default; one retry covers
      // a dropped connection without doubling a slow answer.
      timeout: Number(process.env.AI_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
      maxRetries: 1,
    });
  }
  return client;
}

// ── Breaker ─────────────────────────────────────────────────────────────────

const breaker = { failures: 0, openUntil: 0 };

function breakerOpen(now = Date.now()) {
  return breaker.openUntil > now;
}

function noteFailure(now = Date.now()) {
  breaker.failures += 1;
  if (breaker.failures >= BREAKER_THRESHOLD) {
    breaker.openUntil = now + BREAKER_COOLDOWN_MS;
    breaker.failures = 0;
  }
}

function noteSuccess() {
  breaker.failures = 0;
}

// ── Ledger ──────────────────────────────────────────────────────────────────

function costOf(model, usage = {}) {
  const price = PRICES[model] || CONSERVATIVE_PRICE;
  const perToken = (rate) => rate / 1_000_000;
  return (
    (usage.input_tokens || 0) * perToken(price.input)
    + (usage.output_tokens || 0) * perToken(price.output)
    + (usage.cache_read_input_tokens || 0) * perToken(price.cacheRead)
    + (usage.cache_creation_input_tokens || 0) * perToken(price.cacheWrite)
  );
}

function monthStart(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

async function spentThisMonth(db, now = new Date()) {
  const row = await get(
    db,
    'SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM ai_usage WHERE created_at >= ?',
    [monthStart(now)]
  );
  return row?.spent || 0;
}

async function recordUsage(db, { userId, feature, model, usage, outcome }) {
  await run(
    db,
    `INSERT INTO ai_usage
       (user_id, feature, model, input_tokens, output_tokens, cache_read_tokens,
        cache_write_tokens, cost_usd, outcome, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      userId ?? null,
      feature,
      model,
      usage?.input_tokens || 0,
      usage?.output_tokens || 0,
      usage?.cache_read_input_tokens || 0,
      usage?.cache_creation_input_tokens || 0,
      costOf(model, usage),
      outcome,
      new Date().toISOString(),
    ]
  );
}

// ── Consent ─────────────────────────────────────────────────────────────────

async function hasConsent(db, userId) {
  const row = await get(db, 'SELECT 1 AS yes FROM ai_consent WHERE user_id = ?', [userId]);
  return Boolean(row);
}

async function grantConsent(db, userId) {
  await run(
    db,
    'INSERT OR IGNORE INTO ai_consent (user_id, granted_at) VALUES (?, ?)',
    [userId, new Date().toISOString()]
  );
}

async function revokeConsent(db, userId) {
  await run(db, 'DELETE FROM ai_consent WHERE user_id = ?', [userId]);
}

/** What the app needs to decide whether to show an AI control at all. */
async function status(db, userId) {
  const configured = isConfigured();
  const consented = userId == null ? false : await hasConsent(db, userId);
  const budget = monthlyBudgetUsd();
  const spent = configured ? await spentThisMonth(db) : 0;
  return {
    configured,
    consented,
    available: configured && consented && spent < budget && !breakerOpen(),
    // Whether the cap is what is stopping it, so the app can say "back next
    // month" rather than "something went wrong". Not the amounts themselves.
    budgetExhausted: configured && spent >= budget,
  };
}

// ── The call ────────────────────────────────────────────────────────────────

function firstText(content = []) {
  const block = content.find((b) => b && b.type === 'text');
  return block ? block.text : '';
}

/**
 * Ask the model for JSON matching `schema`.
 *
 * @param {object} db
 * @param {object} options
 * @param {number|null} options.userId   for the ledger and the consent check;
 *                                       never sent to the model
 * @param {string}  options.feature      ledger label, e.g. "ask"
 * @param {string}  options.system       system prompt
 * @param {string}  options.prompt       the user turn
 * @param {object}  options.schema       JSON schema for the answer
 * @param {number} [options.maxTokens]
 * @param {string} [options.effort]      low | medium | high
 * @returns {Promise<object>} the parsed answer
 * @throws {AiError}
 */
async function callStructured(db, {
  userId = null,
  feature,
  system,
  prompt,
  schema,
  maxTokens = 2048,
  effort = 'low',
}) {
  if (!isConfigured()) throw new AiError('disabled', 'AI features are not configured on this server.');
  if (userId != null && !(await hasConsent(db, userId))) {
    throw new AiError('no_consent', 'AI features are off for this account.');
  }
  if (breakerOpen()) throw new AiError('breaker', 'AI is resting after repeated failures.');
  if ((await spentThisMonth(db)) >= monthlyBudgetUsd()) {
    throw new AiError('budget', 'This month\'s AI budget is used up.');
  }

  const model = configuredModel();
  const request = {
    model,
    max_tokens: maxTokens,
    system,
    messages: [{ role: 'user', content: prompt }],
    output_config: {
      effort,
      format: { type: 'json_schema', schema },
    },
  };

  // Server-side fallback re-runs a declined request on another model instead
  // of handing back a refusal. Offered on the Opus, Sonnet and Fable lines;
  // Haiku has none, so the plain endpoint is used there.
  const supportsFallback = /^claude-(opus|sonnet|fable)-/.test(model);

  let response;
  try {
    response = supportsFallback
      ? await getClient().beta.messages.create({ ...request, betas: [FALLBACK_BETA], fallbacks: 'default' })
      : await getClient().messages.create(request);
  } catch (error) {
    if (error instanceof AnthropicClient.RateLimitError) {
      noteFailure();
      throw new AiError('rate_limited', 'The AI service is busy. Try again shortly.');
    }
    if (error instanceof AnthropicClient.BadRequestError
      || error instanceof AnthropicClient.AuthenticationError
      || error instanceof AnthropicClient.PermissionDeniedError) {
      // A request the API will never accept, or a key it will not take: the
      // breaker opens straight away rather than spending three more tries.
      for (let i = 0; i < BREAKER_THRESHOLD; i += 1) noteFailure();
      console.error(`[ai] ${feature} rejected (${error.status}): ${error.message}`);
      throw new AiError('upstream', 'The AI service rejected the request.');
    }
    noteFailure();
    console.error(`[ai] ${feature} failed: ${error.message}`);
    throw new AiError('upstream', 'The AI service could not be reached.');
  }

  const servedModel = response.model || model;

  if (response.stop_reason === 'refusal') {
    await recordUsage(db, { userId, feature, model: servedModel, usage: response.usage, outcome: 'refused' });
    noteSuccess();
    throw new AiError('refused', 'The model declined this request.');
  }
  if (response.stop_reason === 'max_tokens') {
    await recordUsage(db, { userId, feature, model: servedModel, usage: response.usage, outcome: 'truncated' });
    noteSuccess();
    throw new AiError('truncated', 'The answer ran past its length limit.');
  }

  let parsed;
  try {
    parsed = JSON.parse(firstText(response.content));
  } catch {
    await recordUsage(db, { userId, feature, model: servedModel, usage: response.usage, outcome: 'invalid_output' });
    noteFailure();
    throw new AiError('invalid_output', 'The model\'s answer could not be read.');
  }

  await recordUsage(db, { userId, feature, model: servedModel, usage: response.usage, outcome: 'ok' });
  noteSuccess();
  return parsed;
}

/** HTTP status for an AiError, for routes that surface one. */
function httpStatusFor(error) {
  switch (error?.code) {
    case 'disabled': return 503;
    case 'no_consent': return 403;
    case 'budget':
    case 'breaker':
    case 'rate_limited': return 503;
    case 'refused': return 422;
    default: return 502;
  }
}

// Test seam: lets a test inject a fake client and reset the breaker without
// reaching into module state.
function __setClientForTests(fake) { client = fake; }
function __resetForTests() {
  client = null;
  breaker.failures = 0;
  breaker.openUntil = 0;
}

module.exports = {
  AiError,
  ensureAiTables,
  isConfigured,
  configuredModel,
  monthlyBudgetUsd,
  costOf,
  spentThisMonth,
  hasConsent,
  grantConsent,
  revokeConsent,
  status,
  callStructured,
  httpStatusFor,
  breakerOpen,
  PRICES,
  __setClientForTests,
  __resetForTests,
};
