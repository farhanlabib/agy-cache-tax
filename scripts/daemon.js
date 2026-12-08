#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fmtDuration, fmtTok, fmtUsd, MIN_PING_MS } from './duration.js';
import { effectiveTtlMs } from './guard.js';
import { executeWarmPing, isOverPingFloorBudget, MAX_PING_RETRIES } from './keepwarm.js';
import { findTranscriptByConversationId } from './paths.js';
import { appendLog, loadGlobalConfig, loadSessionState, saveSessionState } from './store.js';
import { readLastUsage } from './transcript.js';
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(1000, ms)));
}
function parseSidArg(argv) {
    const idx = argv.indexOf('--sid');
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : '';
}
async function runDaemon(sid) {
    if (!sid)
        return;
    let retries = 0;
    let retryReason = '';
    let activeChild = null;
    let shuttingDown = false;
    const onSignal = () => {
        shuttingDown = true;
        if (activeChild) {
            try {
                activeChild.kill('SIGTERM');
            }
            catch {
                // ignore
            }
            activeChild = null;
        }
        try {
            const s = loadSessionState(sid);
            if (s.daemonPid === process.pid) {
                s.daemonPid = null;
                saveSessionState(s);
            }
        }
        catch {
            // ignore
        }
        process.exit(0);
    };
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
    appendLog(`daemon started pid=${process.pid} sid=${sid}`);
    while (!shuttingDown) {
        const now = Date.now();
        const cfg = loadGlobalConfig();
        let session = loadSessionState(sid);
        // Handle parent-spawn race where parent hasn't persisted daemonPid yet
        if (session.daemonPid === null && session.deadline > now && !session.stopped) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            session = loadSessionState(sid);
            if (session.daemonPid === null && session.deadline > Date.now() && !session.stopped) {
                session.daemonPid = process.pid;
                saveSessionState(session);
            }
        }
        // Exit if disarmed, stopped, expired, or superseded by a newer daemon
        if (!session.deadline || session.stopped || now >= session.deadline) {
            if (session.daemonPid === process.pid) {
                session.daemonPid = null;
                if (now >= session.deadline && !session.stopped) {
                    session.deadline = 0;
                }
                saveSessionState(session);
            }
            appendLog(`daemon exiting (window ended/stopped) pid=${process.pid} sid=${sid}`);
            return;
        }
        if (session.daemonPid && session.daemonPid !== process.pid) {
            appendLog(`daemon superseded by pid=${session.daemonPid} sid=${sid}`);
            return;
        }
        if (!session.transcriptPath) {
            session.transcriptPath = findTranscriptByConversationId(sid) ?? '';
            if (session.transcriptPath)
                saveSessionState(session);
        }
        const { lastUsage, compactedAfterLastTurn } = readLastUsage(session.transcriptPath);
        // Wait if no turns yet or compacted awaiting new prefix
        if (!lastUsage || compactedAfterLastTurn) {
            const waitMs = Math.min(session.deadline - now, 60_000);
            await sleep(waitMs);
            continue;
        }
        const ttl = effectiveTtlMs(lastUsage.model, cfg);
        const effectiveLastTs = Math.max(lastUsage.ts, session.lastPing?.warm ? session.lastPing.at : 0);
        // If cache is already cold, do NOT send a ping (would trigger an expensive cold rewrite!).
        // Sleep and re-check periodically in case a user turn warms it again before deadline.
        if (now - effectiveLastTs >= ttl) {
            retries = 0;
            const waitMs = Math.min(session.deadline - now, 60_000);
            await sleep(waitMs);
            continue;
        }
        // Check if idle spending floor has been reached
        if (isOverPingFloorBudget(session, cfg, lastUsage.model, lastUsage.ctx)) {
            if (!session.pingSkipped) {
                session.pingSkipped = true;
                saveSessionState(session);
                appendLog(`daemon skipping ping sid=${sid}: idle spend ${fmtUsd(session.idleSpentUsd)} reached pingFloor=${cfg.pingFloor}`);
            }
            const untilCold = Math.max(5000, effectiveLastTs + ttl - now);
            await sleep(Math.min(session.deadline - now, untilCold, 60_000));
            continue;
        }
        const effectiveEveryMs = ttl > 2 * MIN_PING_MS ? Math.min(session.everyMs, ttl - 2 * MIN_PING_MS) : Math.max(MIN_PING_MS, Math.floor(ttl * 0.8));
        const lastActivityAt = Math.max(lastUsage.ts, session.lastPing?.at ?? 0);
        const dueAt = lastActivityAt + effectiveEveryMs;
        const coldAt = effectiveLastTs + ttl;
        if (now < dueAt - 1000) {
            const sleepMs = Math.min(dueAt - now, session.deadline - now, 60_000);
            await sleep(sleepMs);
            continue;
        }
        // Don't retry inside the last minute before going cold
        if (retries > 0 && now >= coldAt - MIN_PING_MS) {
            session.stopped = `${retryReason} (after ${retries} retries)`;
            session.deadline = 0;
            session.daemonPid = null;
            saveSessionState(session);
            appendLog(`daemon stopped sid=${sid}: ${session.stopped}`);
            return;
        }
        // Execute the warming ping
        const outcome = await executeWarmPing(session, {
            onChild: (child) => {
                activeChild = child;
            },
        });
        activeChild = null;
        if (shuttingDown)
            return;
        const freshSession = loadSessionState(sid, session.transcriptPath, session.cwd);
        // Abort update if user turned off keepwarm while ping was in flight
        if (!freshSession.deadline || freshSession.stopped || freshSession.daemonPid !== process.pid) {
            return;
        }
        if (!outcome.ok) {
            if (outcome.retryable && retries < MAX_PING_RETRIES) {
                const backoff = MIN_PING_MS * 2 ** retries;
                retries++;
                retryReason = outcome.reason;
                const afterNow = Date.now();
                if (afterNow + backoff < Math.min(freshSession.deadline, coldAt - MIN_PING_MS)) {
                    appendLog(`daemon retrying ping (${retries}/${MAX_PING_RETRIES}) in ${fmtDuration(backoff)}: ${outcome.reason}`);
                    await sleep(backoff);
                    continue;
                }
            }
            freshSession.stopped = retries > 0 ? `${outcome.reason} (after ${retries} retries)` : outcome.reason;
            freshSession.deadline = 0;
            freshSession.daemonPid = null;
            saveSessionState(freshSession);
            appendLog(`daemon stopped on failure sid=${sid}: ${freshSession.stopped}`);
            return;
        }
        retries = 0;
        retryReason = '';
        const r = outcome.receipt;
        freshSession.lastPing = r;
        freshSession.pingsCount++;
        freshSession.idlePingsCount = (freshSession.idlePingsCount ?? 0) + 1;
        if (r.usd == null) {
            freshSession.pingsUnpriced++;
            freshSession.idleSpentUsd = null;
        }
        else {
            freshSession.pingsUsd += r.usd;
            freshSession.idleSpentUsd = freshSession.idleSpentUsd == null ? null : freshSession.idleSpentUsd + r.usd;
        }
        if (!r.warm) {
            freshSession.stopped = `ping read ${fmtTok(r.read)} and wrote ${fmtTok(r.write > 0 ? r.write : r.input)} (${fmtUsd(r.usd)}), cache was already cold`;
            freshSession.deadline = 0;
            freshSession.daemonPid = null;
            saveSessionState(freshSession);
            appendLog(`daemon stopped (cold ping) sid=${sid}: ${freshSession.stopped}`);
            return;
        }
        freshSession.warmReceipts = [...freshSession.warmReceipts, r].slice(-5);
        freshSession.pingSkipped = false;
        saveSessionState(freshSession);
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
    const sid = parseSidArg(process.argv.slice(2));
    runDaemon(sid).catch((err) => {
        appendLog(`daemon fatal error sid=${sid}: ${String(err)}`);
    });
}
