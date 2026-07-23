#!/usr/bin/env node
/**
 * Native-messaging host for the Linux Notes extension.
 *
 * The browser launches this on demand when the extension makes an AI call in
 * "Codex CLI" mode, talks to it over stdin/stdout using the native-messaging
 * wire format (a uint32 little-endian length prefix followed by that many bytes
 * of UTF-8 JSON), and closes the connection when done — at which point this
 * process exits. Nothing runs in the background between calls.
 *
 * For each request it shells out to `codex exec` in a locked-down, read-only,
 * no-approvals posture (pure text Q&A, no filesystem writes, no repo needed) so
 * answers ride the user's ChatGPT subscription. Register it with install.mjs.
 *
 * Request : { "prompt": string, "model"?: string, "effort"?: string, "json"?: boolean, "debug"?: boolean }
 *         | { "listModels": true, "debug"?: boolean }   (runs `codex debug models` instead)
 * Response: { "ok": true, "text": string }        (plain mode)
 *         | { "ok": true, "raw": string }         (json mode: codex exec --json stream)
 *         | { "ok": true, "models": Array<{ slug, name, defaultEffort?, efforts: string[] }> }
 *         | { "ok": false, "error": string }
 *
 * This process is invisible to the browser's devtools — there's no console to
 * open on it — so it keeps its own log file at ~/.cache/linux-notes/codex-bridge.log.
 * Routine successful calls only get logged when the request carries
 * `debug: true` (flipped from Settings > Debug logging in the extension);
 * anything that actually fails always gets one line, flag or not, since
 * failures here are rare and are the entire reason this file exists.
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const LOG_PATH = join(homedir(), '.cache', 'linux-notes', 'codex-bridge.log');
const MAX_LOG_BYTES = 2 * 1024 * 1024; // rotate (truncate) past this

function log(line) {
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true });
    try {
      if (statSync(LOG_PATH).size > MAX_LOG_BYTES) writeFileSync(LOG_PATH, '');
    } catch {
      // No file yet — nothing to rotate.
    }
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Logging must never crash the bridge.
  }
}

/**
 * A browser launched from a GUI (desktop launcher/dock, not a terminal)
 * usually does NOT inherit the PATH additions an interactive shell gets from
 * .bashrc/.zshrc — which is exactly how version managers like nvm/asdf put
 * `codex` on PATH. That makes "works when I run it myself, not when the
 * extension does" the single most common failure mode here, so resolve a
 * real absolute path once (cached for this process's lifetime) instead of
 * trusting the inherited PATH blindly.
 */
let cachedCodexPath;

function resolveCodexPath() {
  if (cachedCodexPath !== undefined) return cachedCodexPath;

  // Fast path: already resolvable with the PATH we were launched with.
  const direct = spawnSync('codex', ['--version'], { stdio: 'ignore' });
  if (!direct.error) {
    cachedCodexPath = 'codex';
    return cachedCodexPath;
  }

  // Fall back to the user's own login+interactive shell, which sources
  // .zprofile/.zshrc, .bash_profile/.bashrc, etc. — wherever nvm/asdf/a
  // custom PATH export actually lives — without us having to guess which.
  const shell = process.env.SHELL || '/bin/sh';
  const res = spawnSync(shell, ['-ilc', 'command -v codex'], { encoding: 'utf8' });
  // Shell startup can print unrelated banners/noise before the real output
  // (observed: a themed-prompt system-info banner whose closing ANSI reset
  // code lands on the same line as the actual path, with no newline between
  // them) — strip ANSI escapes and only trust a line that actually looks
  // like a path to a `codex` binary.
  const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  const lines = (res.stdout || '').split('\n').map((l) => stripAnsi(l).trim());
  const resolved = lines.reverse().find((l) => l === 'codex' || l.endsWith('/codex'));
  cachedCodexPath = resolved || null;
  log(
    cachedCodexPath
      ? `resolved codex via ${shell} -ilc: ${cachedCodexPath}`
      : `codex not found on direct PATH or via ${shell} -ilc 'command -v codex'`,
  );
  return cachedCodexPath;
}

