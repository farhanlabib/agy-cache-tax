import assert from 'node:assert/strict';
import test from 'node:test';
import { HOUR_MS, MINUTE_MS } from '../src/duration.js';
import { effectiveTtlMs, evaluateColdSend, parseGuardCommand } from '../src/guard.js';
import {
  evaluateLimitsVerdict,
  mergeQuotaWindows,
  parseQuotaFromAgyUsage,
  parseQuotaFromStatusLine,
} from '../src/quota.js';
import { defaultGlobalConfig, defaultSessionState } from '../src/store.js';
import type { QuotaWindow, UsagePoint } from '../src/types.js';

const BASE_NOW = Date.parse('2026-12-08T10:00:00Z');

function makeUsage(agoMs: number, ctx = 180_000, model = 'gemini-4-neon-high'): UsagePoint {
  return {
    ts: BASE_NOW - agoMs,
    stepIndex: 10,
    model,
    input: 2_000,
    cacheRead: ctx - 2_000,
    cacheWrite: 0,
    output: 500,
    ctx,
  };
}

test('evaluateColdSend refuses once when cold >= 50k, allows resend after ack, allows small/warm', () => {
  const cfg = defaultGlobalConfig();
  const session = defaultSessionState('s1');

  // Warm -> allow
  const warmDec = evaluateColdSend({
    lastUsage: makeUsage(40 * MINUTE_MS),
    compactedAfterLastTurn: false,
    session,
    cfg,
    quotaWindows: [],
    now: BASE_NOW,
  });
  assert.equal(warmDec.action, 'allow');

  // Cold but small context (< 50k) -> allow
  const smallDec = evaluateColdSend({
    lastUsage: makeUsage(90 * MINUTE_MS, 25_000),
    compactedAfterLastTurn: false,
    session,
    cfg,
    quotaWindows: [],
    now: BASE_NOW,
  });
  assert.equal(smallDec.action, 'allow');

  // Cold + large -> refuse once
  const coldUsage = makeUsage(90 * MINUTE_MS, 180_000);
  const refuseDec = evaluateColdSend({
    lastUsage: coldUsage,
    compactedAfterLastTurn: false,
    session,
    cfg,
    quotaWindows: [],
    now: BASE_NOW,
  });
  assert.equal(refuseDec.action, 'refuse');
  if (refuseDec.action === 'refuse') {
    assert.match(refuseDec.message, /went cold 30m ago/);
    assert.match(refuseDec.message, /180,000 tokens/);
    session.ackedLastRequestAt = refuseDec.ackTimestamp;
  }

  // Resend after ack -> allow & consume ack
  const resendDec = evaluateColdSend({
    lastUsage: coldUsage,
    compactedAfterLastTurn: false,
    session,
    cfg,
    quotaWindows: [],
    now: BASE_NOW + 10_000,
  });
  assert.equal(resendDec.action, 'allow');
  if (resendDec.action === 'allow') {
    assert.equal(resendDec.consumedAck, true);
  }
});

test('dollar floor & warn mode & testOnce behave as specified', () => {
  const cfg = defaultGlobalConfig();
  cfg.guard.mode = 'refuse';
  cfg.guard.floorUsd = 1.0; // 180k on gemini-4-neon = $0.45 (< $1.00) -> warn

  const session = defaultSessionState('s2');
  const underFloor = evaluateColdSend({
    lastUsage: makeUsage(90 * MINUTE_MS, 180_000),
    compactedAfterLastTurn: false,
    session,
    cfg,
    quotaWindows: [],
    now: BASE_NOW,
  });
  assert.equal(underFloor.action, 'warn');

  // Claude Opus 5.5 at 200k = $1.60 (>= $1.00) -> refuse
  const overFloor = evaluateColdSend({
    lastUsage: makeUsage(90 * MINUTE_MS, 200_000, 'claude-opus-5-5-high'),
    compactedAfterLastTurn: false,
    session,
    cfg,
    quotaWindows: [],
    now: BASE_NOW,
  });
  assert.equal(overFloor.action, 'refuse');

  // Guard test fires even when warm
  session.testOnce = true;
  const testDec = evaluateColdSend({
    lastUsage: makeUsage(5 * MINUTE_MS, 100_000),
    compactedAfterLastTurn: false,
    session,
    cfg,
    quotaWindows: [],
    now: BASE_NOW,
  });
  assert.equal(testDec.action, 'refuse');
  if (testDec.action === 'refuse') assert.equal(testDec.consumedTest, true);
});

