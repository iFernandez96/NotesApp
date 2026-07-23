/**
 * Codex CLI path for AI calls. The browser can't run `codex` itself, so this
 * talks to a native-messaging host (native-host/codex-bridge.mjs) that the
 * browser launches on demand and shells out to `codex exec`. Only ever invoked
 * from the background worker. See README "Use your ChatGPT subscription".
 */
import type { OutgoingImage } from './chat';
import { createLogger, isDebugEnabled } from './log';
import type { Settings } from './types';

const log = createLogger('codex');

/** Must match the `name` field in the installed host manifest. */
export const HOST_NAME = 'com.ifernandez96.codex_bridge';

/** One entry from `codex debug models`, trimmed to what the UI needs. */
export interface CodexModelInfo {
  slug: string;
  name: string;
  defaultEffort?: string;
  efforts: string[];
}

/** What the host sends back. `text` for plain mode, `raw` (JSONL) for json mode, `models` for a catalog request. */
interface HostReply {
  ok: boolean;
  text?: string;
  raw?: string;
  models?: CodexModelInfo[];
  error?: string;
}

interface HostRequest {
  /** Omitted only for a listModels request. */
  prompt?: string;
  model?: string;
  /** Reasoning effort override (codex's `model_reasoning_effort`); blank/absent means the user's own ~/.codex/config.toml default. */
  effort?: string;
  /** Ask the host to run `codex exec --json` and return the raw event stream. */
  json?: boolean;
  /** Ask the host to run `codex debug models` and return the catalog instead of a chat reply. */
  listModels?: boolean;
  /** Ask the host to write a verbose trace to its own log file (see the README). */
  debug?: boolean;
  /** Manual override for the `codex` binary path; blank/absent means auto-detect. */
  codexPath?: string;
  /** Images to attach via `codex exec -i` (bridge writes temp files). */
  images?: OutgoingImage[];
}

/** Thrown when a call is cancelled locally (via AbortSignal), not a real bridge failure. */
export class CodexCancelledError extends Error {
  constructor() {
    super('Cancelled');
    this.name = 'CodexCancelledError';
  }
}

/**
 * One native-messaging round-trip. Opens a port, posts the request, and tears
 * it down as soon as a reply (or disconnect) arrives — the host process exits
 * with it, so nothing lingers in the background between calls. `signal`, if
 * given, disconnects the port on abort — the bridge kills its `codex` child
 * when the port closes, so an abort actually stops the running call rather
 * than just abandoning the promise.
 */
function connectHost(payload: HostRequest, signal?: AbortSignal): Promise<HostReply> {
  return new Promise<HostReply>((resolve, reject) => {
    void log.debug(
      'connect',
      HOST_NAME,
      payload.listModels ? 'listModels' : `model=${payload.model ?? '(default)'}`,
      `json=${!!payload.json}`,
      `promptLen=${payload.prompt?.length ?? 0}`,
    );
    let port: ReturnType<typeof browser.runtime.connectNative>;
    try {
      port = browser.runtime.connectNative(HOST_NAME);
    } catch (err) {
      // Most common cause: the native-messaging host manifest isn't
      // installed, or is installed for a different extension id than the
      // one currently loaded (see native-host/install.mjs).
      void log.error('connectNative threw', err);
      reject(new Error(hostError(err instanceof Error ? err.message : String(err))));
      return;
    }

    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      try {
        port.disconnect();
      } catch {
        // Already gone; nothing to do.
      }
      fn();
    };

    port.onMessage.addListener((msg: HostReply) => {
      if (msg && msg.ok) {
        void log.debug('reply ok', msg.text ? `textLen=${msg.text.length}` : `rawLen=${msg.raw?.length ?? 0}`);
        finish(() => resolve(msg));
      } else {
        void log.error('reply error', msg?.error);
        finish(() => reject(new Error(msg?.error || 'Codex bridge returned an empty response')));
      }
    });

    port.onDisconnect.addListener(() => {
      // Fires on a missing/broken host, on our own disconnect (a no-op once
      // settled), or on an abort's disconnect (also a no-op — that path
      // already settled with CodexCancelledError before calling disconnect).
      const reason = browser.runtime.lastError?.message;
      if (!settled) void log.error('disconnected before a reply arrived', reason);
      finish(() => reject(new Error(hostError(reason))));
    });

    if (signal) {
      if (signal.aborted) {
        finish(() => reject(new CodexCancelledError()));
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          void log.debug('cancelled by caller');
          finish(() => reject(new CodexCancelledError()));
        },
        { once: true },
      );
    }

    port.postMessage(payload);
  });
}

