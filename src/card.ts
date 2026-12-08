import { fmtDuration, fmtTok, fmtTokExact, fmtUsd } from './duration.js';
import { effectiveTtlMs, isCacheCold } from './guard.js';
import { isDaemonProcessAlive } from './keepwarm.js';
import { breakEvenPings, coldRewriteUsd, resolvePrice, warmReadUsd } from './prices.js';
import { formatQuotaSummary, windowsForModel } from './quota.js';
import type { GlobalConfig, QuotaWindow, SessionState, TranscriptSummary } from './types.js';

function guardDescription(cfg: GlobalConfig): string {
  if (cfg.guard.mode === 'warn') {
    return 'warn only (/cache-tax guard refuse to block cold sends)';
  }
  if (cfg.guard.mode === 'limits') {
    const { reservePercent, ceilingUsd } = cfg.guard.limits;
    return `limits (block when quota <= ${reservePercent}% left or rewrite >= ${fmtUsd(ceilingUsd)})`;
  }
  return cfg.guard.floorUsd > 0
    ? `refuse once at ${fmtUsd(cfg.guard.floorUsd)}+ (warn below)`
    : 'refuse once on cold sends >= ' + fmtTok(cfg.bigTokens) + ' tokens';
}

export function renderKeepwarmStatus(params: {
  session: SessionState;
  cfg: GlobalConfig;
  summary: TranscriptSummary | null;
  now?: number;
}): string {
  const now = params.now ?? Date.now();
  const { session, cfg, summary } = params;
  const lines: string[] = [];

  if (session.stopped) {
    lines.push(`Keepwarm: STOPPED (${session.stopped})`);
  } else if (session.deadline > now) {
    const alive = isDaemonProcessAlive(session.daemonPid, session.sid);
    const daemonLabel = alive ? `daemon pid ${session.daemonPid}` : 'daemon inactive';
    lines.push(
      `Keepwarm: ARMED — ${fmtDuration(session.deadline - now)} left (every ${fmtDuration(session.everyMs)}, ${daemonLabel})`,
    );
    if (session.pingSkipped) {
      lines.push(`  Status: ping skipped (idle spend budget reached — waiting for your next turn)`);
    } else if (summary?.lastUsage && !summary.compactedAfterLastTurn) {
      const nextDue = session.lastPing && session.lastPing.at > summary.lastUsage.ts
        ? session.lastPing.at + session.everyMs
        : summary.lastUsage.ts + session.everyMs;
      if (isCacheCold(summary.lastUsage, summary.compactedAfterLastTurn, cfg, now)) {
        lines.push(`  Next ping: cache is cold now — first ping ${fmtDuration(session.everyMs)} after your next turn`);
      } else if (nextDue >= session.deadline) {
        lines.push(`  Next ping: none (window ends in ${fmtDuration(session.deadline - now)} before next ping)`);
      } else {
        lines.push(`  Next ping: in ${fmtDuration(Math.max(0, nextDue - now))}`);
      }
    } else {
      lines.push(`  Next ping: waiting for the first model turn`);
    }
  } else {
    lines.push('Keepwarm: OFF (/keepwarm 90m to arm, /keepwarm always to auto-renew)');
  }

  if (cfg.always) {
    lines.push(`Always mode: ON (${fmtDuration(cfg.alwaysMs)} rolling window)`);
  }
  lines.push(`Auto-warm after cold write: ${cfg.autoWarm ? 'ON (3h)' : 'OFF'} · Ping floor: ${cfg.pingFloor || 'off'}`);

  if (session.lastPing) {
    const p = session.lastPing;
    lines.push(
      `Last ping: ${fmtDuration(now - p.at)} ago — read ${fmtTok(p.read)}, write ${fmtTok(p.write > 0 ? p.write : p.input)}, ${fmtUsd(p.usd)} (${p.warm ? 'warm hit' : 'cold'})`,
    );
  }

  return lines.join('\n');
}

