# Linux Notes

A browser extension for capturing Linux and networking commands the moment you see them, and studying them later. Built with WXT and TypeScript, no UI framework, just vanilla DOM. Everything lives in `browser.storage.local`, there's no backend and no accounts.

You get the app in three places: a toolbar popup, a docked sidebar, and a full-page tab. All three share the same UI and stay in sync live. On top of that there's a capture overlay that pops over whatever page you're reading, so you never have to leave the article to jot something down.

## Features

- Quick capture with `Alt+N`, opens an overlay over the current page, pre-fills from your text selection. `Shift+Enter` saves and keeps the overlay open for the next capture. Every capture remembers its source page, and drafts survive an accidental Esc
- Append entries to an existing note instead of creating duplicates (type "nmap" again and it offers to add a new entry to the existing note); the overlay also shows chips for notes you captured from the same page before
- Entries edit in place (pencil icon), support multi-line example commands, and can be sorted A-Z like a real man page
- Pin your daily-driver notes to the top, copy any note as markdown for writeups
- Examples render with command tinting and tldr-style `{{placeholder}}` highlighting; copy strips the braces. Sketchy commands (sudo, dd, rm -rf...) get an amber warning
- Seed a new note from its community tldr page (one click, no API key needed)
- Tags on notes, filterable, with rename-everywhere housekeeping in Settings
- Search across terms, definitions, and entries, with match highlighting
- Cheatsheet view, a distraction-free reading layout grouped by tag, prints clean
- Flashcards with 3-box Leitner scheduling: missed cards reset to box 1 and come back later in the same session, box 2 is due after 2 days, box 3 after 7. Undo a fat-fingered grade with `u`, suspend junk cards with `s`, and repeatedly missed cards surface as "trouble cards" on the study hub
- Type-it mode: see the description, type the command, get a strict token diff. Recognition is not recall
- AI explain, auto-fill, and ask, using either your own OpenAI key or the Codex CLI on your machine (your ChatGPT subscription, no per-token billing)
- A draggable **Codex chat widget** docked bottom-right of every page: multiple saved conversations, slash commands, your page shared as context, and a usage readout — all on your ChatGPT subscription

## Dev setup

```
npm install
npm run dev            # Chrome, hot reload
npm run dev:firefox    # Firefox/Zen, hot reload
npm test               # vitest
npm run build           # Chrome production build
npm run build:firefox   # Firefox production build
```

## Loading in Zen (Firefox-based)

1. `npm run build:firefox`
2. Go to `about:debugging#/runtime/this-firefox`
3. Click **Load Temporary Add-on**
4. Pick `.output/firefox-mv2/manifest.json`

Temporary add-ons disappear when you restart the browser, so you'll need to reload it each time. For something that sticks around:

- Zip it up (`npm run zip:firefox`) and install the zip, with `xpinstall.signatures.required` set to `false` in `about:config`, on browsers that allow that flag
- Or use Firefox Developer Edition, which allows unsigned extensions normally

## Loading in Chrome/Chromium

1. `npm run build`
2. Go to `chrome://extensions`
3. Turn on developer mode
4. Click **Load unpacked**
5. Pick the `.output/chrome-mv3` folder

## Keyboard shortcuts

| Shortcut | Where | Does |
|---|---|---|
| `Alt+N` | anywhere | opens the capture overlay |
| `Shift+Enter` | overlay | save and keep capturing |
| `/` | app | focus search |
| `n` | app | new note |
| arrows | app | navigate the list |
| `Enter` | app | open selected note |
| `Esc` | app | back out of any view |
| `e` | note view | edit note |
| `p` | note view | pin / unpin |
| `y` | note view | copy note as markdown |
| `c` | note view | copy the example command |
| `Space` | flashcards | reveal answer |
| `1` | flashcards | missed |
| `2` | flashcards | got it |
| `u` | flashcards | undo last grade |
| `s` | flashcards | suspend card |
| `e` | flashcards | jump to the note behind the card |
| `Esc` | flashcards | quit session |

To rebind `Alt+N`: in Chrome go to `chrome://extensions/shortcuts`. In Firefox/Zen go to `about:addons`, click the gear icon, then **Manage Extension Shortcuts**.

## AI setup

Settings has an **AI backend** picker with two options.

### Option 1: OpenAI API key (pay per token)

Paste your OpenAI API key into Settings. It stays in the extension's local storage, calls go straight from the extension to `api.openai.com`, nothing passes through any server of mine. Hit **Load models** (or just save a key and reopen Settings) and the model field turns into a dropdown of every chat model your key can use. You can still type any model id by hand.

### Option 2: Codex CLI (use your ChatGPT subscription)

