import fs from 'node:fs';
import { DEFAULT_TTL_MS } from './duration.js';
import { getPricesPath } from './paths.js';
import type { PriceTier, QuotaGroup, ResolvedPrice } from './types.js';

type RawFamilyEntry =
  | [number, number, number]
  | [number, number, number, number]
  | {
      quotaGroup?: QuotaGroup;
      ttlSec?: number;
      read?: number;
      write?: number;
      input?: number;
      output?: number;
      tiers?: Array<{
        maxContext?: number | null;
        read: number;
        write: number;
        input?: number;
        output?: number;
      }>;
    };

type RawPricesFile = {
  effective?: string;
  defaultTtlSec?: number;
  families?: Record<string, RawFamilyEntry>;
};

type NormalizedFamily = {
  quotaGroup: QuotaGroup;
  ttlMs: number;
  tiers: PriceTier[];
};

type PriceTable = {
  effective: string | null;
  defaultTtlMs: number;
  families: Record<string, NormalizedFamily>;
};

function isFiniteNonNeg(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function inferQuotaGroup(familyKey: string): QuotaGroup {
  if (!familyKey || familyKey.startsWith('gemini') || familyKey.includes('orchestrator')) return 'gemini';
  return '3p';
}

function normalizeEntry(key: string, raw: RawFamilyEntry, defaultTtlMs: number): NormalizedFamily | null {
  if (Array.isArray(raw)) {
    // [read, write, output] or [read, write, input, output]
    if (raw.length === 3 && raw.every(isFiniteNonNeg)) {
      const [read, write, output] = raw;
      return {
        quotaGroup: inferQuotaGroup(key),
        ttlMs: defaultTtlMs,
        tiers: [{ maxContext: null, read, write, input: write / 2, output }],
      };
    }
    if (raw.length === 4 && raw.every(isFiniteNonNeg)) {
      const [read, write, input, output] = raw;
      return {
        quotaGroup: inferQuotaGroup(key),
        ttlMs: defaultTtlMs,
        tiers: [{ maxContext: null, read, write, input, output }],
      };
    }
    return null;
  }

  if (!raw || typeof raw !== 'object') return null;

  const quotaGroup: QuotaGroup =
    raw.quotaGroup === 'gemini' || raw.quotaGroup === '3p' ? raw.quotaGroup : inferQuotaGroup(key);
  const ttlMs =
    typeof raw.ttlSec === 'number' && Number.isFinite(raw.ttlSec) && raw.ttlSec > 0
      ? raw.ttlSec * 1000
      : defaultTtlMs;

  const rawTiers = Array.isArray(raw.tiers)
    ? raw.tiers
    : isFiniteNonNeg(raw.read) && isFiniteNonNeg(raw.write)
      ? [{ maxContext: null, read: raw.read, write: raw.write, input: raw.input, output: raw.output }]
      : [];

  const tiers: PriceTier[] = [];
  for (const t of rawTiers) {
    if (!t || !isFiniteNonNeg(t.read) || !isFiniteNonNeg(t.write)) return null;
    const maxContext = t.maxContext == null ? null : t.maxContext;
    if (maxContext != null && (!Number.isSafeInteger(maxContext) || maxContext <= 0)) return null;
    const input = isFiniteNonNeg(t.input) ? t.input : t.write;
    const output = isFiniteNonNeg(t.output) ? t.output : t.write * 2.5;
    tiers.push({ maxContext, read: t.read, write: t.write, input, output });
  }
  if (!tiers.length) return null;
  tiers.sort((a, b) => (a.maxContext ?? Infinity) - (b.maxContext ?? Infinity));
  return { quotaGroup, ttlMs, tiers };
}

/**
 * Normalize an AGY model ID or display name into a pricing family key.
 * Strips provider wrappers, effort suffixes (`-low`, `-medium`, `-high`, `-xhigh`, `-max`, `(High)`),
 * snapshot dates (`-20260101`), and `claude-` prefix. Never downgrades an unknown newer version.
 */
export function normalizeModelFamily(model: string | null | undefined): string {
  if (!model) return '';
  let m = model.trim().toLowerCase();
  if (!m) return '';

  // Remove bracketed context/effort tags like [1m] or (High) in any order
  while (true) {
    const next = m
      .replace(/\s*\[1m\]\s*$/i, '')
      .replace(/\s*\((low|medium|high|xhigh|max)\)\s*$/i, '')
      .trim();
    if (next === m) break;
    m = next;
  }

  // Handle "Orchestrator (Neon)" / "Orchestrator (Carbon)" display names
  if (/^orchestrator(?:\s*\([^)]+\))?$/.test(m)) {
    return 'gemini-pro-orchestrator';
  }

  // Strip provider prefixes (e.g. us.anthropic.claude-...)
  const wrapper = /^(?:(?:us|eu|apac|global)\.)?(?:anthropic|google)\./;
  if (wrapper.test(m)) {
    m = m.replace(wrapper, '').replace(/-v\d+(?::\d+)?$/, '');
  }

  // Replace spaces and dots with dashes
  m = m.replace(/[\s.]+/g, '-');

  // Strip claude- prefix
  m = m.replace(/^claude-/, '');

  // Strip snapshot dates (-20260101 / @20260101) and AGY effort suffixes in any order
  while (true) {
    const next = m
      .replace(/[-@]20\d{6}$/, '')
      .replace(/-(?:low|medium|high|xhigh|max)$/, '');
    if (next === m) break;
    m = next;
  }

  // Strip orchestrator variant suffixes (gemini-pro-orchestrator-neon -> gemini-pro-orchestrator)
  m = m.replace(/^gemini-pro-orchestrator-(?:neon|carbon|argon)$/, 'gemini-pro-orchestrator');

  return m;
}