export function renderStatusCard(params: {
  sid: string;
  session: SessionState;
  cfg: GlobalConfig;
  summary: TranscriptSummary | null;
  quotaWindows: QuotaWindow[];
  now?: number;
}): string {
  const now = params.now ?? Date.now();
  const { sid, session, cfg, summary, quotaWindows } = params;
  const last = summary?.lastUsage ?? null;
  const compacted = summary?.compactedAfterLastTurn ?? false;
  const model = last?.model ?? null;
  const ctx = last?.ctx ?? 0;
  const ttl = effectiveTtlMs(model, cfg);
  const price = resolvePrice(model, ctx);

  let stateLabel = 'UNKNOWN (no turns yet)';
  if (compacted) {
    stateLabel = 'COMPACTED (waiting for next turn to seed prefix)';
  } else if (last) {
    const elapsed = Math.max(0, now - last.ts);
    if (elapsed >= ttl) {
      stateLabel = `COLD (expired ${fmtDuration(elapsed - ttl)} ago)`;
    } else {
      stateLabel = `WARM (${fmtDuration(ttl - elapsed)} left in ${fmtDuration(ttl)} TTL)`;
    }
  }

  const lines: string[] = [];
  lines.push(`=== Cache Tax (AGY) ===`);
  lines.push(`Session:   ${sid || 'none'}`);
  lines.push(`Cache:     ${stateLabel}`);

  if (last && !compacted) {
    const cold = coldRewriteUsd(model, ctx);
    const warm = warmReadUsd(model, ctx);
    const be = breakEvenPings(model, ctx);
    lines.push(`Model:     ${model ?? 'unknown'}${price ? ` (${price.family})` : ' (unpriced — n/a dollars)'}`);
    lines.push(`Context:   ${fmtTokExact(ctx)} tokens`);
    lines.push(
      `Comeback:  cold rewrite ~${fmtUsd(cold)} vs warm read ~${fmtUsd(warm)}` +
        (be != null ? ` (break-even <= ${be} pings)` : ''),
    );
  }

  const groupQuota = model ? windowsForModel(quotaWindows, model) : quotaWindows;
  lines.push(`Quota:     ${formatQuotaSummary(groupQuota.length ? groupQuota : quotaWindows, now)}`);
  lines.push(`Guard:     ${guardDescription(cfg)}`);
  lines.push(renderKeepwarmStatus({ session, cfg, summary, now }));

  if (summary && summary.requests > 0) {
    const totalMissTokens = summary.coldWrites.reduce((acc, m) => acc + m.tokens, 0);
    const pricedMisses = summary.coldWrites.filter((m) => m.usd != null);
    const totalMissUsd =
      pricedMisses.length === summary.coldWrites.length
        ? pricedMisses.reduce((acc, m) => acc + (m.usd ?? 0), 0)
        : null;
    lines.push(
      `Session:   ${summary.requests} reqs · read ${fmtTok(summary.totalRead)} (${fmtUsd(summary.readUsd)}) · ` +
        `uncached/write ${fmtTok(summary.totalWrite + summary.totalInput)} (${fmtUsd(summary.writeUsd)})`,
    );
    lines.push(
      `Cold tax:  ${summary.coldWrites.length} cold rewrite${summary.coldWrites.length === 1 ? '' : 's'}` +
        (summary.coldWrites.length > 0
          ? ` (${fmtTok(totalMissTokens)} tokens, ~${fmtUsd(totalMissUsd)})`
          : ' — zero cache tax paid so far'),
    );
  }

  if (session.pingsCount > 0) {
    const allUnpriced = session.pingsUnpriced >= session.pingsCount;
    const costLabel = allUnpriced ? 'n/a' : `~${fmtUsd(session.pingsUsd)}`;
    const unpricedNote = allUnpriced
      ? ', unpriced'
      : session.pingsUnpriced > 0
        ? `, ${session.pingsUnpriced} unpriced`
        : '';
    lines.push(
      `Pings:     ${session.pingsCount} ping${session.pingsCount === 1 ? '' : 's'} (${costLabel}${unpricedNote})`,
    );
  }

  return lines.join('\n');
}
