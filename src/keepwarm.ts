import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import {
  DEFAULT_PING_EVERY_MS,
  DEFAULT_WINDOW_MS,
  fmtDuration,
  fmtTok,
  fmtUsd,
  HOUR_MS,
  MAX_PING_MS,
  MAX_WINDOW_MS,
  MIN_PING_MS,
  parseDuration,
} from './duration.js';
import { getPluginRoot } from './paths.js';
import { coldRewriteUsd, requestCostUsd, resolvePrice } from './prices.js';
import { appendLog, saveGlobalConfig, saveSessionState } from './store.js';
import { readLastUsage, WARM_WRITE_SHARE } from './transcript.js';
import type { GlobalConfig, PingReceipt, SessionState } from './types.js';

export const PING_PROMPT = 'Reply with the single word: warm';
export const MAX_PING_RETRIES = 3;

export type KeepwarmAction =
  | { kind: 'arm'; durationMs: number; everyMs: number }
  | { kind: 'always'; alwaysMs: number }
  | { kind: 'off' }
  | { kind: 'status' }
  | { kind: 'error'; message: string };

/**
 * Parse `/keepwarm` arguments:
 * - `` -> arm 6h every 50m
 * - `90m` / `2h30m` -> arm <window> every 50m
 * - `6h every 2m` -> arm 6h every 2m (testing knob, 1m..59m)
 * - `always` / `always 24h` -> enable always mode (1h..168h)
 * - `status` -> show window & daemon status
 * - `off` -> disarm window and disable always mode
 */
export function parseKeepwarmCommand(args: string[], defaultEveryMs = DEFAULT_PING_EVERY_MS): KeepwarmAction {
  const words = args.map((w) => w.trim().toLowerCase()).filter(Boolean);

  if (words.length === 0) {
    return { kind: 'arm', durationMs: DEFAULT_WINDOW_MS, everyMs: defaultEveryMs };
  }

  if (words[0] === 'status' && words.length === 1) {
    return { kind: 'status' };
  }

  if (words[0] === 'off' && words.length === 1) {
    return { kind: 'off' };
  }

  if (words[0] === 'always') {
    if (words.length === 1) {
      return { kind: 'always', alwaysMs: DEFAULT_WINDOW_MS };
    }
    if (words.length === 2) {
      const ms = parseDuration(words[1]!);
      if (ms != null && ms >= HOUR_MS && ms <= MAX_WINDOW_MS) {
        return { kind: 'always', alwaysMs: ms };
      }
      return {
        kind: 'error',
        message: 'Invalid always window. Use a duration between 1h and 168h (e.g. /keepwarm always 24h).',
      };
    }
    return { kind: 'error', message: 'Usage: /keepwarm always [1h..168h]' };
  }

  const dur = parseDuration(words[0]!);
  if (dur == null || dur < MIN_PING_MS || dur > MAX_WINDOW_MS) {
    return {
      kind: 'error',
      message: 'Usage: /keepwarm [duration] [every <1m..59m>] | always [1h..168h] | status | off',
    };
  }

  if (words.length === 1) {
    return { kind: 'arm', durationMs: dur, everyMs: defaultEveryMs };
  }

  if (words.length === 3 && words[1] === 'every') {
    const every = parseDuration(words[2]!);
    if (every == null || every < MIN_PING_MS || every > MAX_PING_MS) {
      return {
        kind: 'error',
        message: 'Ping period must be between 1m and 59m (e.g. /keepwarm 2h every 10m).',
      };
    }
    return { kind: 'arm', durationMs: dur, everyMs: every };
  }

  return {
    kind: 'error',
    message: 'Usage: /keepwarm [duration] [every <1m..59m>] | always [1h..168h] | status | off',
  };
}

/** Estimate the next ping cost using the cheapest of the 5 most recent warm receipts, repriced for current context. */
export function estimateNextPingUsd(session: SessionState, model: string | null, ctx: number): number | null {
  if (!session.warmReceipts.length || ctx <= 0) return null;
  const estimates: number[] = [];
  for (const r of session.warmReceipts) {
    const write = Math.min(r.write, WARM_WRITE_SHARE * ctx);
    const input = Math.min(r.input, WARM_WRITE_SHARE * ctx);
    const price = resolvePrice(model, ctx + write + input);
    if (!price) continue;
    estimates.push(
      requestCostUsd({ cacheRead: ctx, cacheWrite: write, input, output: r.output }, price),
    );
  }
  return estimates.length ? Math.min(...estimates) : null;
}