let cachedPriceTableKey = '';
let cachedPriceTable: PriceTable | null = null;

export function loadPriceTable(pricesFilePath = getPricesPath(), overrideEnv = process.env.CACHE_TAX_PRICES): PriceTable {
  let mtimeMs = -1;
  try {
    mtimeMs = fs.statSync(pricesFilePath).mtimeMs;
  } catch {
    mtimeMs = -1;
  }
  const cacheKey = `${pricesFilePath}\0${overrideEnv ?? ''}\0${mtimeMs}`;
  if (cachedPriceTable && cachedPriceTableKey === cacheKey) {
    return cachedPriceTable;
  }

  let defaultTtlMs = DEFAULT_TTL_MS;
  let effective: string | null = null;
  const families: Record<string, NormalizedFamily> = Object.create(null);

  try {
    const raw = JSON.parse(fs.readFileSync(pricesFilePath, 'utf8')) as RawPricesFile;
    if (typeof raw.effective === 'string') effective = raw.effective;
    if (typeof raw.defaultTtlSec === 'number' && raw.defaultTtlSec > 0) {
      defaultTtlMs = raw.defaultTtlSec * 1000;
    }
    for (const [k, v] of Object.entries(raw.families ?? {})) {
      const key = normalizeModelFamily(k) || k.toLowerCase();
      const norm = normalizeEntry(key, v, defaultTtlMs);
      if (norm) families[key] = norm;
    }
  } catch {
    // Missing/malformed prices.json leaves table empty -> n/a dollars
  }

  if (overrideEnv) {
    try {
      const extra = JSON.parse(overrideEnv) as Record<string, RawFamilyEntry>;
      for (const [k, v] of Object.entries(extra ?? {})) {
        const key = normalizeModelFamily(k) || k.toLowerCase();
        const norm = normalizeEntry(key, v, defaultTtlMs);
        if (norm) families[key] = norm;
      }
    } catch {
      // Ignore malformed CACHE_TAX_PRICES override
    }
  }

  const table: PriceTable = { effective, defaultTtlMs, families };
  cachedPriceTableKey = cacheKey;
  cachedPriceTable = table;
  return table;
}

export function resolvePrice(
  model: string | null | undefined,
  contextTokens: number,
  table?: PriceTable,
): ResolvedPrice | null {
  const t = table ?? loadPriceTable();
  const family = normalizeModelFamily(model);
  if (!family || !Object.hasOwn(t.families, family)) return null;
  const entry = t.families[family]!;
  const ctx = Math.max(0, Number(contextTokens) || 0);
  const tier = entry.tiers.find((x) => x.maxContext == null || ctx <= x.maxContext) ?? entry.tiers[entry.tiers.length - 1]!;
  return {
    family,
    quotaGroup: entry.quotaGroup,
    ttlMs: entry.ttlMs,
    read: tier.read,
    write: tier.write,
    input: tier.input,
    output: tier.output,
  };
}

export function quotaGroupForModel(model: string | null | undefined, table?: PriceTable): QuotaGroup {
  const resolved = resolvePrice(model, 0, table);
  if (resolved) return resolved.quotaGroup;
  const family = normalizeModelFamily(model);
  return inferQuotaGroup(family);
}

export function coldRewriteUsd(model: string | null | undefined, contextTokens: number, table?: PriceTable): number | null {
  const p = resolvePrice(model, contextTokens, table);
  if (!p || contextTokens <= 0) return null;
  return (contextTokens * p.write) / 1e6;
}

export function warmReadUsd(model: string | null | undefined, contextTokens: number, table?: PriceTable): number | null {
  const p = resolvePrice(model, contextTokens, table);
  if (!p || contextTokens <= 0) return null;
  return (contextTokens * p.read) / 1e6;
}

export function requestCostUsd(
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number },
  price: ResolvedPrice,
): number {
  return (
    (usage.cacheRead * price.read +
      usage.cacheWrite * price.write +
      usage.input * price.input +
      usage.output * price.output) /
    1e6
  );
}

export function breakEvenPings(model: string | null | undefined, contextTokens: number, table?: PriceTable): number | null {
  const p = resolvePrice(model, contextTokens, table);
  if (!p || contextTokens <= 0 || p.read <= 0) return null;
  return Math.floor(p.write / p.read);
}