/** Read framed messages off a raw byte stream, invoking onMessage per frame. */
function readFrames(stream, onMessage) {
  let buf = Buffer.alloc(0);
  stream.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    // A frame is a 4-byte length header + that many bytes of JSON body.
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      let msg;
      try {
        msg = JSON.parse(body.toString('utf8'));
      } catch {
        msg = null;
      }
      onMessage(msg);
    }
  });
}

/** Frame and write one reply object to stdout. */
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([header, body]));
}

// The extension disconnecting the port (e.g. the user hit "stop") ends our
// stdin — without tracking the spawned child, Node's default behavior on
// exit does NOT kill it, so the `codex` call would keep running as an
// orphan, burning quota for a request the user explicitly cancelled.
let activeChild = null;

/** Run `codex exec` with the prompt on stdin; resolve with the final stdout text. */
function runCodex(prompt, model, effort, json, debug, codexPathOverride) {
  return new Promise((resolve) => {
    const args = [
      'exec',
      ...(json ? ['--json'] : []), // json mode: emit the structured event stream
      '-', // read the prompt from stdin
      '--skip-git-repo-check', // don't require a git repo
      '-C',
      tmpdir(), // neutral cwd so no local repo context bleeds in
      '-s',
      'read-only', // never write to the filesystem; exec mode never pauses for approvals
    ];
    if (model) args.push('-m', model);
    // Reasoning effort isn't a first-class flag, just a config override —
    // blank/absent leaves the user's own ~/.codex/config.toml value in place.
    if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);

    // An explicit override (Settings > Codex CLI path) always wins over
    // auto-detection — the user's manual escape hatch for a machine where
    // detection doesn't work.
    const codexPath = codexPathOverride || resolveCodexPath();
    if (!codexPath) {
      const detail =
        'codex not found on PATH, and not found via your login shell either. ' +
        'Install the Codex CLI and run `codex login` — if it works in a terminal but ' +
        'not here, the browser was likely launched without your shell PATH (nvm/asdf ' +
        'PATH exports live in .bashrc/.zshrc, which only load for interactive shells). ' +
        'You can also set an exact path in Settings > Codex CLI path.';
      log(`FATAL: ${detail}`);
      resolve({ ok: false, error: detail });
      return;
    }
    if (debug) log(`spawn: ${codexPath} ${args.join(' ')} (promptLen=${prompt.length})`);

    let child;
    try {
      child = spawn(codexPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      log(`FATAL spawn threw: ${err.message}`);
      resolve({ ok: false, error: `Could not launch codex: ${err.message}` });
      return;
    }
    activeChild = child;

    let out = '';
    let errOut = '';
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (errOut += d.toString('utf8')));

    child.on('error', (err) => {
      activeChild = null;
      log(`FATAL child error: code=${err.code ?? '(none)'} ${err.message}`);
      resolve({
        ok: false,
        error:
          err.code === 'ENOENT'
            ? 'codex not found on PATH. Install the Codex CLI and run `codex login`.'
            : `codex failed to start: ${err.message}`,
      });
    });

    child.on('close', (code, signal) => {
      activeChild = null;
      const text = out.trim();
      if (debug) log(`exit: code=${code} signal=${signal ?? '(none)'} stdoutLen=${out.length} stderrLen=${errOut.length}`);
      if (signal) {
        // Killed by us (stdin closed -> the extension disconnected/cancelled).
        resolve({ ok: false, error: 'Cancelled' });
      } else if (code === 0 && text) {
        // json mode returns the raw JSONL stream for the extension to parse;
        // plain mode returns just the final answer text.
        resolve(json ? { ok: true, raw: out } : { ok: true, text });
      } else {
        const detail = errOut.trim() || `codex exited with code ${code}`;
        log(`FAILED: exit=${code} detail=${detail.slice(0, 1000)}`);
        resolve({ ok: false, error: detail });
      }
    });

    child.stdin.end(prompt, 'utf8');
  });
}

