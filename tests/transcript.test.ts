import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readLastUsage, scanTranscript } from '../src/transcript.js';

function writeTempTranscript(rows: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-tax-tx-'));
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return file;
}

test('scanTranscript accurately scores warm hits, cold misses, and compaction checkpoints', () => {
  const file = writeTempTranscript([
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-08T06:00:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 180_000,
      cache_read_tokens: 0,
      output_tokens: 800,
    },
    // Warm hit 10m later
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-08T06:10:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 3_000,
      cache_read_tokens: 180_000,
      output_tokens: 500,
    },
    // Cold miss 90m later (full rewrite)
    {
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-08T07:40:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 185_000,
      cache_read_tokens: 0,
      output_tokens: 600,
    },
    // Compaction checkpoint (must NOT score as cold write and resets prevCtx)
    {
      step_index: 6,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      created_at: '2026-12-08T07:45:00Z',
      input_tokens: 190_000,
      cache_read_tokens: 0,
      output_tokens: 4_000,
      content: '# Resuming from a compaction',
    },
    // First turn after compaction (new small prefix -> NOT a cold write)
    {
      step_index: 8,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-08T07:46:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 22_000,
      cache_read_tokens: 0,
      output_tokens: 300,
    },
  ]);

  const summary = scanTranscript(file);
  assert.ok(summary);
  assert.equal(summary.requests, 4);
  assert.equal(summary.compactedAfterLastTurn, false);
  assert.equal(summary.coldWrites.length, 1);
  assert.equal(summary.coldWrites[0]!.stepIndex, 5);
  assert.equal(summary.coldWrites[0]!.tokens, 183_000);
  assert.ok(summary.coldWrites[0]!.usd != null && summary.coldWrites[0]!.usd > 0);
  assert.equal(summary.lastUsage?.ctx, 22_000);
});

test('readLastUsage detects compaction boundary after last model turn', () => {
  const file = writeTempTranscript([
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-08T06:00:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 150_000,
      cache_read_tokens: 0,
      output_tokens: 500,
    },
    {
      step_index: 2,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      created_at: '2026-12-08T07:30:00Z',
      input_tokens: 155_000,
      cache_read_tokens: 0,
      output_tokens: 3_000,
    },
  ]);

  const tail = readLastUsage(file);
  assert.ok(tail.lastUsage);
  assert.equal(tail.compactedAfterLastTurn, true);
  assert.equal(tail.lastCompaction?.stepIndex, 2);
});