/** True when observed idle spend + next estimated ping reaches coldRewriteUsd / pingFloor. */
export function isOverPingFloorBudget(
  session: SessionState,
  cfg: GlobalConfig,
  model: string | null,
  ctx: number,
): boolean {
  if (cfg.pingFloor <= 0 || ctx <= 0) return false;
  if (session.idleSpentUsd == null) {
    return (session.idlePingsCount ?? 0) >= Math.max(1, Math.floor(10 / cfg.pingFloor));
  }
  const rewrite = coldRewriteUsd(model, ctx);
  const nextPing = estimateNextPingUsd(session, model, ctx);
  if (rewrite == null || nextPing == null) return false;
  return session.idleSpentUsd + nextPing >= rewrite / cfg.pingFloor;
}

export function isProcessAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function isDaemonProcessAlive(pid: number | null | undefined, sid?: string): boolean {
  if (!isProcessAlive(pid) || !pid) return false;
  if (process.platform === 'win32') return true;
  try {
    const cmd = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!cmd) return false;
    if (!cmd.includes('daemon.js')) return false;
    if (sid && !cmd.includes(sid)) return false;
    return true;
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
    if (code === 'ENOENT') return true;
    return false;
  }
}

export function stopDaemonProcess(session: SessionState): boolean {
  if (!session.daemonPid) return false;
  const pid = session.daemonPid;
  session.daemonPid = null;
  if (!isDaemonProcessAlive(pid, session.sid)) return false;
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

/** Spawn the detached background keepwarm worker for this session if not already running. */
export function ensureDaemonRunning(session: SessionState): number | null {
  if (process.env.CACHE_TAX_NO_DAEMON === '1') return null;
  if (isDaemonProcessAlive(session.daemonPid, session.sid)) return session.daemonPid;

  const daemonScript = path.join(getPluginRoot(), 'scripts', 'daemon.js');
  try {
    const child = spawn(process.execPath, [daemonScript, '--sid', session.sid], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env },
    });
    child.unref();
    session.daemonPid = child.pid ?? null;
    appendLog(`daemon spawned pid=${session.daemonPid} sid=${session.sid}`);
    return session.daemonPid;
  } catch (err) {
    appendLog(`daemon spawn failed sid=${session.sid}: ${String(err)}`);
    return null;
  }
}

export function armKeepwarmSession(params: {
  session: SessionState;
  cfg: GlobalConfig;
  durationMs: number;
  everyMs: number;
  now?: number;
  spawnDaemon?: boolean;
}): string {
  const now = params.now ?? Date.now();
  const { session, cfg, durationMs, everyMs } = params;
  session.deadline = now + durationMs;
  session.everyMs = everyMs;
  session.stopped = null;
  session.pingSkipped = false;

  if (!isDaemonProcessAlive(session.daemonPid, session.sid)) {
    session.daemonPid = null;
  }
  saveSessionState(session);

  if (params.spawnDaemon !== false) {
    ensureDaemonRunning(session);
    saveSessionState(session);
  }

  const shortWindowNote =
    durationMs < everyMs
      ? ` Note: window (${fmtDuration(durationMs)}) ends before the first ping (${fmtDuration(everyMs)}) is due.`
      : '';
  const floorNote =
    cfg.pingFloor > 0
      ? ` Idle cap: stops before cumulative pings reach 1/${cfg.pingFloor} of a cold rewrite.`
      : '';
  return (
    `cache-tax: keepwarm armed for ${fmtDuration(durationMs)} (ping every ${fmtDuration(everyMs)} while idle).` +
    `${shortWindowNote}${floorNote} Note: AGY pings append a tiny "warm" turn to keep the cache hot.`
  );
}

export function disarmKeepwarmSession(params: {
  session: SessionState;
  cfg: GlobalConfig;
  forgetAlways?: boolean;
  reason?: string | null;
}): string {
  const { session, cfg, forgetAlways = false, reason = null } = params;
  stopDaemonProcess(session);
  session.deadline = 0;
  session.everyMs = cfg.defaultEveryMs;
  session.stopped = reason;
  session.pingSkipped = false;
  saveSessionState(session);

  if (forgetAlways && cfg.always) {
    cfg.always = false;
    saveGlobalConfig(cfg);
  }
  return reason
    ? `cache-tax: keepwarm stopped (${reason}).`
    : 'cache-tax: keepwarm turned off' + (forgetAlways ? ' (always mode disabled).' : '.');
}

export type PingOutcome =
  | { ok: true; receipt: PingReceipt }
  | { ok: false; retryable: boolean; reason: string };