test('AGY quota parsing and limitsVerdict enforce reserve% boundary and ceiling', () => {
  const fromStatus = parseQuotaFromStatusLine(
    {
      'gemini-weekly': { remaining_fraction: 0.68, reset_time: '2026-12-13T06:00:00Z' },
      'gemini-5h': { remaining_fraction: 0.15, reset_time: '2026-12-08T14:00:00Z' },
    },
    BASE_NOW,
  );
  assert.equal(fromStatus.length, 2);

  // 15% remaining == 85% used -> <= 15% reserve -> block!
  const vClose = evaluateLimitsVerdict(
    { reservePercent: 15, ceilingUsd: 20 },
    fromStatus,
    0.5,
    'gemini-4-neon-high',
    BASE_NOW,
  );
  assert.equal(vClose.allow, false);

  // 16% remaining (84% used) -> allow!
  const comfortable: QuotaWindow[] = [
    {
      id: 'gemini-weekly',
      group: 'gemini',
      kind: 'weekly',
      percentUsed: 40,
      remainingFraction: 0.6,
      resetsAt: BASE_NOW + 48 * HOUR_MS,
      readAt: BASE_NOW - 5 * MINUTE_MS,
    },
    {
      id: 'gemini-5h',
      group: 'gemini',
      kind: 'five_hour',
      percentUsed: 84,
      remainingFraction: 0.16,
      resetsAt: BASE_NOW + 2 * HOUR_MS,
      readAt: BASE_NOW - 5 * MINUTE_MS,
    },
  ];
  const vOk = evaluateLimitsVerdict(
    { reservePercent: 15, ceilingUsd: 20 },
    comfortable,
    0.5,
    'gemini-4-neon-high',
    BASE_NOW,
  );
  assert.equal(vOk.allow, true);

  // Ceiling hit even with plenty of quota -> block!
  const vCeil = evaluateLimitsVerdict(
    { reservePercent: 15, ceilingUsd: 2 },
    comfortable,
    2.5,
    'gemini-4-neon-high',
    BASE_NOW,
  );
  assert.equal(vCeil.allow, false);

  // Parse `agy usage --json` format
  const fromCli = parseQuotaFromAgyUsage(
    {
      command: {
        data: {
          groups: [
            {
              buckets: [
                { id: '3p-weekly', remaining_fraction: 0.1, reset_time: '2026-12-13T00:00:00Z' },
              ],
            },
          ],
        },
      },
    },
    BASE_NOW,
  );
  assert.equal(fromCli.length, 1);
  assert.equal(fromCli[0]!.group, '3p');
  assert.equal(fromCli[0]!.percentUsed, 90);
});

test('parseGuardCommand handles all subcommands', () => {
  const base = defaultGlobalConfig().guard;
  assert.equal(parseGuardCommand(['warn'], base).ok, true);
  assert.equal(parseGuardCommand(['refuse', '5'], base).ok, true);
  assert.equal(parseGuardCommand(['refuse', '$'], base).ok, false);
  assert.equal(parseGuardCommand(['refuse', ''], base).ok, false);
  assert.equal(parseGuardCommand(['limits', '20%', '$30'], base).ok, true);
  assert.equal(parseGuardCommand(['limits', '20%', '30'], base).ok, false);
  assert.equal(parseGuardCommand(['default'], base).ok, true);
  assert.equal(parseGuardCommand(['test'], base).ok, true);
  assert.equal(parseGuardCommand(['bogus'], base).ok, false);
});

test('effectiveTtlMs honors custom ttl override even for listed models', () => {
  const cfg = defaultGlobalConfig();
  assert.equal(effectiveTtlMs('gemini-4-neon-high', cfg), HOUR_MS);

  cfg.ttlMs = 5 * MINUTE_MS;
  cfg.ttlOverride = true;
  assert.equal(effectiveTtlMs('gemini-4-neon-high', cfg), 5 * MINUTE_MS);
});

test('parseQuotaFromAgyUsage skips disabled buckets and mergeQuotaWindows evicts disabled keys', () => {
  const fromCli = parseQuotaFromAgyUsage(
    {
      command: {
        data: {
          groups: [
            {
              buckets: [
                { id: '3p-weekly', remaining_fraction: 0, reset_time: '2026-12-10T02:23:07Z' },
                { id: '3p-5h', disabled: true, remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    },
    BASE_NOW,
  );
  assert.equal(fromCli.length, 1);
  assert.equal(fromCli[0]!.id, '3p-weekly');

  const held: QuotaWindow[] = [
    {
      id: '3p-5h',
      group: '3p',
      kind: 'five_hour',
      percentUsed: 40,
      remainingFraction: 0.6,
      resetsAt: BASE_NOW + HOUR_MS,
      readAt: BASE_NOW - MINUTE_MS,
    },
  ];
  const merged = mergeQuotaWindows(held, fromCli, ['3p:five_hour']);
  assert.equal(merged.some((w) => w.id === '3p-5h'), false);
  assert.equal(merged.some((w) => w.id === '3p-weekly'), true);
});
