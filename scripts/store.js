import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PING_EVERY_MS, DEFAULT_TTL_MS, DEFAULT_WINDOW_MS } from './duration.js';
import { getConfigPath, getQuotaCachePath, getSessionPath, getSessionsDir, getStateDir } from './paths.js';
export const DEFAULT_BIG_TOKENS = 50_000;
export const DEFAULT_PING_FLOOR = 2;
export const DEFAULT_RESERVE_PCT = 15;
export const DEFAULT_CEILING_USD = 20;
export function defaultGlobalConfig() {
    return {
        guard: {
            mode: 'refuse',
            floorUsd: 0,
            limits: {
                reservePercent: DEFAULT_RESERVE_PCT,
                ceilingUsd: DEFAULT_CEILING_USD,
            },
        },
        autoWarm: false,
        autoStatusLine: true,
        always: false,
        alwaysMs: DEFAULT_WINDOW_MS,
        pingFloor: DEFAULT_PING_FLOOR,
        bigTokens: Number(process.env.CACHE_TAX_BIG) || DEFAULT_BIG_TOKENS,
        ttlMs: DEFAULT_TTL_MS,
        defaultEveryMs: DEFAULT_PING_EVERY_MS,
    };
}
export function defaultSessionState(sid, transcriptPath = '', cwd = '') {
    return {
        sid,
        transcriptPath,
        cwd,
        deadline: 0,
        everyMs: DEFAULT_PING_EVERY_MS,
        daemonPid: null,
        stopped: null,
        ackedLastRequestAt: 0,
        testOnce: false,
        coldWritePending: false,
        lastScoredStepIdx: -1,
        lastPing: null,
        warmReceipts: [],
        idleSpentUsd: 0,
        pingSkipped: false,
        pingsCount: 0,
        pingsUsd: 0,
        pingsUnpriced: 0,
        updatedAt: Date.now(),
    };
}
function ensureDir(dirPath) {
    fs.mkdirSync(dirPath, { recursive: true });
}
/** Atomic write via temp file + rename so concurrent hooks/statusline never read half-written JSON. */
export function writeJsonAtomic(filePath, data) {
    ensureDir(path.dirname(filePath));
    const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
}
export function readJsonSafe(filePath) {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
    catch {
        return null;
    }
}
export function loadGlobalConfig() {
    const def = defaultGlobalConfig();
    const stored = readJsonSafe(getConfigPath());
    if (!stored || typeof stored !== 'object')
        return def;
    const mode = stored.guard?.mode === 'warn' || stored.guard?.mode === 'limits' || stored.guard?.mode === 'refuse'
        ? stored.guard.mode
        : def.guard.mode;
    const floorUsd = typeof stored.guard?.floorUsd === 'number' && Number.isFinite(stored.guard.floorUsd) && stored.guard.floorUsd >= 0
        ? stored.guard.floorUsd
        : def.guard.floorUsd;
    const reservePercent = typeof stored.guard?.limits?.reservePercent === 'number' &&
        Number.isInteger(stored.guard.limits.reservePercent) &&
        stored.guard.limits.reservePercent >= 0 &&
        stored.guard.limits.reservePercent <= 100
        ? stored.guard.limits.reservePercent
        : def.guard.limits.reservePercent;
    const ceilingUsd = typeof stored.guard?.limits?.ceilingUsd === 'number' &&
        Number.isFinite(stored.guard.limits.ceilingUsd) &&
        stored.guard.limits.ceilingUsd > 0
        ? stored.guard.limits.ceilingUsd
        : def.guard.limits.ceilingUsd;
    return {
        guard: {
            mode,
            floorUsd,
            limits: { reservePercent, ceilingUsd },
        },
        autoWarm: typeof stored.autoWarm === 'boolean' ? stored.autoWarm : def.autoWarm,
        autoStatusLine: typeof stored.autoStatusLine === 'boolean' ? stored.autoStatusLine : def.autoStatusLine,
        always: typeof stored.always === 'boolean' ? stored.always : def.always,
        alwaysMs: typeof stored.alwaysMs === 'number' && Number.isFinite(stored.alwaysMs) && stored.alwaysMs >= DEFAULT_TTL_MS
            ? stored.alwaysMs
            : def.alwaysMs,
        pingFloor: typeof stored.pingFloor === 'number' && Number.isFinite(stored.pingFloor) && stored.pingFloor >= 0
            ? stored.pingFloor
            : def.pingFloor,
        bigTokens: typeof stored.bigTokens === 'number' && Number.isFinite(stored.bigTokens) && stored.bigTokens > 0
            ? stored.bigTokens
            : def.bigTokens,
        ttlMs: typeof stored.ttlMs === 'number' && Number.isFinite(stored.ttlMs) && stored.ttlMs >= 60_000
            ? stored.ttlMs
            : def.ttlMs,
        defaultEveryMs: typeof stored.defaultEveryMs === 'number' && Number.isFinite(stored.defaultEveryMs) && stored.defaultEveryMs >= 60_000
            ? stored.defaultEveryMs
            : def.defaultEveryMs,
    };
}
export function saveGlobalConfig(cfg) {
    writeJsonAtomic(getConfigPath(), cfg);
}
export function loadSessionState(sid, transcriptPath = '', cwd = '') {
    const def = defaultSessionState(sid, transcriptPath, cwd);
    if (!sid)
        return def;
    const stored = readJsonSafe(getSessionPath(sid));
    if (!stored || typeof stored !== 'object')
        return def;
    return {
        ...def,
        ...stored,
        sid,
        transcriptPath: transcriptPath || stored.transcriptPath || '',
        cwd: cwd || stored.cwd || '',
        warmReceipts: Array.isArray(stored.warmReceipts) ? stored.warmReceipts.slice(-5) : [],
    };
}
export function saveSessionState(state) {
    if (!state.sid)
        return;
    state.updatedAt = Date.now();
    writeJsonAtomic(getSessionPath(state.sid), state);
}
export function listSessionStates() {
    const dir = getSessionsDir();
    try {
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
        const out = [];
        for (const f of files) {
            const s = readJsonSafe(path.join(dir, f));
            if (s && s.sid)
                out.push(s);
        }
        return out;
    }
    catch {
        return [];
    }
}
export function loadQuotaSnapshot() {
    const snap = readJsonSafe(getQuotaCachePath());
    if (!snap || !Array.isArray(snap.windows))
        return null;
    return snap;
}
export function saveQuotaSnapshot(snap) {
    writeJsonAtomic(getQuotaCachePath(), snap);
}
export function appendLog(line) {
    try {
        const logDir = path.join(getStateDir(), 'logs');
        ensureDir(logDir);
        const stamp = new Date().toISOString();
        fs.appendFileSync(path.join(logDir, 'cache-tax.log'), `[${stamp}] ${line}\n`, 'utf8');
    }
    catch {
        // Logging must never break hooks
    }
}
