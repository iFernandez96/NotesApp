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
- AI explain, auto-fill, and ask, using your own OpenAI key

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

Paste your OpenAI API key into Settings. It stays in the extension's local storage, calls go straight from the extension to `api.openai.com`, nothing passes through any server of mine. Hit **Load models** (or just save a key and reopen Settings) and the model field turns into a dropdown of every chat model your key can use. You can still type any model id by hand.

## Where your data lives

Everything is in `browser.storage.local`. Local only, no sync, no accounts. If you uninstall the extension, your notes go with it.

**Back it up.** Settings has **Export backup** (downloads a JSON file with your notes and study progress, never your API key) and **Import backup**. Import merges: nothing local gets deleted, and if the same note exists in both places the newer copy wins. Zen loads temporary add-ons per session, so export before closing the browser if you loaded it that way.
