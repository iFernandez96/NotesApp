#!/usr/bin/env node
/**
 * Register the Codex bridge as a native-messaging host so the browser can launch
 * it on demand. Run once (re-run if you move the repo).
 *
 *   node native-host/install.mjs                      # Firefox / Zen
 *   node native-host/install.mjs --chrome-id=<extid>  # + Chrome/Chromium
 *
 * The Chrome extension id is per-machine for an unpacked load — copy it from
 * chrome://extensions (Developer mode on). Firefox/Zen needs no id: the manifest
 * is keyed to the extension's fixed add-on id.
 *
 * Writes a host manifest pointing at codex-bridge.mjs into each browser's
 * native-messaging directory and makes the bridge executable. Pass --uninstall
 * to remove the manifests again.
 */
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_NAME = 'com.ifernandez96.codex_bridge';
const GECKO_ID = 'linux-notes@ifernandez96';

const here = dirname(fileURLToPath(import.meta.url));
const bridgePath = resolve(here, 'codex-bridge.mjs');

const args = process.argv.slice(2);
const uninstall = args.includes('--uninstall');
const chromeId = (args.find((a) => a.startsWith('--chrome-id=')) || '').split('=')[1] || '';

/** Per-OS native-messaging manifest directories. Linux paths cover Zen too. */
function manifestDirs() {
  const home = homedir();
  const os = platform();
  if (os === 'darwin') {
    const app = join(home, 'Library', 'Application Support');
    return {
      firefox: join(app, 'Mozilla', 'NativeMessagingHosts'),
      chrome: join(app, 'Google', 'Chrome', 'NativeMessagingHosts'),
      chromium: join(app, 'Chromium', 'NativeMessagingHosts'),
    };
  }
  // Linux (Firefox, Zen, Chrome, Chromium)
  return {
    firefox: join(home, '.mozilla', 'native-messaging-hosts'),
    chrome: join(home, '.config', 'google-chrome', 'NativeMessagingHosts'),
    chromium: join(home, '.config', 'chromium', 'NativeMessagingHosts'),
  };
}

function writeManifest(dir, manifest) {
  const file = join(dir, `${HOST_NAME}.json`);
  if (uninstall) {
    if (existsSync(file)) {
      rmSync(file);
      console.log(`removed ${file}`);
    }
    return;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`wrote ${file}`);
}

if (platform() === 'win32') {
  console.error(
    'This installer supports Linux and macOS. On Windows, register the host ' +
      'manifest under a registry key — see the Codex docs for native messaging.',
  );
  process.exit(1);
}

if (!existsSync(bridgePath)) {
  console.error(`bridge script missing: ${bridgePath}`);
  process.exit(1);
}

if (!uninstall) {
  chmodSync(bridgePath, 0o755); // browser needs to exec it directly
}

const dirs = manifestDirs();

// Firefox / Zen: keyed to the extension's fixed add-on id.
writeManifest(dirs.firefox, {
  name: HOST_NAME,
  description: 'Linux Notes → Codex CLI bridge',
  path: bridgePath,
  type: 'stdio',
  allowed_extensions: [GECKO_ID],
});

// Chrome / Chromium: keyed to the (per-machine) extension origin. On uninstall
// the manifest arg is ignored, so we always clear both browsers there.
if (uninstall) {
  writeManifest(dirs.chrome, null);
  writeManifest(dirs.chromium, null);
} else if (chromeId) {
  const chromeManifest = {
    name: HOST_NAME,
    description: 'Linux Notes → Codex CLI bridge',
    path: bridgePath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${chromeId}/`],
  };
  writeManifest(dirs.chrome, chromeManifest);
  writeManifest(dirs.chromium, chromeManifest);
} else {
  console.log(
    'Skipped Chrome (no --chrome-id given). To enable Chrome, re-run with ' +
      '--chrome-id=<your extension id from chrome://extensions>.',
  );
}

console.log(uninstall ? 'Uninstall complete.' : 'Done. Bridge registered.');
