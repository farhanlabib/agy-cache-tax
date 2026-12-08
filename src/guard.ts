import { DEFAULT_TTL_MS, fmtDuration, fmtTokExact, fmtUsd, HOUR_MS, MINUTE_MS } from './duration.js';
import { coldRewriteUsd, resolvePrice, warmReadUsd } from './prices.js';
import { evaluateLimitsVerdict, formatQuotaSummary, windowsForModel } from './quota.js';
import { DEFAULT_CEILING_USD, DEFAULT_RESERVE_PCT } from './store.js';
import type { GlobalConfig, GuardConfig, LimitsConfig, QuotaWindow, SessionState, UsagePoint } from './types.js';

export const ACK_SLACK_MS = MINUTE_MS;

export type GuardDecision =
  | { action: 'allow'; note?: string; consumedAck?: boolean; consumedTest?: boolean }
  | { action: 'warn'; message: string; consumedTest?: boolean }
  | { action: 'refuse'; message: string; ackTimestamp: number; consumedTest?: boolean };

export function effectiveTtlMs(model: string | null | undefined, cfg: GlobalConfig): number {
  if (cfg.ttlOverride || (Number.isFinite(cfg.ttlMs) && cfg.ttlMs > 0 && cfg.ttlMs !== DEFAULT_TTL_MS)) {
    return cfg.ttlMs;
  }
  const price = resolvePrice(model, 0);
  return price?.ttlMs ?? cfg.ttlMs ?? HOUR_MS;
}

export function isCacheCold(
  lastUsage: UsagePoint | null,
  compactedAfterLastTurn: boolean,
  cfg: GlobalConfig,
  now = Date.now(),
  modelOverride?: string | null,
): boolean {
  if (!lastUsage || compactedAfterLastTurn) return false;
  const ttl = effectiveTtlMs(modelOverride || lastUsage.model, cfg);
  return now - lastUsage.ts >= ttl;
}

function buildCostSentence(model: string | null, ctx: number): string {
  const price = resolvePrice(model, ctx);
  const cold = coldRewriteUsd(model, ctx);
  const warm = warmReadUsd(model, ctx);
  const rateText = price ? `$${price.write}/MTok` : 'the uncached rate';
  const warmPart = warm != null ? ` (warm cache read: ~${fmtUsd(warm)})` : '';
  return `Sending this re-writes up to ${fmtTokExact(ctx)} tokens at ${rateText} = ${fmtUsd(cold)}${warmPart}.`;
}

function buildKeepwarmHint(session: SessionState, cfg: GlobalConfig, now: number): string {
  if (session.deadline > now) {
    return `Keepwarm is armed (${fmtDuration(session.deadline - now)} left).`;
  }
  if (cfg.always) {
    return `After this turn, keepwarm always renews for ${fmtDuration(cfg.alwaysMs)}.`;
  }
  if (cfg.autoWarm) {
    return `After this turn, auto-keepwarm will arm for 3h00m.`;
  }
  return `Tip: run /keepwarm 90m before breaks, or /compact to start lighter.`;
}

/**
 * Evaluate whether an incoming user prompt should be allowed, warned, or refused once.
 */
export function evaluateColdSend(params: {
  lastUsage: UsagePoint | null;
  compactedAfterLastTurn: boolean;
  modelName?: string | null;
  session: SessionState;
  cfg: GlobalConfig;
  quotaWindows: QuotaWindow[];
  now?: number;
}): GuardDecision {
  const now = params.now ?? Date.now();
  const { lastUsage, compactedAfterLastTurn, session, cfg, quotaWindows } = params;
  const model = params.modelName || lastUsage?.model || null;

  // Guard test mode: force one cold-guard check on the next user send
  const isTest = Boolean(session.testOnce);
  if (!isTest) {
    if (!lastUsage || compactedAfterLastTurn) return { action: 'allow' };
    if (lastUsage.ctx < cfg.bigTokens) return { action: 'allow' };
    if (!isCacheCold(lastUsage, compactedAfterLastTurn, cfg, now, model)) {
      return { action: 'allow' };
    }
    // Check if the user already saw the refusal for this exact cold cache timestamp and resent
    if (
      session.ackedLastRequestAt > 0 &&
      Math.abs(session.ackedLastRequestAt - lastUsage.ts) < ACK_SLACK_MS
    ) {
      return { action: 'allow', consumedAck: true };
    }
  }

  const ctx = lastUsage?.ctx ?? cfg.bigTokens;
  const ttl = effectiveTtlMs(model, cfg);
  const coldAgoMs = lastUsage ? Math.max(0, now - lastUsage.ts - ttl) : 0;
  const coldUsd = coldRewriteUsd(model, ctx);
  const costLine = buildCostSentence(model, ctx);
  const groupQuota = model ? windowsForModel(quotaWindows, model) : quotaWindows;
  const quotaLine = groupQuota.length ? ` Quota: ${formatQuotaSummary(groupQuota, now)}.` : '';
  const warmHint = buildKeepwarmHint(session, cfg, now);
  const header = isTest
    ? `cache-tax [guard test]: simulating cold cache.`
    : `cache-tax: prompt cache went cold ${fmtDuration(coldAgoMs)} ago.`;

  if (cfg.guard.mode === 'warn' && !isTest) {
    return {
      action: 'warn',
      message: `${header} ${costLine}${quotaLine} ${warmHint}`,
    };
  }

  if (cfg.guard.mode === 'limits' && !isTest) {
    const verdict = evaluateLimitsVerdict(cfg.guard.limits, quotaWindows, coldUsd, model, now);
    if (verdict.allow) {
      return {
        action: 'warn',
        message: `${header} ${costLine} Proceeding (${verdict.because}).`,
      };
    }
    return {
      action: 'refuse',
      ackTimestamp: lastUsage?.ts ?? now,
      message:
        `${header} ${costLine}\n` +
        `Blocked by guard limits: ${verdict.why}.${quotaLine}\n` +
        `Resend your message to proceed anyway, or run /compact (or start a fresh session). ${warmHint}`,
    };
  }

  // Refuse mode (default) — check dollar floor unless testOnce
  if (!isTest && cfg.guard.floorUsd > 0 && coldUsd != null && coldUsd < cfg.guard.floorUsd) {
    return {
      action: 'warn',
      message: `${header} ${costLine} Proceeding (under ${fmtUsd(cfg.guard.floorUsd)} guard floor).`,
    };
  }

  return {
    action: 'refuse',
    ackTimestamp: lastUsage?.ts ?? now,
    consumedTest: isTest,
    message:
      `${header} ${costLine}${quotaLine}\n` +
      (isTest
        ? `This was a one-shot guard test — resend your message normally (no cost was charged).`
        : `Resend your message to pay the rewrite and proceed, or run /compact / start a fresh session to avoid it.\n${warmHint}`),
  };
}

