import { execFileSync } from 'node:child_process';
import { fmtDuration, fmtUsd, HOUR_MS, MINUTE_MS } from './duration.js';
import { quotaGroupForModel } from './prices.js';
import { loadQuotaSnapshot, saveQuotaSnapshot } from './store.js';
import type { LimitsConfig, QuotaGroup, QuotaSnapshot, QuotaWindow, StatusLinePayload } from './types.js';

export const WEEKLY_READING_MAX_AGE_MS = 6 * HOUR_MS;
export const FIVE_HOUR_READING_MAX_AGE_MS = 30 * MINUTE_MS;

function classifyBucket(id: string): { group: QuotaGroup; kind: 'weekly' | 'five_hour' } | null {
  const lower = id.toLowerCase();
  const group: QuotaGroup = lower.includes('gemini') ? 'gemini' : lower.includes('3p') || lower.includes('claude') ? '3p' : 'gemini';
  if (lower.includes('weekly') || lower.includes('7d') || lower.includes('seven')) {
    return { group, kind: 'weekly' };
  }
  if (lower.includes('5h') || lower.includes('five')) {
    return { group, kind: 'five_hour' };
  }
  return null;
}

function normalizeResetMs(resetTime?: string, resetInSeconds?: number, now = Date.now()): number {
  if (typeof resetTime === 'string' && resetTime) {
    const parsed = Date.parse(resetTime);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (typeof resetInSeconds === 'number' && Number.isFinite(resetInSeconds) && resetInSeconds > 0) {
    return now + resetInSeconds * 1000;
  }
  return 0;
}

/** Parse AGY CLI statusLine `quota` map into normalized QuotaWindow entries. */
export function parseQuotaFromStatusLine(
  quota: StatusLinePayload['quota'],
  now = Date.now(),
): QuotaWindow[] {
  if (!quota || typeof quota !== 'object') return [];
  const windows: QuotaWindow[] = [];
  for (const [id, entry] of Object.entries(quota)) {
    if (!entry || typeof entry !== 'object' || entry.disabled) continue;
    const cls = classifyBucket(id);
    if (!cls) continue;
    const rem = entry.remaining_fraction;
    if (typeof rem !== 'number' || !Number.isFinite(rem) || rem < 0 || rem > 1) continue;
    const resetsAt = normalizeResetMs(entry.reset_time, entry.reset_in_seconds, now);
    const percentUsed = Math.round((1 - rem) * 100);
    windows.push({
      id,
      group: cls.group,
      kind: cls.kind,
      percentUsed,
      remainingFraction: rem,
      resetsAt,
      readAt: now,
    });
  }
  return windows;
}

export function extractDisabledKeysFromStatusLine(quota: StatusLinePayload['quota']): string[] {
  if (!quota || typeof quota !== 'object') return [];
  const keys: string[] = [];
  for (const [id, entry] of Object.entries(quota)) {
    if (!entry || typeof entry !== 'object' || !entry.disabled) continue;
    const cls = classifyBucket(id);
    if (cls) keys.push(`${cls.group}:${cls.kind}`);
  }
  return keys;
}

type AgyUsageJson = {
  command?: {
    data?: {
      groups?: Array<{
        name?: string;
        buckets?: Array<{
          id?: string;
          window?: string;
          remaining_fraction?: number;
          reset_time?: string;
          disabled?: boolean;
        }>;
      }>;
    };
  };
};

export function extractDisabledKeysFromAgyUsage(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object') return [];
  const data = (raw as AgyUsageJson).command?.data;
  if (!data || !Array.isArray(data.groups)) return [];
  const keys: string[] = [];
  for (const g of data.groups) {
    if (!g || !Array.isArray(g.buckets)) continue;
    for (const b of g.buckets) {
      if (!b || typeof b.id !== 'string' || !b.disabled) continue;
      const cls = classifyBucket(b.id);
      if (cls) keys.push(`${cls.group}:${cls.kind}`);
    }
  }
  return keys;
}

/** Parse `agy usage --json` output into normalized QuotaWindow entries. */
export function parseQuotaFromAgyUsage(raw: unknown, now = Date.now()): QuotaWindow[] {
  if (!raw || typeof raw !== 'object') return [];
  const data = (raw as AgyUsageJson).command?.data;
  if (!data || !Array.isArray(data.groups)) return [];
  const windows: QuotaWindow[] = [];
  for (const g of data.groups) {
    if (!g || !Array.isArray(g.buckets)) continue;
    for (const b of g.buckets) {
      if (!b || typeof b.id !== 'string' || b.disabled) continue;
      const cls = classifyBucket(b.id);
      if (!cls) continue;
      const rem = b.remaining_fraction;
      if (typeof rem !== 'number' || !Number.isFinite(rem) || rem < 0 || rem > 1) continue;
      const resetsAt = normalizeResetMs(b.reset_time, undefined, now);
      windows.push({
        id: b.id,
        group: cls.group,
        kind: cls.kind,
        percentUsed: Math.round((1 - rem) * 100),
        remainingFraction: rem,
        resetsAt,
        readAt: now,
      });
    }
  }
  return windows;
}

/**
 * Merge newly read quota windows with previously held ones without discarding
 * an active close window if a later read omits or fails to report it.
 */
export function mergeQuotaWindows(
  held: QuotaWindow[],
  fresh: QuotaWindow[],
  disabledKeys: string[] = [],
): QuotaWindow[] {
  const byKey = new Map<string, QuotaWindow>();
  for (const w of held) {
    byKey.set(`${w.group}:${w.kind}`, w);
  }
  for (const dk of disabledKeys) {
    byKey.delete(dk);
  }
  const disabledSet = new Set(disabledKeys);
  for (const w of fresh) {
    const key = `${w.group}:${w.kind}`;
    if (disabledSet.has(key)) continue;
    const prev = byKey.get(key);
    if (!prev || w.readAt >= prev.readAt) {
      byKey.set(key, w);
    }
  }
  return [...byKey.values()];
}

function windowsEqual(a: QuotaWindow[], b: QuotaWindow[]): boolean {
  if (a.length !== b.length) return false;
  const mapA = new Map(a.map((w) => [`${w.group}:${w.kind}`, w]));
  for (const w of b) {
    const o = mapA.get(`${w.group}:${w.kind}`);
    if (
      !o ||
      o.id !== w.id ||
      o.percentUsed !== w.percentUsed ||
      o.remainingFraction !== w.remainingFraction ||
      o.resetsAt !== w.resetsAt
    ) {
      return false;
    }
  }
  return true;
}

export function updateQuotaCache(
  fresh: QuotaWindow[],
  now = Date.now(),
  disabledKeys: string[] = [],
): QuotaSnapshot {
  const existing = loadQuotaSnapshot();
  const merged = mergeQuotaWindows(existing?.windows ?? [], fresh, disabledKeys);
  if (existing && windowsEqual(existing.windows, merged) && now - existing.updatedAt < 60_000) {
    return existing;
  }
  const snap: QuotaSnapshot = { updatedAt: now, windows: merged };
  saveQuotaSnapshot(snap);
  return snap;
}

/**
 * Fetch fresh quota via `agy usage --json` when cache is absent or stale.
 * Safe and fail-open: never throws if `agy` is unavailable or slow.
 */
export function getQuotaWindows(options?: { allowCliFetch?: boolean; now?: number; timeoutMs?: number }): QuotaWindow[] {
  const now = options?.now ?? Date.now();
  const snap = loadQuotaSnapshot();
  const stale = !snap || now - snap.updatedAt > 10 * MINUTE_MS;

  if (!stale && snap) return snap.windows;

  if (options?.allowCliFetch !== false && process.env.CACHE_TAX_NO_USAGE_CLI !== '1') {
    try {
      const agyBin = process.env.CACHE_TAX_AGY_BIN || 'agy';
      const out = execFileSync(agyBin, ['usage', '--json'], {
        encoding: 'utf8',
        timeout: options?.timeoutMs ?? 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const parsed = JSON.parse(out);
      const fresh = parseQuotaFromAgyUsage(parsed, now);
      const disabledKeys = extractDisabledKeysFromAgyUsage(parsed);
      if (fresh.length > 0 || disabledKeys.length > 0) {
        return updateQuotaCache(fresh, now, disabledKeys).windows;
      }
    } catch {
      // Fall back to cached snapshot
    }
  }

  return snap?.windows ?? [];
}

export function windowsForModel(windows: QuotaWindow[], model: string | null | undefined): QuotaWindow[] {
  const group = quotaGroupForModel(model);
  return windows.filter((w) => w.group === group);
}

export function formatQuotaSummary(windows: QuotaWindow[], now = Date.now()): string {
  if (!windows.length) return 'no quota reading yet';
  const sorted = [...windows].sort((a, b) => (a.kind === 'five_hour' ? -1 : b.kind === 'five_hour' ? 1 : 0));
  return sorted
    .map((w) => {
      const label = w.kind === 'weekly' ? 'weekly' : '5h';
      const leftPct = Math.max(0, 100 - w.percentUsed);
      const resetNote =
        w.resetsAt > now
          ? `resets in ${fmtDuration(w.resetsAt - now)}`
          : w.resetsAt === 0
            ? 'unused'
            : 'reset since';
      return `${label} ${leftPct}% left (${resetNote})`;
    })
    .join('; ');
}

export type LimitsVerdict =
  | { allow: true; because: string }
  | { allow: false; why: string };

/**
 * Evaluate `/cache-tax guard limits`:
 * Blocks a cold send when:
 * 1) model is unknown or unpriced, OR
 * 2) rewriteUsd >= ceilingUsd, OR
 * 3) any active quota window (weekly or 5h) for the model's quota group has <= reservePercent remaining.
 * Otherwise allows and explains why.
 */
export function evaluateLimitsVerdict(
  limits: LimitsConfig,
  allWindows: QuotaWindow[],
  rewriteUsd: number | null,
  model: string | null | undefined,
  now = Date.now(),
): LimitsVerdict {
  if (!model) return { allow: false, why: 'the model is unknown' };
  if (rewriteUsd == null) return { allow: false, why: `no price row for ${model}` };
  if (rewriteUsd >= limits.ceilingUsd) {
    return { allow: false, why: `the rewrite reaches your ${fmtUsd(limits.ceilingUsd)} ceiling` };
  }

  const groupWindows = windowsForModel(allWindows, model);
  const activeClose = groupWindows
    .filter((w) => (w.resetsAt === 0 || w.resetsAt > now) && 100 - w.percentUsed <= limits.reservePercent)
    .sort((a, b) => b.percentUsed - a.percentUsed)[0];

  if (activeClose) {
    const label = activeClose.kind === 'weekly' ? 'weekly' : '5h';
    const leftPct = Math.max(0, 100 - activeClose.percentUsed);
    return {
      allow: false,
      why: `your ${activeClose.group === 'gemini' ? 'Gemini' : 'Claude/3P'} ${label} quota has only ${leftPct}% left (<= ${limits.reservePercent}% reserve)`,
    };
  }

  // Check if we have a fresh weekly reading to confirm room
  const weekly = groupWindows.find((w) => w.kind === 'weekly');
  const fiveH = groupWindows.find((w) => w.kind === 'five_hour');
  let unknownReason = '';
  if (!weekly) {
    unknownReason = 'no weekly quota reading is cached yet';
  } else if (weekly.resetsAt > 0 && weekly.resetsAt <= now) {
    unknownReason = 'the weekly window has reset since the last reading';
  } else if (now - weekly.readAt >= WEEKLY_READING_MAX_AGE_MS) {
    unknownReason = `the weekly reading is ${fmtDuration(now - weekly.readAt)} old`;
  } else if (fiveH && fiveH.resetsAt > 0 && fiveH.resetsAt > now && now - fiveH.readAt >= FIVE_HOUR_READING_MAX_AGE_MS) {
    unknownReason = `the 5h reading is ${fmtDuration(now - fiveH.readAt)} old`;
  }

  if (unknownReason) {
    return {
      allow: true,
      because: `under your ${fmtUsd(limits.ceilingUsd)} ceiling (${unknownReason})`,
    };
  }

  return {
    allow: true,
    because: `quota has room (${formatQuotaSummary(groupWindows, now)})`,
  };
}
