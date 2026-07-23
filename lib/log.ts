/**
 * DEBUG-gated logger, off by default. Every module gets its own scoped
 * logger via createLogger('scope'); output always goes to the console, and
 * — while the debug flag is on — is also kept in a capped ring buffer in
 * storage so Settings can show/copy it without anyone needing to find the
 * right devtools panel first. Errors are always recorded regardless of the
 * flag: they're rare, and they're the whole point of debug logging.
 *
 * The native-messaging host (native-host/codex-bridge.mjs) runs outside the
 * browser and can't reach this storage — it keeps its own file-based log,
 * gated by a `debug` flag passed through the request payload (see lib/codex.ts).
 */
import { storage } from 'wxt/utils/storage';
import { format, pushCapped, stringify } from './log-format';

export { format, stringify };

const MAX_LINES = 400;

const enabledItem = storage.defineItem<boolean>('local:debugEnabled', { fallback: false });
const bufferItem = storage.defineItem<string[]>('local:debugLog', { fallback: [] });

let enabled = false;
let buffer: string[] = [];
let ready: Promise<void> | null = null;

function ensureReady(): Promise<void> {
  if (!ready) {
    ready = Promise.all([enabledItem.getValue(), bufferItem.getValue()]).then(([e, b]) => {
      enabled = e;
      buffer = b;
      enabledItem.watch((v) => {
        enabled = v ?? false;
      });
    });
  }
  return ready;
}

async function record(entry: string): Promise<void> {
  buffer = pushCapped(buffer, entry, MAX_LINES);
  await bufferItem.setValue(buffer);
}

export interface Logger {
  debug(...args: unknown[]): Promise<void>;
  info(...args: unknown[]): Promise<void>;
  error(...args: unknown[]): Promise<void>;
}

/** One logger per module/surface, e.g. `createLogger('background')`. */
export function createLogger(scope: string): Logger {
  return {
    async debug(...args: unknown[]) {
      await ensureReady();
      if (!enabled) return;
      const entry = format(scope, 'DEBUG', args);
      console.debug(entry);
      await record(entry);
    },
    async info(...args: unknown[]) {
      await ensureReady();
      const entry = format(scope, 'INFO', args);
      console.info(entry);
      if (enabled) await record(entry);
    },
    async error(...args: unknown[]) {
      await ensureReady();
      const entry = format(scope, 'ERROR', args);
      console.error(entry);
      await record(entry); // always kept, flag or not
    },
  };
}

export async function isDebugEnabled(): Promise<boolean> {
  await ensureReady();
  return enabled;
}

export async function setDebugEnabled(value: boolean): Promise<void> {
  enabled = value;
  await enabledItem.setValue(value);
}

export async function readDebugLog(): Promise<string> {
  await ensureReady();
  return buffer.join('\n');
}

export async function clearDebugLog(): Promise<void> {
  buffer = [];
  await bufferItem.setValue([]);
}
