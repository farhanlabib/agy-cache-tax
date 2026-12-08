import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HOUR_MS, MINUTE_MS } from '../src/duration.js';
import { handleHookEvent } from '../src/hook.js';
import {
  estimateNextPingUsd,
  isOverPingFloorBudget,
  parseKeepwarmCommand,
  PING_PROMPT,
} from '../src/keepwarm.js';
import { renderStatusLine } from '../src/statusline.js';
import { ensureStatusLineAutoInstalled } from '../src/statusline-setup.js';
import { defaultGlobalConfig, defaultSessionState, loadSessionState } from '../src/store.js';

function withIsolatedEnv<T>(fn: (tmpDir: string) => T): T {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-tax-env-'));
  const prevState = process.env.CACHE_TAX_STATE_DIR;
  const prevNoDaemon = process.env.CACHE_TAX_NO_DAEMON;
  const prevNoUsage = process.env.CACHE_TAX_NO_USAGE_CLI;
  const prevSettings = process.env.CACHE_TAX_AGY_SETTINGS;
  process.env.CACHE_TAX_STATE_DIR = path.join(tmp, 'state');
  process.env.CACHE_TAX_NO_DAEMON = '1';
  process.env.CACHE_TAX_NO_USAGE_CLI = '1';
  process.env.CACHE_TAX_AGY_SETTINGS = path.join(tmp, 'settings.json');
  try {
    return fn(tmp);
  } finally {
    if (prevState === undefined) delete process.env.CACHE_TAX_STATE_DIR;
    else process.env.CACHE_TAX_STATE_DIR = prevState;
    if (prevNoDaemon === undefined) delete process.env.CACHE_TAX_NO_DAEMON;
    else process.env.CACHE_TAX_NO_DAEMON = prevNoDaemon;
    if (prevNoUsage === undefined) delete process.env.CACHE_TAX_NO_USAGE_CLI;
    else process.env.CACHE_TAX_NO_USAGE_CLI = prevNoUsage;
    if (prevSettings === undefined) delete process.env.CACHE_TAX_AGY_SETTINGS;
    else process.env.CACHE_TAX_AGY_SETTINGS = prevSettings;
  }
}

test('parseKeepwarmCommand validates windows, periods, always, status, and off', () => {
  assert.deepEqual(parseKeepwarmCommand([]), { kind: 'arm', durationMs: 6 * HOUR_MS, everyMs: 50 * MINUTE_MS });
  assert.deepEqual(parseKeepwarmCommand(['90m']), { kind: 'arm', durationMs: 90 * MINUTE_MS, everyMs: 50 * MINUTE_MS });
  assert.deepEqual(parseKeepwarmCommand(['6h', 'every', '2m']), { kind: 'arm', durationMs: 6 * HOUR_MS, everyMs: 2 * MINUTE_MS });
  assert.deepEqual(parseKeepwarmCommand(['always']), { kind: 'always', alwaysMs: 6 * HOUR_MS });
  assert.deepEqual(parseKeepwarmCommand(['always', '24h']), { kind: 'always', alwaysMs: 24 * HOUR_MS });
  assert.deepEqual(parseKeepwarmCommand(['status']), { kind: 'status' });
  assert.deepEqual(parseKeepwarmCommand(['off']), { kind: 'off' });
  assert.equal(parseKeepwarmCommand(['200h']).kind, 'error');
  assert.equal(parseKeepwarmCommand(['6h', 'every', '60m']).kind, 'error');
  assert.equal(parseKeepwarmCommand(['always', '30m']).kind, 'error');
});

test('pingFloor idle budget caps cumulative ping spend below cold rewrite / pingFloor', () => {
  const cfg = defaultGlobalConfig();
  cfg.pingFloor = 2; // Budget = $0.45 / 2 = $0.225 on 180k gemini-4-neon ($0.45 rewrite)
  const session = defaultSessionState('s-budget');
  session.warmReceipts = [
    { at: 1, read: 180_000, write: 0, input: 100, output: 10, usd: 0.0454, warm: true, model: 'gemini-4-neon-high' },
  ];
  const next = estimateNextPingUsd(session, 'gemini-4-neon-high', 180_000);
  assert.ok(next != null && next > 0.04 && next < 0.05);

  session.idleSpentUsd = 0.15;
  assert.equal(isOverPingFloorBudget(session, cfg, 'gemini-4-neon-high', 180_000), false);

  session.idleSpentUsd = 0.19;
  assert.equal(isOverPingFloorBudget(session, cfg, 'gemini-4-neon-high', 180_000), true);

  cfg.pingFloor = 0; // Disabled
  assert.equal(isOverPingFloorBudget(session, cfg, 'gemini-4-neon-high', 180_000), false);
});

