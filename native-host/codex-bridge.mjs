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
 * Request : { "prompt": string, "model"?: string, "json"?: boolean }
 * Response: { "ok": true, "text": string }        (plain mode)
 *         | { "ok": true, "raw": string }         (json mode: codex exec --json stream)
 *         | { "ok": false, "error": string }
 */
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';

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

/** Run `codex exec` with the prompt on stdin; resolve with the final stdout text. */
function runCodex(prompt, model, json) {
  return new Promise((resolve) => {
    const args = [
      'exec',
      ...(json ? ['--json'] : []), // json mode: emit the structured event stream
      '-', // read the prompt from stdin
      '--skip-git-repo-check', // don't require a git repo
      '-C',
      tmpdir(), // neutral cwd so no local repo context bleeds in
      '-s',
      'read-only', // never write to the filesystem
      '-a',
      'never', // never pause for approvals (would hang a headless call)
    ];
    if (model) args.push('-m', model);

    let child;
    try {
      child = spawn('codex', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ ok: false, error: `Could not launch codex: ${err.message}` });
      return;
    }

    let out = '';
    let errOut = '';
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (errOut += d.toString('utf8')));

    child.on('error', (err) => {
      resolve({
        ok: false,
        error:
          err.code === 'ENOENT'
            ? 'codex not found on PATH. Install the Codex CLI and run `codex login`.'
            : `codex failed to start: ${err.message}`,
      });
    });

    child.on('close', (code) => {
      const text = out.trim();
      if (code === 0 && text) {
        // json mode returns the raw JSONL stream for the extension to parse;
        // plain mode returns just the final answer text.
        resolve(json ? { ok: true, raw: out } : { ok: true, text });
      } else {
        const detail = errOut.trim() || `codex exited with code ${code}`;
        resolve({ ok: false, error: detail });
      }
    });

    child.stdin.end(prompt, 'utf8');
  });
}

readFrames(process.stdin, async (msg) => {
  if (!msg || typeof msg.prompt !== 'string' || !msg.prompt.trim()) {
    send({ ok: false, error: 'Bridge received an empty prompt.' });
    return;
  }
  const model = typeof msg.model === 'string' && msg.model.trim() ? msg.model.trim() : undefined;
  send(await runCodex(msg.prompt, model, msg.json === true));
});

// When the browser closes the port, stdin ends — exit so nothing lingers.
process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
