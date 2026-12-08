import fs from 'node:fs';
import { expandHome } from './paths.js';
import { loadPriceTable, resolvePrice } from './prices.js';
const TAIL_BYTES = 4 * 1024 * 1024;
const MAX_TAIL_BYTES = 32 * 1024 * 1024;
/** A warm turn/ping reads the prefix and writes only its delta; a rewrite >= 10% of read means the prefix broke. */
export const WARM_WRITE_SHARE = 0.1;
export const MIN_COLD_REWRITE_TOKENS = 20_000;
function toNum(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
}
/**
 * Parse a single JSONL row from AGY's transcript.jsonl (with fallback support for assistant usage rows).
 */
export function parseTranscriptRow(line) {
    if (!line || line.length < 20)
        return null;
    if (!line.includes('PLANNER_RESPONSE') && !line.includes('CHECKPOINT') && !line.includes('"assistant"')) {
        return null;
    }
    let obj;
    try {
        obj = JSON.parse(line);
    }
    catch {
        return null;
    }
    if (!obj || typeof obj !== 'object')
        return null;
    // AGY Compaction checkpoint row
    if (obj.type === 'CHECKPOINT' && obj.source === 'SYSTEM') {
        const ts = Date.parse(String(obj.created_at ?? obj.timestamp ?? ''));
        if (!Number.isFinite(ts))
            return null;
        const stepIndex = Number.isInteger(obj.step_index) ? Number(obj.step_index) : -1;
        return { kind: 'compaction', boundary: { ts, stepIndex } };
    }
    // AGY Model response row
    if (obj.type === 'PLANNER_RESPONSE') {
        const ts = Date.parse(String(obj.created_at ?? obj.timestamp ?? ''));
        if (!Number.isFinite(ts))
            return null;
        const input = toNum(obj.input_tokens);
        const cacheRead = toNum(obj.cache_read_tokens ?? obj.cache_read_input_tokens);
        const cacheWrite = toNum(obj.cache_write_tokens ?? obj.cache_creation_tokens ?? obj.cache_creation_input_tokens);
        const output = toNum(obj.output_tokens);
        const ctx = input + cacheRead + cacheWrite;
        if (ctx === 0)
            return null;
        const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : null;
        const stepIndex = Number.isInteger(obj.step_index) ? Number(obj.step_index) : -1;
        return {
            kind: 'usage',
            usage: { ts, stepIndex, model, input, cacheRead, cacheWrite, output, ctx },
        };
    }
    // Fallback: Anthropic/Claude JSONL schema
    if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
        const msg = obj.message;
        const u = msg.usage;
        if (!u || typeof u !== 'object')
            return null;
        const ts = Date.parse(String(obj.timestamp ?? ''));
        if (!Number.isFinite(ts))
            return null;
        const model = typeof msg.model === 'string' && !msg.model.startsWith('<') ? msg.model : null;
        if (!model && typeof msg.model === 'string' && msg.model.startsWith('<'))
            return null;
        const input = toNum(u.input_tokens);
        const cacheRead = toNum(u.cache_read_input_tokens);
        const cacheWrite = toNum(u.cache_creation_input_tokens);
        const output = toNum(u.output_tokens);
        const ctx = input + cacheRead + cacheWrite;
        if (ctx === 0)
            return null;
        return {
            kind: 'usage',
            usage: { ts, stepIndex: -1, model, input, cacheRead, cacheWrite, output, ctx },
        };
    }
    return null;
}
/**
 * Compute how many tokens of the previous context were rewritten on this request.
 * In AGY Gemini transcripts, a cold miss puts the entire rewritten prefix into `input_tokens`
 * with `cache_read_tokens: 0`; on Claude transcripts it may appear in `cacheWrite` or `input`.
 */
export function detectRewrittenTokens(previousCtx, u) {
    if (previousCtx < MIN_COLD_REWRITE_TOKENS)
        return 0;
    // Dramatic context drop without an explicit CHECKPOINT row is an implicit compaction/rewind, not a cold rewrite
    if (u.ctx < previousCtx * 0.5)
        return 0;
    const missingPrior = Math.max(0, previousCtx - u.cacheRead);
    const writeCarrier = u.cacheWrite + u.input;
    const rewritten = Math.min(writeCarrier, missingPrior);
    if (rewritten < MIN_COLD_REWRITE_TOKENS)
        return 0;
    if (u.cacheRead > 0 && rewritten < WARM_WRITE_SHARE * u.cacheRead)
        return 0;
    return rewritten;
}
function readExactSlice(fd, start, length) {
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
        const n = fs.readSync(fd, buf, offset, length - offset, start + offset);
        if (n <= 0)
            break;
        offset += n;
    }
    return offset === length ? buf : buf.subarray(0, offset);
}
/**
 * Fast tail read of the newest model response and any compaction boundary after it.
 */