test('PreInvocation hook enforces refuse-once, ignores invocationNum > 0, ignores ping, handles zero-token slash', () => {
  withIsolatedEnv((tmp) => {
    const now = Date.parse('2026-12-08T10:00:00Z');
    const tp = path.join(tmp, 'transcript.jsonl');
    fs.writeFileSync(
      tp,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 90 * MINUTE_MS).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 180_000,
        cache_read_tokens: 0,
        output_tokens: 400,
      }) + '\n',
    );

    // Mid-turn continuation (invocationNum = 1) is never blocked
    const mid = handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        transcriptPath: tp,
        modelName: 'gemini-4-neon-high',
        invocationNum: 1,
        lastUserInput: 'Fix the bug',
      },
      now,
    );
    assert.deepEqual(mid, {});

    // Keepwarm ping itself is never blocked
    const pingCheck = handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        transcriptPath: tp,
        modelName: 'gemini-4-neon-high',
        invocationNum: 0,
        lastUserInput: PING_PROMPT,
      },
      now,
    );
    assert.deepEqual(pingCheck, {});

    // Zero-token `/cache-tax` and namespaced `/cache-tax:cache-tax` return status card without invoking model
    for (const slash of ['/cache-tax', '/cache-tax:cache-tax']) {
      const slashCard = handleHookEvent(
        {
          hookEventName: 'PreInvocation',
          conversationId: 'conv-1',
          transcriptPath: tp,
          modelName: 'gemini-4-neon-high',
          invocationNum: 0,
          lastUserInput: slash,
        },
        now,
      );
      assert.equal(slashCard.terminationBehavior, 'terminate');
      assert.match(JSON.stringify(slashCard.injectSteps), /Cache Tax \(AGY\)/);
    }

    // Normal user prompt on cold 180k session -> refused once
    const first = handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        transcriptPath: tp,
        modelName: 'gemini-4-neon-high',
        invocationNum: 0,
        lastUserInput: 'Give me a recap',
      },
      now,
    );
    assert.equal(first.terminationBehavior, 'terminate');
    assert.match(JSON.stringify(first.injectSteps), /180,000 tokens/);

    // Immediate resend -> allowed through!
    const second = handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        transcriptPath: tp,
        modelName: 'gemini-4-neon-high',
        invocationNum: 0,
        lastUserInput: 'Give me a recap',
      },
      now + 5_000,
    );
    assert.deepEqual(second, {});
    const saved = loadSessionState('conv-1');
    assert.equal(saved.coldWritePending, true);
  });
});

test('statusLine renders warm/cold countdown, respects NO_COLOR, and caches quota', () => {
  withIsolatedEnv((tmp) => {
    const now = Date.parse('2026-12-08T10:00:00Z');
    const tp = path.join(tmp, 'transcript.jsonl');
    fs.writeFileSync(
      tp,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 20 * MINUTE_MS).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 2_000,
        cache_read_tokens: 188_000,
        output_tokens: 400,
      }) + '\n',
    );

    const prevNoColor = process.env.NO_COLOR;
    process.env.NO_COLOR = '1';
    try {
      // Fresh AGY session with no transcript yet renders immediately as a clean single line with 5h & wk bars
      const freshLine = renderStatusLine(
        {
          terminal_width: 120,
          quota: {
            'gemini-5h': { remaining_fraction: 0.88, reset_time: '2026-12-08T14:00:00Z' },
            'gemini-weekly': { remaining_fraction: 0.66, reset_time: '2026-12-13T00:00:00Z' },
          },
        },
        now,
      );
      assert.equal(freshLine.includes('\n'), false);
      assert.match(freshLine, /\[cache-tax\] ready/);
      assert.match(freshLine, /5h \[#######-\] 88%/);
      assert.match(freshLine, /wk \[#####---\] 66%/);

      const line = renderStatusLine(
        {
          conversation_id: 'conv-sl',
          transcript_path: tp,
          terminal_width: 120,
          model: { id: 'gemini-4-neon-high' },
          quota: {
            'gemini-5h': { remaining_fraction: 0.82, reset_time: '2026-12-08T14:00:00Z' },
            'gemini-weekly': { remaining_fraction: 0.72, reset_time: '2026-12-13T00:00:00Z' },
          },
        },
        now,
      );
      assert.equal(line.includes('\n'), false);
      assert.match(line, /\[warm\] 40m \[####--\]/);
      assert.match(line, /190k/);
      assert.match(line, /~\$0\.4[78]/);
      assert.match(line, /5h \[#######-\] 82%/);
      assert.match(line, /wk \[######--\] 72%/);

      // Non-existent transcript_path still falls back to live context_window.current_usage
      const fallbackLine = renderStatusLine(
        {
          conversation_id: 'conv-missing-tx',
          transcript_path: path.join(tmp, 'does-not-exist', 'transcript.jsonl'),
          terminal_width: 120,
          model: { id: 'gemini-4-neon-high' },
          context_window: {
            total_input_tokens: 185_000,
            total_output_tokens: 1_200,
            current_usage: {
              input_tokens: 3_000,
              cache_read_input_tokens: 182_000,
              cache_creation_input_tokens: 0,
              output_tokens: 400,
            },
          },
          quota: {
            'gemini-5h': { remaining_fraction: 0.75, reset_time: '2026-12-08T14:00:00Z' },
          },
        },
        now,
      );
      assert.match(fallbackLine, /\[warm\] 1h00m/);
      assert.match(fallbackLine, /185k/);
    } finally {
      if (prevNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = prevNoColor;
    }
  });
});

test('auto-statusline installs automatically on SessionStart without overwriting third-party scripts', () => {
  withIsolatedEnv((tmp) => {
    const settingsPath = path.join(tmp, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (High)' }, null, 2));

    // Fresh settings -> auto-installed with stack_with_default: true
    const first = ensureStatusLineAutoInstalled();
    assert.equal(first.changed, true);
    const after = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { statusLine?: Record<string, unknown> };
    assert.equal(after.statusLine?.enabled, true);
    assert.equal(after.statusLine?.stack_with_default, true);
    assert.match(String(after.statusLine?.command), /statusline\.js/);

    // Second call is idempotent
    assert.equal(ensureStatusLineAutoInstalled().changed, false);

    // Custom user statusLine is respected and NOT overwritten
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: '~/my-custom-bar.sh', enabled: true } }),
    );
    assert.equal(ensureStatusLineAutoInstalled().changed, false);
    const preserved = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { statusLine?: Record<string, unknown> };
    assert.equal(preserved.statusLine?.command, '~/my-custom-bar.sh');
  });
});
