#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderKeepwarmStatus, renderStatusCard } from './card.js';
import { fmtDuration } from './duration.js';
import { parseGuardCommand } from './guard.js';
import { handleHookEvent } from './hook.js';
import { armKeepwarmSession, disarmKeepwarmSession, parseKeepwarmCommand } from './keepwarm.js';
import { findLatestTranscript, findTranscriptByConversationId, } from './paths.js';
import { getQuotaWindows } from './quota.js';
import { renderStatusLine } from './statusline.js';
import { installStatusLineExplicit } from './statusline-setup.js';
import { loadGlobalConfig, loadSessionState, runConfigSubcommand, saveGlobalConfig, saveSessionState, } from './store.js';
import { scanTranscript } from './transcript.js';
export function resolveSessionContext(flags) {
    let sid = flags.sid || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
    let transcriptPath = flags.transcript || '';
    if (sid && !transcriptPath) {
        transcriptPath = findTranscriptByConversationId(sid) ?? '';
    }
    if (!sid && !transcriptPath) {
        const latest = findLatestTranscript();
        if (latest) {
            sid = latest.sid;
            transcriptPath = latest.transcriptPath;
        }
    }
    return { sid, transcriptPath };
}
function parseFlags(argv) {
    const positional = [];
    let sid;
    let transcript;
    let uninstall = false;
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--sid' || a === '--conversation') {
            sid = argv[++i];
        }
        else if (a === '--transcript') {
            transcript = argv[++i];
        }
        else if (a === '--uninstall' || a === '--remove') {
            uninstall = true;
        }
        else {
            positional.push(a);
        }
    }
    return { positional, sid, transcript, uninstall };
}
function installStatusLine(uninstall) {
    return installStatusLineExplicit(uninstall);
}
function helpText() {
    return [
        'Cache Tax for Antigravity (AGY)',
        '',
        'Commands:',
        '  cache-tax [status]                       Show cache status card, quota, guard, and cold-write tally',
        '  cache-tax guard warn                     Warn on cold sends without blocking',
        '  cache-tax guard refuse [usd]             Refuse once on cold sends (optional dollar floor)',
        '  cache-tax guard limits [pct%] [$usd]     Block only when AGY quota <= pct% or rewrite >= $usd',
        '  cache-tax guard default                  Restore default refuse-once guard',
        '  cache-tax guard test                     Simulate a cold-send refusal on the next prompt',
        '  cache-tax keepwarm [dur] [every <dur>]   Arm keepwarm window (default 6h every 50m)',
        '  cache-tax keepwarm always [1h..168h]     Auto-renew keepwarm across sessions',
        '  cache-tax keepwarm status                Show keepwarm window, daemon PID, and last ping',
        '  cache-tax keepwarm off                   Stop keepwarm daemon and disable always mode',
        '  cache-tax config show                    Show current global settings',
        '  cache-tax config auto-warm <on|off>      Toggle 3h auto-warm after a cold write',
        '  cache-tax config auto-statusline <on|off> Toggle automatic AGY CLI statusLine setup on launch',
        '  cache-tax config ping-floor <n>          Set idle ping budget divisor (0 disables)',
        '  cache-tax config big-tokens <n>          Minimum context tokens before guard triggers',
        '  cache-tax config ttl <duration>          Default prompt cache TTL (e.g. 60m)',
        '  cache-tax install-statusline [--uninstall]  Configure AGY CLI statusLine (stack_with_default)',
        '',
        'Options:',
        '  --sid <conversation-id>                  Target a specific AGY conversation ID',
        '  --transcript <path>                      Target a specific transcript.jsonl file',
    ].join('\n');
}
export function runCli(argv, now = Date.now()) {
    const { positional, sid: flagSid, transcript: flagTranscript, uninstall } = parseFlags(argv);
    const sub = (positional[0] ?? 'status').toLowerCase();
    const rest = positional.slice(1);
    if (sub === 'help' || sub === '-h' || sub === '--help') {
        return { exitCode: 0, output: helpText() };
    }
    if (sub === 'install-statusline') {
        return { exitCode: 0, output: installStatusLine(Boolean(uninstall)) };
    }
    if (sub === 'statusline') {
        try {
            const raw = fs.readFileSync(0, 'utf8').trim();
            const payload = raw ? JSON.parse(raw) : {};
            return { exitCode: 0, output: renderStatusLine(payload, now) };
        }
        catch {
            return { exitCode: 0, output: renderStatusLine({}, now) };
        }
    }
    if (sub === 'hook') {
        try {
            const raw = fs.readFileSync(0, 'utf8').trim();
            if (!raw)
                return { exitCode: 0, output: '{}' };
            const input = JSON.parse(raw);
            return { exitCode: 0, output: JSON.stringify(handleHookEvent(input, now)) };
        }
        catch {
            return { exitCode: 0, output: '{}' };
        }
    }
    const { sid, transcriptPath } = resolveSessionContext({ sid: flagSid, transcript: flagTranscript });
    const cfg = loadGlobalConfig();
    const session = loadSessionState(sid, transcriptPath, '');
    if (!session.cwd)
        session.cwd = process.cwd();
    if (sub === 'status') {
        const summary = scanTranscript(transcriptPath);
        const quota = getQuotaWindows({ allowCliFetch: true, now, timeoutMs: 8000 });
        return {
            exitCode: 0,
            output: renderStatusCard({ sid, session, cfg, summary, quotaWindows: quota, now }),
        };
    }
    if (sub === 'guard') {
        const res = parseGuardCommand(rest, cfg.guard);
        if (!res.ok)
            return { exitCode: 1, output: res.message };
        if (res.nextGuard) {
            cfg.guard = res.nextGuard;
            saveGlobalConfig(cfg);
        }
        if (res.setTestOnce) {
            if (!sid) {
                return { exitCode: 1, output: 'cache-tax: no active conversation found to arm guard test (pass --sid).' };
            }
            session.testOnce = true;
            saveSessionState(session);
        }
        return { exitCode: 0, output: res.message };
    }
    if (sub === 'keepwarm') {
        const action = parseKeepwarmCommand(rest, cfg.defaultEveryMs);
        if (action.kind === 'error')
            return { exitCode: 1, output: action.message };
        if (action.kind === 'status') {
            const summary = scanTranscript(transcriptPath);
            return { exitCode: 0, output: renderKeepwarmStatus({ session, cfg, summary, now }) };
        }
        if (action.kind === 'off') {
            return { exitCode: 0, output: disarmKeepwarmSession({ session, cfg, forgetAlways: true }) };
        }
        if (!sid) {
            return { exitCode: 1, output: 'cache-tax: no active conversation found (pass --sid <conversationId>).' };
        }
        if (action.kind === 'always') {
            cfg.always = true;
            cfg.alwaysMs = action.alwaysMs;
            saveGlobalConfig(cfg);
            const msg = armKeepwarmSession({
                session,
                cfg,
                durationMs: action.alwaysMs,
                everyMs: cfg.defaultEveryMs,
                now,
            });
            return {
                exitCode: 0,
                output: `cache-tax: keepwarm always ON (${fmtDuration(action.alwaysMs)} rolling window).\n${msg}`,
            };
        }
        const msg = armKeepwarmSession({
            session,
            cfg,
            durationMs: action.durationMs,
            everyMs: action.everyMs,
            now,
        });
        return { exitCode: 0, output: msg };
    }
    if (sub === 'config') {
        return runConfigSubcommand(rest, cfg);
    }
    return { exitCode: 1, output: `Unknown command "${sub}". Run "cache-tax help" for usage.` };
}
function main() {
    const { exitCode, output } = runCli(process.argv.slice(2));
    if (output)
        process.stdout.write(output + '\n');
    process.exitCode = exitCode;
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
