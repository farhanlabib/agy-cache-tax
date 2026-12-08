import assert from 'node:assert/strict';
import test from 'node:test';
import { fmtDuration, fmtTok, fmtUsd, HOUR_MS, MINUTE_MS, parseDuration } from '../src/duration.js';
import {
  breakEvenPings,
  coldRewriteUsd,
  loadPriceTable,
  normalizeModelFamily,
  quotaGroupForModel,
  resolvePrice,
  warmReadUsd,
} from '../src/prices.js';

test('parseDuration & fmtDuration handle valid and invalid inputs', () => {
  assert.equal(parseDuration('90m'), 90 * MINUTE_MS);
  assert.equal(parseDuration('2h30m'), 150 * MINUTE_MS);
  assert.equal(parseDuration('6h'), 6 * HOUR_MS);
  assert.equal(parseDuration('0m'), null);
  assert.equal(parseDuration('abc'), null);
  assert.equal(parseDuration(''), null);

  assert.equal(fmtDuration(42 * MINUTE_MS), '42m');
  assert.equal(fmtDuration(125 * MINUTE_MS), '2h05m');
  assert.equal(fmtDuration(50 * HOUR_MS), '2d 2h');
  assert.equal(fmtTok(850), '850');
  assert.equal(fmtTok(190_400), '190k');
  assert.equal(fmtTok(1_250_000), '1.3M');
  assert.equal(fmtUsd(0.052), '$0.05');
  assert.equal(fmtUsd(124.7), '$125');
  assert.equal(fmtUsd(null), 'n/a');
});

test('normalizeModelFamily normalizes AGY Gemini and Claude IDs/display names without downgrading unknown versions', () => {
  assert.equal(normalizeModelFamily('gemini-4-neon-high'), 'gemini-4-neon');
  assert.equal(normalizeModelFamily('gemini-4-neon-xhigh'), 'gemini-4-neon');
  assert.equal(normalizeModelFamily('Gemini 4 Neon (High)'), 'gemini-4-neon');
  assert.equal(normalizeModelFamily('gemini-4-carbon-medium'), 'gemini-4-carbon');
  assert.equal(normalizeModelFamily('gemini-pro-orchestrator-neon'), 'gemini-pro-orchestrator');
  assert.equal(normalizeModelFamily('Orchestrator (Argon)'), 'gemini-pro-orchestrator');
  assert.equal(normalizeModelFamily('claude-opus-5-5-high'), 'opus-5-5');
  assert.equal(normalizeModelFamily('Claude Sonnet 5.5 (Medium)'), 'sonnet-5-5');
  assert.equal(normalizeModelFamily('us.anthropic.claude-sonnet-4-6-20260101-v1:0'), 'sonnet-4-6');
  assert.equal(normalizeModelFamily('Claude Sonnet 4.6 [1m] (High)'), 'sonnet-4-6');
  assert.equal(normalizeModelFamily('claude-opus-4-6-20260101-high'), 'opus-4-6');
  assert.equal(normalizeModelFamily('claude-opus-4-6-high-20260101'), 'opus-4-6');
  assert.equal(quotaGroupForModel(null), 'gemini');
  assert.equal(quotaGroupForModel(''), 'gemini');
});

test('resolvePrice applies context tiers and refuses to borrow older rows for unlisted versions', () => {
  const table = loadPriceTable();

  const neonSmall = resolvePrice('gemini-4-neon-high', 100_000, table);
  assert.ok(neonSmall);
  assert.equal(neonSmall.quotaGroup, 'gemini');
  assert.equal(neonSmall.read, 0.25);
  assert.equal(neonSmall.write, 2.5);

  const neonBig = resolvePrice('gemini-4-neon-high', 250_000, table);
  assert.ok(neonBig);
  assert.equal(neonBig.read, 0.5);
  assert.equal(neonBig.write, 5.0);

  const opus = resolvePrice('claude-opus-5-5-high', 150_000, table);
  assert.ok(opus);
  assert.equal(opus.quotaGroup, '3p');
  assert.equal(opus.read, 0.2);
  assert.equal(opus.write, 8.0);
  assert.equal(breakEvenPings('claude-opus-5-5-high', 150_000, table), 40);

  // Unknown future model gets null, not older rate
  assert.equal(resolvePrice('gemini-9-quantum-high', 100_000, table), null);
  assert.equal(coldRewriteUsd('gemini-9-quantum-high', 100_000, table), null);
  assert.equal(quotaGroupForModel('gemini-9-quantum-high', table), 'gemini');

  // Override via CACHE_TAX_PRICES
  const custom = loadPriceTable(undefined, JSON.stringify({ 'gemini-9-quantum': [0.1, 1.0, 1.0, 5.0] }));
  assert.equal(coldRewriteUsd('gemini-9-quantum-high', 200_000, custom), 0.2);
  assert.equal(warmReadUsd('gemini-9-quantum-high', 200_000, custom), 0.02);
});