type AgyPrintJson = {
  status?: string;
  error?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
    cache_creation_input_tokens?: number;
  };
};

/**
 * Send one lightweight keepwarm ping to an existing AGY conversation via headless `agy -r <sid> -p`.
 * Verifies real token usage and whether the ping hit the warm prefix.
 */
export async function executeWarmPing(
  session: SessionState,
  options?: { onChild?: (child: ChildProcess) => void },
): Promise<PingOutcome> {
  const agyBin = process.env.CACHE_TAX_AGY_BIN || 'agy';
  const before = readLastUsage(session.transcriptPath).lastUsage;
  const args = [
    '--conversation',
    session.sid,
    '--output-format',
    'json',
    '-p',
    PING_PROMPT,
  ];

  const execResult = await new Promise<{ stdout: string; stderr: string; code: number | null; err?: Error }>((resolve) => {
    const child = execFile(
      agyBin,
      args,
      {
        cwd: session.cwd || process.cwd(),
        timeout: 90_000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, CACHE_TAX_PING: '1' },
      },
      (err, stdout, stderr) => {
        const code = err && 'code' in err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '', code, err: err ?? undefined });
      },
    );
    options?.onChild?.(child);
  });

  const combinedErr = `${execResult.stderr}\n${execResult.stdout}`.trim();
  const timedOut =
    Boolean(execResult.err && 'killed' in execResult.err && (execResult.err as { killed?: boolean }).killed) ||
    /\bETIMEDOUT\b/i.test(combinedErr);
  const isRetryableHttp =
    timedOut || /\b(429|500|502|503|504|529|unavailable|rate.?limit|overloaded|capacity)\b/i.test(combinedErr);

  if (execResult.code !== 0) {
    return {
      ok: false,
      retryable: isRetryableHttp,
      reason: `agy ping failed (exit ${execResult.code}): ${(execResult.stderr || execResult.err?.message || (timedOut ? 'timed out' : 'unknown error')).slice(0, 140)}`,
    };
  }

  let parsed: AgyPrintJson | null = null;
  try {
    parsed = JSON.parse(execResult.stdout.trim()) as AgyPrintJson;
  } catch {
    // Fall back to transcript inspection below
  }

  if (parsed?.status && parsed.status !== 'SUCCESS') {
    const errText = parsed.error || parsed.status;
    return {
      ok: false,
      retryable: /\b(429|500|502|503|504|529|unavailable|capacity)\b/i.test(errText),
      reason: `API status ${errText}`,
    };
  }

  const after = readLastUsage(session.transcriptPath).lastUsage;
  const fromTranscript = after && (!before || after.ts > before.ts) ? after : null;

  const cacheRead = Number(fromTranscript?.cacheRead ?? parsed?.usage?.cache_read_tokens ?? 0) || 0;
  const input = Number(fromTranscript?.input ?? parsed?.usage?.input_tokens ?? 0) || 0;
  const cacheWrite =
    Number(fromTranscript?.cacheWrite ?? parsed?.usage?.cache_write_tokens ?? parsed?.usage?.cache_creation_input_tokens ?? 0) ||
    0;
  const output = Number(fromTranscript?.output ?? parsed?.usage?.output_tokens ?? 0) || 0;
  const model = fromTranscript?.model ?? before?.model ?? null;
  const totalCtx = cacheRead + cacheWrite + input;

  if (totalCtx === 0 && output === 0) {
    return { ok: false, retryable: false, reason: 'ping returned zero token usage' };
  }

  // On AGY Gemini, a cold miss puts all rewritten tokens into `input` with `cacheRead == 0`.
  // On Claude, it may appear in `cacheWrite`. Check both!
  const writeEffective = cacheWrite > 0 ? cacheWrite : Math.max(0, input - 2000);
  const warm = cacheRead > 0 && writeEffective < WARM_WRITE_SHARE * cacheRead;
  const price = resolvePrice(model, totalCtx);
  const usd = price ? requestCostUsd({ input, cacheRead, cacheWrite, output }, price) : null;

  const receipt: PingReceipt = {
    at: Date.now(),
    read: cacheRead,
    write: cacheWrite,
    input,
    output,
    usd,
    warm,
    model,
  };

  appendLog(
    `ping sid=${session.sid} warm=${warm} read=${fmtTok(cacheRead)} write=${fmtTok(receipt.write || receipt.input)} usd=${fmtUsd(usd)}`,
  );

  return { ok: true, receipt };
}
