#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fmtDuration, fmtTok, fmtUsd } from './duration.js';
import { effectiveTtlMs } from './guard.js';
import { resolveExistingTranscript } from './paths.js';
import { coldRewriteUsd } from './prices.js';
import { extractDisabledKeysFromStatusLine, parseQuotaFromStatusLine, updateQuotaCache, windowsForModel, } from './quota.js';
import { loadGlobalConfig, loadQuotaSnapshot, loadSessionState, saveSessionState } from './store.js';
import { readLastUsage } from './transcript.js';
const ANSI = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    brightGreen: '\x1b[92m',
    yellow: '\x1b[33m',
    brightYellow: '\x1b[93m',
    brightRed: '\x1b[91m',
    orange: '\x1b[38;5;208m',
    cyan: '\x1b[36m',
    brightCyan: '\x1b[96m',
    gray: '\x1b[90m',
    white: '\x1b[97m',
};
function c(text, code, useColor) {
    return useColor ? `${code}${text}${ANSI.reset}` : text;
}
function renderBar(fraction, width, fillColor, useColor) {
    const clamped = Math.max(0, Math.min(1, fraction));
    const filled = Math.round(clamped * width);
    const empty = Math.max(0, width - filled);
    if (!useColor)
        return `[${'#'.repeat(filled)}${'-'.repeat(empty)}]`;
    return c('█'.repeat(filled), fillColor, true) + c('░'.repeat(empty), ANSI.gray, true);
}
function quotaColor(leftPct) {
    if (leftPct <= 15)
        return ANSI.brightRed + ANSI.bold;
    if (leftPct <= 35)
        return ANSI.brightYellow;
    return ANSI.brightGreen;
}
function selectQuotaList(windows, model) {
    if (!windows.length)
        return [];
    if (model) {
        const g = windowsForModel(windows, model);
        if (g.length)
            return g;
    }
    const active = windows.filter((w) => w.resetsAt > 0 || w.percentUsed > 0);
    const pool = active.length ? active : windows;
    const gemini = pool.filter((w) => w.group === 'gemini');
    if (gemini.length)
        return gemini;
    const thirdParty = pool.filter((w) => w.group === '3p');
    return thirdParty.length ? thirdParty : pool;
}
function formatQuotaBars(windows, model, now, useColor, barWidth, showFiveHReset, showWeeklyReset) {
    const list = selectQuotaList(windows, model);
    if (!list.length)
        return [];
    const fiveH = list.find((w) => w.kind === 'five_hour');
    const weekly = list.find((w) => w.kind === 'weekly');
    const segments = [];
    if (fiveH) {
        if (fiveH.resetsAt > 0 && fiveH.resetsAt <= now) {
            segments.push(`${c('5h', ANSI.dim, useColor)} ${c('reset', ANSI.dim, useColor)}`);
        }
        else {
            const left = Math.max(0, 100 - fiveH.percentUsed);
            const col = quotaColor(left);
            const bar = renderBar(left / 100, barWidth, col, useColor);
            const reset = showFiveHReset && fiveH.resetsAt > now ? c(` (${fmtDuration(fiveH.resetsAt - now)})`, ANSI.dim, useColor) : '';
            segments.push(`${c('5h', ANSI.dim, useColor)} ${bar} ${c(`${left}%`, col, useColor)}${reset}`);
        }
    }
    if (weekly) {
        if (weekly.resetsAt > 0 && weekly.resetsAt <= now) {
            segments.push(`${c('wk', ANSI.dim, useColor)} ${c('reset', ANSI.dim, useColor)}`);
        }
        else {
            const left = Math.max(0, 100 - weekly.percentUsed);
            const col = quotaColor(left);
            const bar = renderBar(left / 100, barWidth, col, useColor);
            const reset = showWeeklyReset && weekly.resetsAt > now ? c(` (${fmtDuration(weekly.resetsAt - now)})`, ANSI.dim, useColor) : '';
            segments.push(`${c('wk', ANSI.dim, useColor)} ${bar} ${c(`${left}%`, col, useColor)}${reset}`);
        }
    }
    return segments;
}
function formatKeepwarmBadge(session, cfg, lastUsageTs, remainingMs, now, useColor, compact) {
    if (session.stopped) {
        return c(useColor ? '🟠 kw stopped' : 'kw stopped', ANSI.orange, useColor);
    }
    if (session.deadline > now) {
        const left = fmtDuration(session.deadline - now);
        const icon = useColor ? '🟢 ' : '';
        if (session.pingSkipped)
            return c(`${icon}kw ${left} (cap)`, ANSI.yellow, useColor);
        if (!lastUsageTs || remainingMs <= 0)
            return c(`${icon}kw ${left}`, ANSI.brightCyan, useColor);
        const lastActivity = Math.max(lastUsageTs, session.lastPing?.at ?? 0);
        const nextPingAt = lastActivity + session.everyMs;
        if (nextPingAt >= session.deadline) {
            return c(`${icon}kw ${left}`, ANSI.brightGreen, useColor);
        }
        const pingIn = fmtDuration(Math.max(0, nextPingAt - now));
        return c(compact ? `${icon}kw ${left}` : `${icon}kw ${left} · ping ${pingIn}`, ANSI.brightGreen, useColor);
    }
    if (cfg.always) {
        return c(`${useColor ? '🟢 ' : ''}kw always`, ANSI.cyan, useColor);
    }
    return null;
}
export function renderStatusLine(payload, now = Date.now()) {
    const useColor = !process.env.NO_COLOR && process.env.CACHE_TAX_NO_COLOR !== '1';
    const width = typeof payload.terminal_width === 'number' && payload.terminal_width > 0 ? payload.terminal_width : 120;
    const compact = width < 105;
    const barWidth = width < 90 ? 5 : 8;
    const sep = c(' │ ', ANSI.gray, useColor);
    const dot = c(' · ', ANSI.dim, useColor);
    const cfg = loadGlobalConfig();
    // Persist live quota snapshot whenever AGY pipes quota into the statusline
    let quotaWindows = [];
    if (payload.quota && Object.keys(payload.quota).length > 0) {
        const parsedQuota = parseQuotaFromStatusLine(payload.quota, now);
        const disabledKeys = extractDisabledKeysFromStatusLine(payload.quota);
        if (parsedQuota.length > 0 || disabledKeys.length > 0) {
            try {
                quotaWindows = updateQuotaCache(parsedQuota, now, disabledKeys).windows;
            }
            catch {
                quotaWindows = parsedQuota;
            }
        }
    }
    if (!quotaWindows.length) {
        quotaWindows = loadQuotaSnapshot()?.windows ?? [];
    }
    const sid = payload.conversation_id || payload.session_id || '';
    const transcriptPath = resolveExistingTranscript(payload.transcript_path, sid);
    const session = loadSessionState(sid, transcriptPath, payload.cwd || '');
    const tail = readLastUsage(transcriptPath);
    const compactedAfterLastTurn = tail.compactedAfterLastTurn;
    const model = payload.model?.id || payload.model?.display_name || tail.lastUsage?.model || null;
    const cu = payload.context_window?.current_usage;
    const liveCtx = cu
        ? (cu.input_tokens ?? 0) + (cu.cache_read_input_tokens ?? 0) + (cu.cache_creation_input_tokens ?? 0)
        : 0;
    const totalTokCounter = (payload.context_window?.total_input_tokens ?? 0) + (payload.context_window?.total_output_tokens ?? 0);
    // If transcript_path didn't yield a usage row yet (e.g. non-existent path or unflushed turn),
    // fall back cleanly to AGY's live `context_window.current_usage` counter!
    let lastUsage = tail.lastUsage;
    if (!lastUsage && !compactedAfterLastTurn && liveCtx > 0) {
        const changed = !session.lastLiveUsageAt ||
            (totalTokCounter > 0 ? totalTokCounter !== session.lastLiveTotalTok : liveCtx !== session.lastLiveCtx);
        let liveTs = session.lastLiveUsageAt || now;
        if (changed) {
            liveTs = now;
            session.lastLiveUsageAt = now;
            session.lastLiveTotalTok = totalTokCounter;
            session.lastLiveCtx = liveCtx;
            if (sid) {
                try {
                    saveSessionState(session);
                }
                catch {
                    // ignore
                }
            }
        }
        lastUsage = {
            ts: liveTs,
            stepIndex: 0,
            model,
            input: cu?.input_tokens ?? 0,
            cacheRead: cu?.cache_read_input_tokens ?? 0,
            cacheWrite: cu?.cache_creation_input_tokens ?? 0,
            output: cu?.output_tokens ?? 0,
            ctx: liveCtx,
        };
    }
    const ctx = compactedAfterLastTurn ? 0 : liveCtx || lastUsage?.ctx || 0;
    const ttl = effectiveTtlMs(model, cfg);
    const segments = [];
    if (compactedAfterLastTurn) {
        segments.push(c(useColor ? '◌ compacted' : '[compacted]', ANSI.gray + ANSI.bold, useColor));
        const kw = formatKeepwarmBadge(session, cfg, null, 0, now, useColor, compact);
        if (kw)
            segments.push(kw);
        segments.push(...formatQuotaBars(quotaWindows, model, now, useColor, barWidth, !compact, true));
        return segments.join(sep);
    }
    if (!lastUsage) {
        segments.push(c(useColor ? '⚡ cache ready' : '[cache-tax] ready', ANSI.brightCyan + ANSI.bold, useColor));
        const kw = formatKeepwarmBadge(session, cfg, null, 0, now, useColor, compact);
        if (kw)
            segments.push(kw);
        segments.push(...formatQuotaBars(quotaWindows, model, now, useColor, barWidth, !compact, true));
        return segments.join(sep);
    }
    const elapsed = Math.max(0, now - lastUsage.ts);
    const remaining = ttl - elapsed;
    const coldUsd = coldRewriteUsd(model, ctx);
    if (remaining <= 0) {
        const bits = [
            c(useColor ? `🧊 cold ${fmtDuration(-remaining)} ago` : `[cold] ${fmtDuration(-remaining)} ago`, ANSI.orange + ANSI.bold, useColor),
        ];
        if (ctx > 0)
            bits.push(c(`${fmtTok(ctx)}`, ANSI.white + ANSI.bold, useColor));
        if (coldUsd != null)
            bits.push(c(`rewrite ~${fmtUsd(coldUsd)}`, ANSI.brightYellow, useColor));
        segments.push(bits.join(dot));
    }
    else {
        const fraction = ttl > 0 ? remaining / ttl : 0;
        const warnSoon = remaining <= 10 * 60 * 1000;
        const midWarn = remaining <= 20 * 60 * 1000;
        const barColor = warnSoon ? ANSI.brightRed : midWarn ? ANSI.brightYellow : ANSI.brightGreen;
        const label = warnSoon
            ? c(useColor ? `⏳ ${fmtDuration(remaining)}` : `[warm] ${fmtDuration(remaining)}`, ANSI.brightYellow + ANSI.bold, useColor)
            : c(useColor ? `🔥 warm ${fmtDuration(remaining)}` : `[warm] ${fmtDuration(remaining)}`, ANSI.brightGreen + ANSI.bold, useColor);
        const ttlBar = renderBar(fraction, Math.min(6, barWidth), barColor, useColor);
        const bits = [`${label} ${ttlBar}`];
        if (ctx > 0)
            bits.push(c(`${fmtTok(ctx)}`, ANSI.white + ANSI.bold, useColor));
        if (coldUsd != null)
            bits.push(c(`~${fmtUsd(coldUsd)}`, ANSI.dim, useColor));
        segments.push(bits.join(dot));
    }
    const kw = formatKeepwarmBadge(session, cfg, lastUsage.ts, remaining, now, useColor, compact);
    if (kw)
        segments.push(kw);
    segments.push(...formatQuotaBars(quotaWindows, model, now, useColor, barWidth, !compact, true));
    return segments.join(sep);
}
function main() {
    try {
        const raw = fs.readFileSync(0, 'utf8').trim();
        const payload = raw ? JSON.parse(raw) : {};
        const out = renderStatusLine(payload);
        if (out)
            process.stdout.write(out + '\n');
    }
    catch {
        const useColor = !process.env.NO_COLOR && process.env.CACHE_TAX_NO_COLOR !== '1';
        process.stdout.write((useColor ? '⚡ cache ready' : '[cache-tax] ready') + '\n');
    }
}
let isEntry = false;
try {
    isEntry = Boolean(process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]));
}
catch {
    isEntry = false;
}
if (isEntry) {
    main();
}