export function readLastUsage(transcriptPath) {
    if (!transcriptPath) {
        return { lastUsage: null, compactedAfterLastTurn: false, lastCompaction: null };
    }
    const p = expandHome(transcriptPath);
    let fd;
    let size;
    try {
        size = fs.statSync(p).size;
        fd = fs.openSync(p, 'r');
    }
    catch {
        return { lastUsage: null, compactedAfterLastTurn: false, lastCompaction: null };
    }
    try {
        let windowBytes = TAIL_BYTES;
        while (true) {
            const start = Math.max(0, size - windowBytes);
            const buf = readExactSlice(fd, start, size - start);
            const lines = buf.toString('utf8').split('\n');
            const minIdx = start > 0 ? 1 : 0;
            let lastCompaction = null;
            for (let i = lines.length - 1; i >= minIdx; i--) {
                const row = parseTranscriptRow(lines[i] ?? '');
                if (!row)
                    continue;
                if (row.kind === 'compaction') {
                    if (!lastCompaction)
                        lastCompaction = row.boundary;
                    continue;
                }
                return {
                    lastUsage: row.usage,
                    compactedAfterLastTurn: lastCompaction !== null,
                    lastCompaction,
                };
            }
            if (start === 0 || windowBytes >= MAX_TAIL_BYTES) {
                return {
                    lastUsage: null,
                    compactedAfterLastTurn: lastCompaction !== null,
                    lastCompaction,
                };
            }
            windowBytes = Math.min(size, windowBytes * 2, MAX_TAIL_BYTES);
        }
    }
    finally {
        fs.closeSync(fd);
    }
}
/**
 * Full-transcript scan for `/cache-tax` card, session totals, and cold-write tally.
 */
export function scanTranscript(transcriptPath) {
    if (!transcriptPath)
        return null;
    const p = expandHome(transcriptPath);
    let text;
    try {
        text = fs.readFileSync(p, 'utf8');
    }
    catch {
        return null;
    }
    const priceTable = loadPriceTable();
    const summary = {
        requests: 0,
        totalInput: 0,
        totalRead: 0,
        totalWrite: 0,
        totalOutput: 0,
        readUsd: 0,
        writeUsd: 0,
        unpricedRequests: 0,
        coldWrites: [],
        lastUsage: null,
        compactedAfterLastTurn: false,
        lastCompaction: null,
    };
    let prevCtx = 0;
    let justCompacted = false;
    for (const line of text.split('\n')) {
        const row = parseTranscriptRow(line);
        if (!row)
            continue;
        if (row.kind === 'compaction') {
            justCompacted = true;
            prevCtx = 0;
            summary.lastCompaction = row.boundary;
            summary.compactedAfterLastTurn = true;
            continue;
        }
        const u = row.usage;
        summary.requests++;
        summary.totalInput += u.input;
        summary.totalRead += u.cacheRead;
        summary.totalWrite += u.cacheWrite;
        summary.totalOutput += u.output;
        summary.lastUsage = u;
        summary.compactedAfterLastTurn = false;
        const price = resolvePrice(u.model, u.ctx, priceTable);
        if (!price) {
            summary.unpricedRequests++;
            if (u.cacheRead > 0)
                summary.readUsd = null;
            if (u.cacheWrite > 0 || u.input > 0)
                summary.writeUsd = null;
        }
        else {
            if (u.cacheRead > 0 && summary.readUsd !== null) {
                summary.readUsd += (u.cacheRead * price.read) / 1e6;
            }
            if ((u.cacheWrite > 0 || u.input > 0) && summary.writeUsd !== null) {
                summary.writeUsd += (u.cacheWrite * price.write + u.input * price.input) / 1e6;
            }
        }
        if (!justCompacted && prevCtx > 0) {
            const rewritten = detectRewrittenTokens(prevCtx, u);
            if (rewritten > 0) {
                const writePortion = Math.min(rewritten, u.cacheWrite);
                const inputPortion = Math.max(0, rewritten - u.cacheWrite);
                const missUsd = price ? (writePortion * price.write + inputPortion * price.input) / 1e6 : null;
                summary.coldWrites.push({
                    at: u.ts,
                    stepIndex: u.stepIndex,
                    tokens: rewritten,
                    usd: missUsd,
                    model: u.model,
                });
            }
        }
        justCompacted = false;
        prevCtx = u.ctx;
    }
    return summary;
}
