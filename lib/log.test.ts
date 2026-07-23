import { fakeBrowser } from 'wxt/testing/fake-browser';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { format, pushCapped, stringify } from './log-format';

/**
 * lib/log.ts caches its debug flag and buffer at module scope (there's one
 * logger state per background/content-script instance, matching production),
 * so each test needs both a reset fake `browser.storage` AND a fresh module
 * instance to see it.
 */
async function freshLog() {
  fakeBrowser.reset();
  vi.resetModules();
  return import('./log');
}

describe('pushCapped', () => {
  it('appends under the cap', () => {
    expect(pushCapped(['a', 'b'], 'c', 5)).toEqual(['a', 'b', 'c']);
  });

  it('drops the oldest entries once over the cap', () => {
    expect(pushCapped(['a', 'b', 'c'], 'd', 3)).toEqual(['b', 'c', 'd']);
  });

  it('never returns more than the cap even from an already-full buffer', () => {
    const full = Array.from({ length: 400 }, (_, i) => String(i));
    const next = pushCapped(full, '400', 400);
    expect(next).toHaveLength(400);
    expect(next[0]).toBe('1');
    expect(next[399]).toBe('400');
  });
});

describe('stringify', () => {
  it('passes strings through untouched', () => {
    expect(stringify('hello')).toBe('hello');
  });

  it('JSON-encodes plain objects', () => {
    expect(stringify({ a: 1 })).toBe('{"a":1}');
  });

  it('formats an Error with its name, message, and stack', () => {
    const err = new Error('boom');
    const out = stringify(err);
    expect(out.startsWith('Error: boom')).toBe(true);
    expect(out).toContain(err.stack);
  });

  it('falls back to String() for values JSON.stringify rejects', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(stringify(circular)).toBe(String(circular));
  });
});

describe('format', () => {
  it('includes an ISO timestamp, level, scope, and joined args', () => {
    const line = format('codex', 'ERROR', ['reply error', 'boom']);
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[ERROR\] \[codex\] reply error boom$/);
  });
});

describe('createLogger', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('is off by default: debug() is a no-op on the persisted log', async () => {
    const { createLogger, readDebugLog } = await freshLog();
    const log = createLogger('test');
    await log.debug('should not be kept');
    expect(await readDebugLog()).toBe('');
  });

  it('errors are always recorded, flag or not', async () => {
    const { createLogger, isDebugEnabled, readDebugLog } = await freshLog();
    const log = createLogger('test');
    expect(await isDebugEnabled()).toBe(false);
    await log.error('boom');
    expect(await readDebugLog()).toContain('boom');
  });

  it('debug() persists once the flag is on, and survives a fresh module load', async () => {
    const { createLogger, setDebugEnabled, readDebugLog } = await freshLog();
    await setDebugEnabled(true);
    const log = createLogger('test');
    await log.debug('now kept');
    expect(await readDebugLog()).toContain('now kept');

    // A new module instance (e.g. a service-worker restart) picks the flag
    // and prior entries back up from storage instead of resetting to off.
    vi.resetModules();
    const reloaded = await import('./log');
    expect(await reloaded.isDebugEnabled()).toBe(true);
    expect(await reloaded.readDebugLog()).toContain('now kept');
  });

  it('clearDebugLog empties the buffer without touching the flag', async () => {
    const { createLogger, setDebugEnabled, clearDebugLog, isDebugEnabled, readDebugLog } = await freshLog();
    await setDebugEnabled(true);
    const log = createLogger('test');
    await log.debug('entry');
    await clearDebugLog();
    expect(await readDebugLog()).toBe('');
    expect(await isDebugEnabled()).toBe(true);
  });
});
