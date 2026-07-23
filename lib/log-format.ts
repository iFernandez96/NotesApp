/**
 * Pure formatting helpers for lib/log.ts, split out so they can be unit
 * tested without pulling in `wxt/utils/storage` — importing that module (even
 * just to call `storage.defineItem`) eagerly touches `browser.storage`, which
 * doesn't exist outside a real extension context.
 */

export function stringify(v: unknown): string {
  if (v instanceof Error) return `${v.name}: ${v.message}${v.stack ? `\n${v.stack}` : ''}`;
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function format(scope: string, level: string, args: unknown[]): string {
  return `${new Date().toISOString()} [${level}] [${scope}] ${args.map(stringify).join(' ')}`;
}

/** Append, capped to the last `max` entries. */
export function pushCapped(buf: string[], entry: string, max: number): string[] {
  const next = [...buf, entry];
  return next.length > max ? next.slice(-max) : next;
}