/**
 * `codex debug models` prints the full model catalog as JSON (includes
 * system-prompt-sized `base_instructions` per model) — trim it down to just
 * what the UI needs, and drop anything not meant to be user-selectable
 * (visibility other than "list", e.g. internal-only models).
 */
function listModels(codexPathOverride, debug) {
  return new Promise((resolve) => {
    const codexPath = codexPathOverride || resolveCodexPath();
    if (!codexPath) {
      resolve({ ok: false, error: 'codex not found on PATH, and not found via your login shell either.' });
      return;
    }
    if (debug) log(`spawn: ${codexPath} debug models`);

    let child;
    try {
      child = spawn(codexPath, ['debug', 'models'], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      log(`FATAL spawn threw: ${err.message}`);
      resolve({ ok: false, error: `Could not launch codex: ${err.message}` });
      return;
    }

    let out = '';
    let errOut = '';
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (errOut += d.toString('utf8')));

    child.on('error', (err) => {
      log(`FATAL child error: code=${err.code ?? '(none)'} ${err.message}`);
      resolve({
        ok: false,
        error:
          err.code === 'ENOENT'
            ? 'codex not found on PATH. Install the Codex CLI and run `codex login`.'
            : `codex failed to start: ${err.message}`,
      });
    });

    child.on('close', (code) => {
      if (code !== 0) {
        const detail = errOut.trim() || `codex exited with code ${code}`;
        log(`FAILED: debug models exit=${code} detail=${detail.slice(0, 1000)}`);
        resolve({ ok: false, error: detail });
        return;
      }
      try {
        const catalog = JSON.parse(out);
        const models = (catalog.models ?? [])
          .filter((m) => m.visibility === 'list')
          .map((m) => ({
            slug: m.slug,
            name: m.display_name || m.slug,
            defaultEffort: m.default_reasoning_level,
            efforts: (m.supported_reasoning_levels ?? []).map((r) => r.effort),
          }));
        if (debug) log(`debug models: ${models.length} listable`);
        resolve({ ok: true, models });
      } catch (err) {
        log(`FAILED: could not parse model catalog: ${err.message}`);
        resolve({ ok: false, error: `Could not parse model catalog: ${err.message}` });
      }
    });
  });
}

readFrames(process.stdin, async (msg) => {
  if (msg && msg.listModels === true) {
    const debug = msg.debug === true;
    const codexPathOverride = typeof msg.codexPath === 'string' && msg.codexPath.trim() ? msg.codexPath.trim() : undefined;
    send(await listModels(codexPathOverride, debug));
    return;
  }
  if (!msg || typeof msg.prompt !== 'string' || !msg.prompt.trim()) {
    log('FAILED: empty or malformed prompt from extension');
    send({ ok: false, error: 'Bridge received an empty prompt.' });
    return;
  }
  const model = typeof msg.model === 'string' && msg.model.trim() ? msg.model.trim() : undefined;
  const effort = typeof msg.effort === 'string' && msg.effort.trim() ? msg.effort.trim() : undefined;
  const debug = msg.debug === true;
  const codexPathOverride = typeof msg.codexPath === 'string' && msg.codexPath.trim() ? msg.codexPath.trim() : undefined;
  if (debug)
    log(
      `request: model=${model ?? '(default)'} effort=${effort ?? '(default)'} json=${msg.json === true} codexPathOverride=${codexPathOverride ?? '(none)'}`,
    );
  send(await runCodex(msg.prompt, model, effort, msg.json === true, debug, codexPathOverride));
});

// When the browser closes the port (including an explicit cancel), stdin
// ends. Kill any in-flight `codex` call first — otherwise it keeps running
// as an orphan after this process exits — then exit so nothing lingers.
function shutdown() {
  if (activeChild) {
    try {
      activeChild.kill('SIGTERM');
    } catch {
      // Already gone.
    }
  }
  process.exit(0);
}
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
