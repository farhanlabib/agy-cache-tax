import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
/** Plugin root directory (parent of scripts/ or src/). */
export function getPluginRoot() {
    const parent = path.resolve(__dirname, '..');
    if (fs.existsSync(path.join(parent, 'plugin.json')) || fs.existsSync(path.join(parent, 'prices.json'))) {
        return parent;
    }
    const grandParent = path.resolve(parent, '..');
    if (fs.existsSync(path.join(grandParent, 'plugin.json')) || fs.existsSync(path.join(grandParent, 'prices.json'))) {
        return grandParent;
    }
    return parent;
}
export function getHomeDir() {
    return process.env.HOME || process.env.USERPROFILE || os.homedir();
}
export function expandHome(p) {
    if (!p)
        return p;
    return p.replace(/^~(?=$|\/|\\)/, getHomeDir());
}
/** Shared persistent state dir used across hooks, statusline, skills, CLI, and daemon. */
export function getStateDir() {
    if (process.env.CACHE_TAX_STATE_DIR) {
        return expandHome(process.env.CACHE_TAX_STATE_DIR);
    }
    return path.join(getHomeDir(), '.gemini', 'cache-tax');
}
export function getConfigPath() {
    return path.join(getStateDir(), 'config.json');
}
export function getQuotaCachePath() {
    return path.join(getStateDir(), 'quota.json');
}
export function getSessionsDir() {
    return path.join(getStateDir(), 'sessions');
}
export function getSessionPath(sid) {
    const safe = sid.replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(getSessionsDir(), `${safe}.json`);
}
export function getLogsDir() {
    return path.join(getStateDir(), 'logs');
}
export function getPricesPath() {
    if (process.env.CACHE_TAX_PRICES_FILE) {
        return expandHome(process.env.CACHE_TAX_PRICES_FILE);
    }
    return path.join(getPluginRoot(), 'prices.json');
}
export function getCliSettingsPath() {
    if (process.env.CACHE_TAX_AGY_SETTINGS) {
        return expandHome(process.env.CACHE_TAX_AGY_SETTINGS);
    }
    const home = getHomeDir();
    const candidates = [
        path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
    ];
    for (const c of candidates) {
        if (fs.existsSync(c))
            return c;
    }
    return candidates[0];
}
/**
 * Candidate AGY brain directories where conversation transcripts live.
 * Supports CLI, App, and IDE surfaces.
 */
export function getBrainDirs() {
    const home = getHomeDir();
    const dirs = [];
    if (process.env.CACHE_TAX_BRAIN_DIR) {
        dirs.push(expandHome(process.env.CACHE_TAX_BRAIN_DIR));
    }
    dirs.push(path.join(home, '.gemini', 'antigravity-cli', 'brain'), path.join(home, '.gemini', 'antigravity', 'brain'), path.join(home, '.gemini', 'antigravity-ide', 'brain'));
    return [...new Set(dirs)].filter((d) => {
        try {
            return fs.statSync(d).isDirectory();
        }
        catch {
            return false;
        }
    });
}
/** Locate transcript.jsonl by conversation ID across known AGY surfaces. */
export function findTranscriptByConversationId(conversationId) {
    if (!conversationId)
        return null;
    for (const brainDir of getBrainDirs()) {
        const candidate = path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
        if (fs.existsSync(candidate))
            return candidate;
    }
    return null;
}
/**
 * Prefer the provided transcriptPath ONLY if it actually exists on disk;
 * otherwise fall back to looking up the conversation ID across AGY brain dirs.
 */
export function resolveExistingTranscript(providedPath, sid) {
    if (providedPath) {
        const expanded = expandHome(providedPath);
        if (fs.existsSync(expanded))
            return expanded;
    }
    if (sid) {
        const found = findTranscriptByConversationId(sid);
        if (found)
            return found;
    }
    return providedPath ? expandHome(providedPath) : '';
}
/** Find the most recently modified transcript.jsonl across AGY surfaces. */
export function findLatestTranscript() {
    let best = null;
    for (const brainDir of getBrainDirs()) {
        let entries;
        try {
            entries = fs.readdirSync(brainDir, { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const ent of entries) {
            if (!ent.isDirectory())
                continue;
            const tp = path.join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
            try {
                const st = fs.statSync(tp);
                if (!best || st.mtimeMs > best.mtimeMs) {
                    best = { sid: ent.name, transcriptPath: tp, mtimeMs: st.mtimeMs };
                }
            }
            catch {
                // ignore missing transcript
            }
        }
    }
    return best ? { sid: best.sid, transcriptPath: best.transcriptPath } : null;
}
