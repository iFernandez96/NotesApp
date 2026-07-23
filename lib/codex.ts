/**
 * Codex CLI path for AI calls. The browser can't run `codex` itself, so this
 * talks to a native-messaging host (native-host/codex-bridge.mjs) that the
 * browser launches on demand and shells out to `codex exec`. Only ever invoked
 * from the background worker. See README "Use your ChatGPT subscription".
 */
import type { Settings } from './types';

/** Must match the `name` field in the installed host manifest. */
export const HOST_NAME = 'com.ifernandez96.codex_bridge';

/** What the host sends back. */
interface HostReply {
  ok: boolean;
  text?: string;
  error?: string;
}

/**
 * Send one prompt to the local Codex bridge and resolve with its answer text.
 * Opens a native-messaging port, posts the request, and tears the port down as
 * soon as a reply (or disconnect) arrives — the host process exits with it, so
 * nothing lingers in the background between calls.
 */
export function callCodex(settings: Settings, prompt: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let port: ReturnType<typeof browser.runtime.connectNative>;
    try {
      port = browser.runtime.connectNative(HOST_NAME);
    } catch (err) {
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
      if (msg && msg.ok && typeof msg.text === 'string') {
        finish(() => resolve(msg.text as string));
      } else {
        finish(() => reject(new Error(msg?.error || 'Codex bridge returned an empty response')));
      }
    });

    port.onDisconnect.addListener(() => {
      // Fires on a missing/broken host, or after we disconnect ourselves (a
      // no-op once settled). runtime.lastError carries the reason on failure.
      const reason = browser.runtime.lastError?.message;
      finish(() => reject(new Error(hostError(reason))));
    });

    const model = settings.model.trim();
    port.postMessage({ prompt, model: model || undefined });
  });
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