Route AI calls through the [Codex CLI](https://developers.openai.com/codex/) on your computer instead. Once you've logged in with your ChatGPT account, Codex usage is covered by your **subscription** rather than per-token API billing, so no OpenAI API key is needed.

A browser extension can't run a CLI directly, so a tiny native-messaging host (`native-host/codex-bridge.mjs`) sits between them. The browser **launches it on demand** for each AI call and it exits when the call finishes — there's no server to keep running in the background.

One-time setup:

1. Install the Codex CLI and sign in with your ChatGPT account:
   ```
   codex login          # or: codex login --device-auth   (headless machines)
   ```
   Confirm it's working with `codex login status`.
2. Register the bridge with your browser (run from the repo root):
   ```
   node native-host/install.mjs                      # Firefox / Zen
   node native-host/install.mjs --chrome-id=<extid>  # also register Chrome/Chromium
   ```
   For Chrome, copy `<extid>` from `chrome://extensions` (turn on Developer mode). Firefox/Zen needs no id — the manifest is keyed to the extension's fixed add-on id. Re-run the installer if you move the repo; `--uninstall` removes the manifests.
3. In the extension: **Settings → AI backend → "Codex CLI"**, then **Save settings**. Hit **Test Codex** to confirm the bridge answers.

Notes:

- The bridge runs `codex exec` read-only with approvals disabled — it only ever returns text answers, it never writes to your filesystem or runs as a coding agent.
- The optional **Model** field maps to `codex -m`; leave it blank to use your account's default model.
- Everything stays on your machine: the extension talks to the local host, the host talks to `codex`. Nothing passes through any server of mine.
- Requires Node and `codex` on your `PATH`. Linux and macOS are supported by the installer (Windows registers native hosts via the registry — see the Codex docs).

## Codex chat widget

Once Codex is set up (above), a draggable chat bubble sits in the bottom-right corner of every page. Click it to open a chat panel that talks to your local `codex` — covered by your ChatGPT subscription, not per-token billing. It goes through the same native-messaging bridge, so nothing runs in the background between messages.

- **Drag it anywhere.** Grab the bubble (or the panel header) and move it; while dragging, a grid appears and a dashed outline shows where it will snap. Its position is remembered.
- **Multiple saved chats.** The `⋯` menu switches, renames, deletes, and starts chats. Everything persists across page loads and browser restarts, and stays in sync across tabs.
- **Your page is context.** The current page title and URL are sent with your messages. Right-click any highlighted text → **Ask Codex about "…"** drops it into the chat.
- **Attach files and images.** The **📎** button (or paste, or drop) attaches images and text files to your message: images go to Codex via `codex exec -i` (vision), and text files are inlined into the prompt. Attachments show as chips above the composer — remove any before sending.
- **Read the page's images.** The **🖼** button (or `/images`) grabs every reasonably-sized image on the current page and attaches them, so you can ask "what's in these diagrams?" about the page you're on. Cross-origin images are fetched by the local bridge (no extra browser permissions); tiny icons are skipped.
- **Slash commands** (type `/help` to list): `/new`, `/clear`, `/model [name]`, `/effort [level]`, `/rename`, `/delete`, `/status`, `/compact`, `/images`, `/help`.
- **Status readout, always visible.** A row of chips under the log shows the model and reasoning effort the active chat is using (accent-colored) plus context-window use and your 5-hour / weekly rate-limit usage once a reply reports it — best-effort: it displays whatever your installed `codex` reports, and quietly omits anything it doesn't.
- **Hiding it.** Use the panel menu's **Hide on this site**, or turn the bubble off everywhere in **Settings → Chat widget**. Re-enable a site from the hidden-sites list in Settings.

**Notes on attachments.** PNG/JPEG are the safe image formats. Because a `codex` bug makes `codex exec --json` hang when images are attached, image turns run in plain mode — the answer still comes back, but the usage/context chips don't update for that turn. Attachments aren't saved in chat history (only their names show on the message), and Retry/Regenerate re-send text only, not the images.

## Debug logging

Off by default. Flip **Settings → Debug** to capture background and chat-widget activity (message dispatch, the native-messaging port lifecycle) into a capped log you can copy straight from Settings — useful when something "just doesn't work" and you don't want to go hunting through devtools yourself. Errors are always captured, flag or not; the toggle only adds routine/success-path detail.

The Codex CLI bridge (`native-host/codex-bridge.mjs`) runs as its own process outside the browser, so it can't reach that in-extension log — it keeps its own trace at `~/.cache/linux-notes/codex-bridge.log`, written whenever a request carries the debug flag (i.e. whenever Settings → Debug is on). Fatal failures there (codex not found, non-zero exit) are always logged regardless.

If the extension seems installed but not doing anything at all, that's usually not something in-extension logging will catch — it means the browser never ran your code in the first place. Check:

- **Chrome/Chromium**: `chrome://extensions` — is it enabled, and does it show an error?
- **Firefox/Zen**: `about:addons` — same check; unsigned extensions on release channels can silently disable themselves.
- The **Browser Console** (`Ctrl+Shift+J` on Firefox/Zen) shows manifest- and loading-level errors that never reach this extension's own logging.

## Where your data lives

Everything is in `browser.storage.local`. Local only, no sync, no accounts. If you uninstall the extension, your notes go with it.

**Back it up.** Settings has **Export backup** (downloads a JSON file with your notes and study progress, never your API key) and **Import backup**. Import merges: nothing local gets deleted, and if the same note exists in both places the newer copy wins. Zen loads temporary add-ons per session, so export before closing the browser if you loaded it that way.
