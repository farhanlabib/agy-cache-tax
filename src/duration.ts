export const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DEFAULT_TTL_MS = HOUR_MS;
export const DEFAULT_PING_EVERY_MS = 50 * MINUTE_MS;
export const MIN_PING_MS = MINUTE_MS;
export const MAX_PING_MS = 59 * MINUTE_MS;
export const DEFAULT_WINDOW_MS = 6 * HOUR_MS;
export const AUTO_WARM_MS = 3 * HOUR_MS;
export const MAX_WINDOW_MS = 168 * HOUR_MS;

/**
 * Parse durations like `90m`, `2h`, `2h30m`, `6h`.
 * Returns milliseconds or null when invalid.
 */
export function parseDuration(text: string): number | null {
  const trimmed = text.trim().toLowerCase();
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(trimmed);
  if (!m || (m[1] === undefined && m[2] === undefined)) return null;
  const hours = Number(m[1] ?? 0);
  const mins = Number(m[2] ?? 0);
  const ms = (hours * 60 + mins) * MINUTE_MS;
  if (!Number.isSafeInteger(ms) || ms <= 0) return null;
  return ms;
}

/** Format milliseconds as concise human duration (`42m`, `2h05m`, `3d 4h`). */
export function fmtDuration(ms: number): string {
  const totalMins = Math.max(0, Math.round(ms / MINUTE_MS));
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`;
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`;
}

/** Format dollar figures (`$0.05`, `$4.01`, `$125`, `n/a`). */
export function fmtUsd(usd: number | null | undefined): string {
  if (usd == null || !Number.isFinite(usd)) return 'n/a';
  return '$' + (usd >= 100 ? usd.toFixed(0) : usd.toFixed(2));
}

/** Format token counts (`850`, `42k`, `1.2M`). */
export function fmtTok(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(Math.round(n));
  const thousands = Math.round(n / 1000);
  return thousands >= 1000 ? `${(n / 1e6).toFixed(1)}M` : `${thousands}k`;
}

export function fmtTokExact(n: number): string {
  return Math.max(0, Math.round(n)).toLocaleString('en-US');
}