/**
 * List the models `codex debug models` reports (filtered to user-selectable
 * ones) — backs both the Settings model dropdown and `/model` with no
 * argument in the chat widget.
 */
export async function listCodexModels(settings: Settings): Promise<CodexModelInfo[]> {
  const debug = await isDebugEnabled();
  const codexPath = settings.codexPath.trim() || undefined;
  const reply = await connectHost({ listModels: true, debug, codexPath });
  return reply.models ?? [];
}

/**
 * Send one prompt to the local Codex bridge and resolve with its answer text.
 * Plain (non-json) path — used for one-shot AI features and the Test button.
 */
export async function callCodex(settings: Settings, prompt: string): Promise<string> {
  const model = settings.model.trim();
  const debug = await isDebugEnabled();
  const codexPath = settings.codexPath.trim() || undefined;
  const reply = await connectHost({ prompt, model: model || undefined, debug, codexPath });
  if (typeof reply.text === 'string' && reply.text.trim()) return reply.text;
  if (typeof reply.raw === 'string') {
    const parsed = parseCodexReply(reply.raw);
    if (parsed.text) return parsed.text;
  }
  throw new Error('Codex bridge returned an empty response');
}

/**
 * Multi-turn chat path. Runs `codex exec --json` so we can surface token /
 * context / rate-limit info alongside the answer. `model` overrides
 * Settings.model for this call (per-chat `/model`). `effort` sets
 * `model_reasoning_effort` (per-chat `/effort`); blank leaves the user's own
 * ~/.codex/config.toml default in place.
 */
export async function chatCodex(
  settings: Settings,
  prompt: string,
  model?: string,
  effort?: string,
  signal?: AbortSignal,
  images?: OutgoingImage[],
): Promise<CodexReply> {
  const m = (model ?? settings.model).trim();
  const e = (effort ?? '').trim();
  const debug = await isDebugEnabled();
  const codexPath = settings.codexPath.trim() || undefined;
  // `codex exec --json` hangs when images are attached (open codex bug), so
  // image turns run in plain mode — the answer still comes back, we just don't
  // get the usage/rate-limit event stream for that turn.
  const hasImages = !!images?.length;
  const reply = await connectHost(
    {
      prompt,
      model: m || undefined,
      effort: e || undefined,
      json: !hasImages,
      debug,
      codexPath,
      images: hasImages ? images : undefined,
    },
    signal,
  );
  const raw = typeof reply.raw === 'string' ? reply.raw : reply.text ?? '';
  const parsed = parseCodexReply(raw);
  if (!parsed.text) throw new Error('Codex returned an empty response');
  return parsed;
}

/** Turn a raw native-messaging failure into something actionable. */
function hostError(detail?: string): string {
  const base =
    'Codex bridge not found or failed to start. Install it with ' +
    '`node native-host/install.mjs` and make sure `codex` is on your PATH ' +
    '(see the README).';
  return detail ? `${base} (${detail})` : base;
}

/**
 * Codex returns free text, not a strict json_schema payload, so pull the JSON
 * object out of whatever it wrapped around it: strip ``` code fences, then take
 * from the first `{` to the last `}`. Returns the original string untouched when
 * it can't find a brace pair, so JSON.parse surfaces a real error.
 */
export function extractJson(text: string): string {
  let s = text.trim();
  // Drop a leading ```json / ``` fence and its closing fence, if present.
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) s = fence[1].trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start !== -1 && end > start) return s.slice(start, end + 1);
  return s;
}

/** Cheap round-trip to confirm the bridge and `codex` are wired up. */
export async function pingCodex(settings: Settings): Promise<string> {
  const reply = await callCodex(
    settings,
    'Reply with the single word: ok. No punctuation, no other text.',
  );
  return reply.trim();
}

/* -------------------------------------------------------------------------- */
/*  codex exec --json parsing                                                  */
/* -------------------------------------------------------------------------- */

export interface CodexUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /** Model context window in tokens, if Codex reports it. */
  contextWindow?: number;
  /** 0–100, derived when both total and window are known. */
  contextUsedPercent?: number;
}

/** One rate-limit window (e.g. the 5-hour or weekly bucket). */
export interface CodexRateWindow {
  label?: string;
  usedPercent?: number;
  resetsInSeconds?: number;
}

export interface CodexRateLimits {
  windows: CodexRateWindow[];
}

