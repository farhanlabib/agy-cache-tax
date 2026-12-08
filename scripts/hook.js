#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderKeepwarmStatus, renderStatusCard } from './card.js';
import { AUTO_WARM_MS, fmtDuration, fmtTokExact, fmtUsd } from './duration.js';
import { evaluateColdSend, isCacheCold, parseGuardCommand } from './guard.js';
import { armKeepwarmSession, disarmKeepwarmSession, parseKeepwarmCommand, PING_PROMPT, } from './keepwarm.js';
import { resolveExistingTranscript } from './paths.js';
import { coldRewriteUsd } from './prices.js';
import { getQuotaWindows } from './quota.js';
import { appendLog, loadGlobalConfig, loadSessionState, saveGlobalConfig, saveSessionState, } from './store.js';
import { readLastUsage, scanTranscript } from './transcript.js';
import { ensureStatusLineAutoInstalled } from './statusline-setup.js';
function extractSlashInput(rawInput) {
    const trimmed = rawInput.trim();
    const m = /^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(trimmed);
    return (m ? m[1] : trimmed).trim();
}
function handleDirectSlashCommand(input, now) {
    if (process.env.CACHE_TAX_DIRECT_SLASH === '0')
        return null;
    const raw = extractSlashInput(input.lastUserInput ?? '');
    if (!raw.startsWith('/'))
        return null;
    const parts = raw.split(/\s+/);
    const rawCmd = parts[0].toLowerCase();
    const cmd = rawCmd === '/cache-tax:cache-tax'
        ? '/cache-tax'
        : rawCmd === '/cache-tax:keepwarm'
            ? '/keepwarm'
            : rawCmd;
    const args = parts.slice(1);
    if (cmd !== '/cache-tax' && cmd !== '/keepwarm')
        return null;
    const sid = input.conversationId || '';
    const transcriptPath = resolveExistingTranscript(input.transcriptPath, sid);
    const cfg = loadGlobalConfig();
    const { lastUsage, compactedAfterLastTurn } = readLastUsage(transcriptPath);
    const cold = isCacheCold(lastUsage, compactedAfterLastTurn, cfg, now, input.modelName);
    // Only short-circuit with zero-token PreInvocation output when cache is COLD (to avoid paying a cold rewrite)
    // or when CACHE_TAX_DIRECT_SLASH=1 is explicitly forced. When warm, let the bundled skill reply cleanly.
    if (!cold && process.env.CACHE_TAX_DIRECT_SLASH !== '1')
        return null;
    const session = loadSessionState(sid, transcriptPath, input.cwd || '');
    const summary = scanTranscript(transcriptPath);
    let responseText = '';
    if (cmd === '/cache-tax') {
        if (args.length === 0 || args[0].toLowerCase() === 'status') {
            const quota = getQuotaWindows({ allowCliFetch: true, now, timeoutMs: 2000 });
            responseText = renderStatusCard({ sid, session, cfg, summary, quotaWindows: quota, now });
        }
        else if (args[0].toLowerCase() === 'guard') {
            const res = parseGuardCommand(args.slice(1), cfg.guard);
            if (res.ok) {
                if (res.nextGuard) {
                    cfg.guard = res.nextGuard;
                    saveGlobalConfig(cfg);
                }
                if (res.setTestOnce) {
                    session.testOnce = true;
                    saveSessionState(session);
                }
            }
            responseText = res.message;
        }
        else {
            responseText =
                'Usage:\n' +
                    '  /cache-tax\n' +
                    '  /cache-tax guard <warn | refuse [usd] | limits [reserve%] [$ceiling] | default | test>\n' +
                    '  /keepwarm [duration] [every <1m..59m>] | always [1h..168h] | status | off';
        }
    }
    else if (cmd === '/keepwarm') {
        const action = parseKeepwarmCommand(args, cfg.defaultEveryMs);
        if (action.kind === 'error') {
            responseText = action.message;
        }
        else if (action.kind === 'status') {
            responseText = renderKeepwarmStatus({ session, cfg, summary, now });
        }
        else if (action.kind === 'off') {
            responseText = disarmKeepwarmSession({ session, cfg, forgetAlways: true });
        }
        else if (action.kind === 'always') {
            cfg.always = true;
            cfg.alwaysMs = action.alwaysMs;
            saveGlobalConfig(cfg);
            const armMsg = armKeepwarmSession({
                session,
                cfg,
                durationMs: action.alwaysMs,
                everyMs: cfg.defaultEveryMs,
                now,
            });
            responseText = `cache-tax: keepwarm always ON (${fmtDuration(action.alwaysMs)} rolling window).\n${armMsg}`;
        }
        else if (action.kind === 'arm') {
            responseText = armKeepwarmSession({
                session,
                cfg,
                durationMs: action.durationMs,
                everyMs: action.everyMs,
                now,
            });
        }
    }
    return {
        injectSteps: [{ errorMessage: { userMessage: responseText } }],
        terminationBehavior: 'terminate',
    };
}
export function handleHookEvent(input, now = Date.now()) {
    const event = input.hookEventName;
    const sid = input.conversationId || '';
    const transcriptPath = resolveExistingTranscript(input.transcriptPath, sid);
    const cwd = input.cwd || input.workspacePaths?.[0] || '';
    const cfg = loadGlobalConfig();
    const session = loadSessionState(sid, transcriptPath, cwd);
    if (event === 'SessionStart') {
        if (sid)
            saveSessionState(session);
        // Auto-wire AGY CLI statusLine on first startup so users see Cache Tax immediately without manual setup
        ensureStatusLineAutoInstalled();
        const { lastUsage, compactedAfterLastTurn } = readLastUsage(transcriptPath);
        if (lastUsage &&
            !compactedAfterLastTurn &&
            lastUsage.ctx >= cfg.bigTokens &&
            isCacheCold(lastUsage, compactedAfterLastTurn, cfg, now, input.modelName)) {
            const model = input.modelName || lastUsage.model;
            const usd = coldRewriteUsd(model, lastUsage.ctx);
            return {
                injectSteps: [
                    {
                        systemMessage: {
                            systemMessage: `cache-tax: resumed a cold session (~${fmtTokExact(lastUsage.ctx)} tokens, estimated rewrite ${fmtUsd(usd)}). ` +
                                `Guard mode is "${cfg.guard.mode}". Run /cache-tax for details or /compact to start lighter.`,
                            metadata: { source: 'cache-tax', event: 'SessionStart' },
                        },
                    },
                ],
            };
        }
        if (cfg.always && sid && session.deadline <= now) {
            armKeepwarmSession({ session, cfg, durationMs: cfg.alwaysMs, everyMs: cfg.defaultEveryMs, now });
        }
        return {};
    }
    if (event === 'PreInvocation') {
        // Never guard internal keepwarm pings
        if (process.env.CACHE_TAX_PING === '1' || (input.lastUserInput ?? '').trim() === PING_PROMPT) {
            return {};
        }
        // Only run guard on the initial model call of a user turn (not mid-turn tool-result continuations)
        if (typeof input.invocationNum === 'number' && input.invocationNum > 0) {
            return {};
        }
        // Also auto-wire statusLine if the session started before the plugin was installed
        ensureStatusLineAutoInstalled();
        // Zero-token fast path for `/cache-tax` and `/keepwarm` when raw slash input reaches PreInvocation
        const directSlash = handleDirectSlashCommand(input, now);
        if (directSlash)
            return directSlash;
        // Never block other built-in slash commands (e.g. /compact, /clear, /help)
        const trimmedInput = (input.lastUserInput ?? '').trim();
        if (trimmedInput.startsWith('/')) {
            return {};
        }
        const { lastUsage, compactedAfterLastTurn } = readLastUsage(transcriptPath);
        const quotaWindows = cfg.guard.mode === 'limits'
            ? getQuotaWindows({ allowCliFetch: true, now, timeoutMs: 2000 })
            : getQuotaWindows({ allowCliFetch: false, now });
        const decision = evaluateColdSend({
            lastUsage,
            compactedAfterLastTurn,
            modelName: input.modelName,
            session,
            cfg,
            quotaWindows,
            now,
        });
        if (decision.action === 'allow') {
            if (decision.consumedAck) {
                session.ackedLastRequestAt = 0;
                session.coldWritePending = true;
                saveSessionState(session);
                appendLog(`cold resend allowed sid=${sid}`);
            }
            return {};
        }
        if (decision.action === 'warn') {
            session.coldWritePending = true;
            saveSessionState(session);
            appendLog(`cold send warned sid=${sid}: ${decision.message}`);
            return {
                injectSteps: [
                    {
                        systemMessage: {
                            systemMessage: decision.message,
                            metadata: { source: 'cache-tax', event: 'PreInvocation', action: 'warn' },
                        },
                    },
                ],
            };
        }
        // Refuse once
        if (decision.consumedTest) {
            session.testOnce = false;
        }
        else {
            session.ackedLastRequestAt = decision.ackTimestamp;
        }
        saveSessionState(session);
        appendLog(`cold send refused sid=${sid}: ${decision.message.replace(/\n/g, ' | ')}`);
        return {
            injectSteps: [{ errorMessage: { userMessage: decision.message } }],
            terminationBehavior: 'terminate',
        };
    }
    if (event === 'PostInvocation' || event === 'Stop') {
        const isPing = process.env.CACHE_TAX_PING === '1' || (input.lastUserInput ?? '').trim() === PING_PROMPT;
        const summary = scanTranscript(transcriptPath);
        if (!summary || !summary.lastUsage)
            return {};
        let dirty = false;
        // A normal user turn resets idle break spend & pingSkipped
        if (!isPing) {
            if (session.idleSpentUsd !== 0 || session.pingSkipped || session.ackedLastRequestAt !== 0) {
                session.idleSpentUsd = 0;
                session.pingSkipped = false;
                session.ackedLastRequestAt = 0;
                dirty = true;
            }
        }
        // Detect newly recorded cold writes since lastScoredStepIdx
        const newMisses = summary.coldWrites.filter((m) => m.stepIndex > session.lastScoredStepIdx);
        if (summary.lastUsage.stepIndex > session.lastScoredStepIdx) {
            session.lastScoredStepIdx = summary.lastUsage.stepIndex;
            dirty = true;
        }
        if (newMisses.length > 0) {
            session.coldWritePending = false;
            dirty = true;
            const latest = newMisses[newMisses.length - 1];
            appendLog(`cold write recorded sid=${sid} tokens=${latest.tokens} usd=${fmtUsd(latest.usd)}`);
            if (cfg.autoWarm && !isPing) {
                const targetMs = cfg.always ? Math.max(AUTO_WARM_MS, cfg.alwaysMs) : AUTO_WARM_MS;
                if (session.deadline < now + targetMs) {
                    armKeepwarmSession({ session, cfg, durationMs: targetMs, everyMs: cfg.defaultEveryMs, now });
                    dirty = false;
                }
            }
        }
        // Rolling always-keepwarm window after every completed user turn
        if (cfg.always && !isPing && sid && session.deadline < now + cfg.alwaysMs) {
            armKeepwarmSession({ session, cfg, durationMs: cfg.alwaysMs, everyMs: cfg.defaultEveryMs, now });
            dirty = false;
        }
        if (dirty && sid)
            saveSessionState(session);
        return {};
    }
    return {};
}
function main() {
    try {
        const raw = fs.readFileSync(0, 'utf8').trim();
        if (!raw) {
            process.stdout.write('{}\n');
            return;
        }
        const input = JSON.parse(raw);
        const out = handleHookEvent(input);
        process.stdout.write(JSON.stringify(out) + '\n');
    }
    catch (err) {
        appendLog(`hook error (fail-open): ${String(err)}`);
        process.stdout.write('{}\n');
    }
}
const isEntry = process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1]);
if (isEntry) {
    main();
}