/** Parse words after `guard limits`, e.g. `["20%", "$30"]`. */
export function parseLimitsArgs(words: string[]): LimitsConfig | null {
  let reservePercent: number | null = null;
  let ceilingUsd: number | null = null;

  for (const w of words) {
    const pct = /^(\d{1,3})%$/.exec(w);
    const usd = /^\$(\d+(?:\.\d+)?)$/.exec(w);
    if (pct && reservePercent == null) {
      reservePercent = Number(pct[1]);
    } else if (usd && ceilingUsd == null) {
      ceilingUsd = Number(usd[1]);
    } else {
      return null;
    }
  }

  const out: LimitsConfig = {
    reservePercent: reservePercent ?? DEFAULT_RESERVE_PCT,
    ceilingUsd: ceilingUsd ?? DEFAULT_CEILING_USD,
  };
  if (out.reservePercent < 0 || out.reservePercent > 100) return null;
  if (!Number.isFinite(out.ceilingUsd) || out.ceilingUsd <= 0) return null;
  return out;
}

export type GuardCommandResult =
  | { ok: true; nextGuard?: GuardConfig; setTestOnce?: boolean; message: string }
  | { ok: false; message: string };

/** Parse `/cache-tax guard <args...>`. */
export function parseGuardCommand(args: string[], current: GuardConfig): GuardCommandResult {
  const sub = (args[0] ?? '').toLowerCase();
  const rest = args.slice(1);

  if (!sub) {
    return {
      ok: false,
      message:
        'Usage: /cache-tax guard <warn | refuse [usd] | limits [reserve%] [$ceiling] | default | test>',
    };
  }

  if (sub === 'warn' && rest.length === 0) {
    return {
      ok: true,
      nextGuard: { ...current, mode: 'warn' },
      message: 'cache-tax: guard set to warn (shows cold-send cost and proceeds without blocking).',
    };
  }

  if (sub === 'default' && rest.length === 0) {
    return {
      ok: true,
      nextGuard: {
        mode: 'refuse',
        floorUsd: 0,
        limits: { reservePercent: DEFAULT_RESERVE_PCT, ceilingUsd: DEFAULT_CEILING_USD },
      },
      message: 'cache-tax: guard restored to default (refuse once on cold sends >= 50k tokens).',
    };
  }

  if (sub === 'refuse') {
    if (rest.length === 0) {
      return {
        ok: true,
        nextGuard: { ...current, mode: 'refuse', floorUsd: 0 },
        message: 'cache-tax: guard set to refuse once on any cold send >= 50k tokens.',
      };
    }
    if (rest.length === 1) {
      const raw = rest[0]!.trim().replace(/^\$/, '');
      if (/^\d+(?:\.\d+)?$/.test(raw)) {
        const n = Number(raw);
        if (Number.isFinite(n) && n >= 0) {
          return {
            ok: true,
            nextGuard: { ...current, mode: 'refuse', floorUsd: n },
            message:
              n === 0
                ? 'cache-tax: guard set to refuse once on any cold send >= 50k tokens.'
                : `cache-tax: guard set to refuse once at ${fmtUsd(n)} or more (warn below).`,
          };
        }
      }
    }
    return { ok: false, message: 'Usage: /cache-tax guard refuse [dollar-floor]' };
  }

  if (sub === 'limits') {
    const parsed = parseLimitsArgs(rest);
    if (!parsed) {
      return { ok: false, message: 'Usage: /cache-tax guard limits [reserve%] [$ceiling]' };
    }
    return {
      ok: true,
      nextGuard: { ...current, mode: 'limits', limits: parsed },
      message: `cache-tax: guard set to limits (block when AGY quota <= ${parsed.reservePercent}% left or rewrite >= ${fmtUsd(parsed.ceilingUsd)}).`,
    };
  }

  if (sub === 'test' && rest.length === 0) {
    return {
      ok: true,
      setTestOnce: true,
      message: 'cache-tax: guard test armed — your next prompt in this session will trigger a simulated cold-send refusal.',
    };
  }

  return {
    ok: false,
    message:
      `Unknown guard option "${args.join(' ')}". Use: warn | refuse [usd] | limits [reserve%] [$ceiling] | default | test`,
  };
}