export interface CodexReply {
  text: string;
  usage?: CodexUsage;
  rateLimits?: CodexRateLimits;
  threadId?: string;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** Map Codex/OpenAI usage field variants onto our shape. */
function normalizeUsage(u: Record<string, unknown>): CodexUsage {
  const input = num(u.input_tokens) ?? num(u.inputTokens) ?? num(u.prompt_tokens);
  const output = num(u.output_tokens) ?? num(u.outputTokens) ?? num(u.completion_tokens);
  const total =
    num(u.total_tokens) ??
    num(u.totalTokens) ??
    (input !== undefined || output !== undefined ? (input ?? 0) + (output ?? 0) : undefined);
  const contextWindow =
    num(u.context_window) ??
    num(u.contextWindow) ??
    num(u.model_context_window) ??
    num(u.max_context_tokens);
  return { inputTokens: input, outputTokens: output, totalTokens: total, contextWindow };
}

function labelForWindow(key: string, minutes?: number): string {
  if (minutes && minutes > 0) {
    if (minutes < 60) return `${Math.round(minutes)}m`;
    if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h`;
    const days = Math.round(minutes / (60 * 24));
    return days === 7 ? 'weekly' : `${days}d`;
  }
  const k = key.toLowerCase();
  if (k.includes('primary')) return '5h';
  if (k.includes('secondary') || k.includes('week')) return 'weekly';
  return key;
}

/**
 * Best-effort rate-limit extraction. Codex's shape isn't nailed down across
 * versions (this couldn't be verified during design), so we look for a
 * `rate_limits`-ish object whose entries carry a used-percent / reset, and map
 * whatever's there. Anything absent simply doesn't render.
 */
function findRateLimits(e: Record<string, any>): CodexRateLimits | undefined {
  const rl = e.rate_limits ?? e.rateLimits ?? e.rate_limit ?? e.info?.rate_limits;
  if (!rl || typeof rl !== 'object') return undefined;
  const windows: CodexRateWindow[] = [];
  for (const [key, val] of Object.entries(rl as Record<string, unknown>)) {
    if (!val || typeof val !== 'object') continue;
    const w = val as Record<string, unknown>;
    const usedPercent = num(w.used_percent) ?? num(w.usedPercent) ?? num(w.percent);
    const windowMinutes = num(w.window_minutes) ?? num(w.windowMinutes);
    const resetsInSeconds =
      num(w.resets_in_seconds) ?? num(w.resetsInSeconds) ?? num(w.reset_after_seconds);
    if (usedPercent === undefined && resetsInSeconds === undefined) continue;
    windows.push({ label: labelForWindow(key, windowMinutes), usedPercent, resetsInSeconds });
  }
  return windows.length ? { windows } : undefined;
}

/**
 * Parse the JSON-Lines stream from `codex exec --json`. Pulls the final
 * assistant message (`item.completed` / `agent_message`), plus best-effort
 * token usage, context %, rate limits, and thread id. Degrades gracefully: if
 * the stream isn't parseable JSON at all, the whole thing is treated as text.
 */
export function parseCodexReply(raw: string): CodexReply {
  const events = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l) as Record<string, any>;
      } catch {
        return null;
      }
    })
    .filter((e): e is Record<string, any> => e !== null);

  if (events.length === 0) {
    return { text: raw.trim() };
  }

  const agentTexts: string[] = [];
  let usage: CodexUsage | undefined;
  let rateLimits: CodexRateLimits | undefined;
  let threadId: string | undefined;

  for (const e of events) {
    if (!threadId) {
      threadId =
        (typeof e.thread_id === 'string' ? e.thread_id : undefined) ??
        (e.thread && typeof e.thread.id === 'string' ? e.thread.id : undefined) ??
        (e.type === 'thread.started' && typeof e.id === 'string' ? e.id : undefined);
    }
    if (
      e.type === 'item.completed' &&
      e.item?.type === 'agent_message' &&
      typeof e.item.text === 'string'
    ) {
      agentTexts.push(e.item.text);
    }
    const u = (e.usage ?? e.turn?.usage) as Record<string, unknown> | undefined;
    if (u && typeof u === 'object') usage = { ...usage, ...normalizeUsage(u) };
    const rl = findRateLimits(e);
    if (rl) rateLimits = rl;
  }

  if (usage && usage.totalTokens && usage.contextWindow) {
    usage.contextUsedPercent = Math.min(
      100,
      Math.round((usage.totalTokens / usage.contextWindow) * 100),
    );
  }

  const text = (agentTexts.length ? agentTexts[agentTexts.length - 1] : '').trim();
  return { text, usage, rateLimits, threadId };
}
