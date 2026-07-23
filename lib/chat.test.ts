import { describe, expect, it } from 'vitest';
import {
  PANEL_MIN_SIZE,
  appendMessage,
  attachmentKind,
  buildChatPrompt,
  clampPanelSize,
  deleteSession,
  deriveTitle,
  fromAnchoredPos,
  isLegacyPos,
  makeMessage,
  newSession,
  parseSlash,
  renameSession,
  toAnchoredPos,
  toTurns,
  upsertSession,
} from './chat';

describe('parseSlash', () => {
  it('parses a bare command', () => {
    expect(parseSlash('/new')).toEqual({ cmd: 'new', arg: '' });
  });
  it('parses a command with an argument', () => {
    expect(parseSlash('/model gpt-5-codex')).toEqual({ cmd: 'model', arg: 'gpt-5-codex' });
  });
  it('lowercases the command, keeps arg case, trims surrounding space', () => {
    expect(parseSlash('  /Rename  My Chat Title  ')).toEqual({
      cmd: 'rename',
      arg: 'My Chat Title',
    });
  });
  it('returns null for normal text', () => {
    expect(parseSlash('what does nmap -sV do?')).toBeNull();
    expect(parseSlash('path/to/file is not a command')).toBeNull();
  });
  it('returns null for a lone slash or numeric/symbol lead', () => {
    expect(parseSlash('/')).toBeNull();
    expect(parseSlash('/123')).toBeNull();
  });
});

describe('deriveTitle', () => {
  it('collapses whitespace and keeps short titles', () => {
    expect(deriveTitle('  hello   world ')).toBe('hello world');
  });
  it('truncates long titles with an ellipsis', () => {
    const t = deriveTitle('a'.repeat(80));
    expect(t.length).toBe(40);
    expect(t.endsWith('…')).toBe(true);
  });
  it('falls back for empty input', () => {
    expect(deriveTitle('   ')).toBe('New chat');
  });
});

describe('session helpers', () => {
  it('auto-titles from the first user message only', () => {
    let s = newSession(1000, 'a');
    expect(s.title).toBe('New chat');
    s = appendMessage(s, makeMessage('user', 'explain chmod 755', 1001, 'm1'));
    expect(s.title).toBe('explain chmod 755');
    expect(s.updatedAt).toBe(1001);
    // A later message does not rewrite the title
    s = appendMessage(s, makeMessage('assistant', 'It sets rwxr-xr-x', 1002, 'm2'));
    expect(s.title).toBe('explain chmod 755');
    expect(s.messages).toHaveLength(2);
  });

  it('renameSession trims and ignores blank titles', () => {
    const s = renameSession(newSession(1, 'a'), '  Networking notes  ', 5);
    expect(s.title).toBe('Networking notes');
    expect(renameSession(s, '   ', 9).title).toBe('Networking notes');
  });

  it('upsertSession replaces by id and sorts newest-first', () => {
    const a = { ...newSession(1, 'a'), updatedAt: 10 };
    const b = { ...newSession(2, 'b'), updatedAt: 20 };
    let list = upsertSession([a], b);
    expect(list.map((s) => s.id)).toEqual(['b', 'a']);
    // Re-upserting a with a newer stamp floats it to the top, no duplicate
    list = upsertSession(list, { ...a, updatedAt: 30 });
    expect(list.map((s) => s.id)).toEqual(['a', 'b']);
    expect(list).toHaveLength(2);
  });

  it('deleteSession removes by id', () => {
    const a = newSession(1, 'a');
    const b = newSession(2, 'b');
    expect(deleteSession([a, b], 'a').map((s) => s.id)).toEqual(['b']);
  });
});

describe('buildChatPrompt', () => {
  const turns = [
    { role: 'user' as const, content: 'what is chmod?' },
    { role: 'assistant' as const, content: 'It changes file permissions.' },
    { role: 'user' as const, content: 'and chown?' },
  ];

  it('renders the transcript with role labels and an assistant cue', () => {
    const p = buildChatPrompt(turns);
    expect(p).toContain('User: what is chmod?');
    expect(p).toContain('Assistant: It changes file permissions.');
    expect(p).toContain('User: and chown?');
    expect(p.trimEnd().endsWith('Assistant:')).toBe(true);
  });

  it('includes page title/url and selection when context is given', () => {
    const p = buildChatPrompt(turns, {
      url: 'https://ex.com/a',
      title: 'Example',
      selection: 'sudo chown',
    });
    expect(p).toContain('Example');
    expect(p).toContain('https://ex.com/a');
    expect(p).toContain('sudo chown');
  });

  it('toTurns strips message metadata down to role + content', () => {
    const s = appendMessage(newSession(1, 'a'), makeMessage('user', 'hi', 2, 'm'));
    expect(toTurns(s.messages)).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('inlines attached text-file contents', () => {
    const p = buildChatPrompt(turns, undefined, [{ name: 'notes.txt', content: 'line one\nline two' }]);
    expect(p).toContain('notes.txt');
    expect(p).toContain('line one\nline two');
  });

  it('notes attached image count (plural/singular)', () => {
    expect(buildChatPrompt(turns, undefined, undefined, 1)).toContain('attached 1 image');
    expect(buildChatPrompt(turns, undefined, undefined, 3)).toContain('attached 3 images');
    expect(buildChatPrompt(turns)).not.toContain('attached');
  });
});

describe('attachmentKind', () => {
  it('classifies images by MIME', () => {
    expect(attachmentKind('image/png', 'a.png')).toBe('image');
    expect(attachmentKind('image/jpeg')).toBe('image');
  });
  it('classifies text by MIME or extension', () => {
    expect(attachmentKind('text/plain', 'a.txt')).toBe('text');
    expect(attachmentKind('application/json')).toBe('text');
    expect(attachmentKind('', 'script.ts')).toBe('text');
    expect(attachmentKind('', 'data.csv')).toBe('text');
  });
  it('falls back to other for unknown binary types', () => {
    expect(attachmentKind('application/pdf', 'a.pdf')).toBe('other');
    expect(attachmentKind('application/octet-stream', 'blob.bin')).toBe('other');
  });
});

describe('toAnchoredPos / fromAnchoredPos', () => {
  it('anchors a bottom-right drop point to right/bottom', () => {
    // 380x520 panel dropped near the bottom-right of a 1920x1080 viewport
    const pos = toAnchoredPos(1500, 500, 380, 520, 1920, 1080);
    expect(pos.anchorX).toBe('right');
    expect(pos.anchorY).toBe('bottom');
    expect(pos.offsetX).toBe(1920 - (1500 + 380));
    expect(pos.offsetY).toBe(1080 - (500 + 520));
  });

  it('anchors a top-left drop point to left/top', () => {
    const pos = toAnchoredPos(20, 30, 380, 520, 1920, 1080);
    expect(pos.anchorX).toBe('left');
    expect(pos.anchorY).toBe('top');
    expect(pos.offsetX).toBe(20);
    expect(pos.offsetY).toBe(30);
  });

  it('round-trips through both functions at a fixed viewport size', () => {
    const original = { x: 1200, y: 100, w: 380, h: 520, vw: 1920, vh: 1080 };
    const pos = toAnchoredPos(original.x, original.y, original.w, original.h, original.vw, original.vh);
    const back = fromAnchoredPos(pos, original.w, original.h, original.vw, original.vh);
    expect(back).toEqual({ x: original.x, y: original.y });
  });

  it('stays in the same visual quadrant when the viewport shrinks (zoom in)', () => {
    // Dropped bottom-right at 1920x1080 (the reported bug scenario)
    const pos = toAnchoredPos(1500, 500, 380, 520, 1920, 1080);
    // Zooming in shrinks the effective CSS-px viewport
    const zoomed = fromAnchoredPos(pos, 380, 520, 1280, 720);
    // Still hugging the right/bottom edge by the same fixed offset, not drifting toward the middle
    expect(zoomed.x).toBe(1280 - 380 - pos.offsetX);
    expect(zoomed.y).toBe(720 - 520 - pos.offsetY);
    expect(zoomed.x + 380).toBeGreaterThan(1280 * 0.5); // still right half
    expect(zoomed.y + 520).toBeGreaterThan(720 * 0.5); // still bottom half
  });

  it('stays in the same visual quadrant when the viewport grows (zoom out)', () => {
    const pos = toAnchoredPos(1500, 500, 380, 520, 1920, 1080);
    const zoomed = fromAnchoredPos(pos, 380, 520, 2560, 1440);
    expect(zoomed.x + 380).toBeGreaterThan(2560 * 0.5);
    expect(zoomed.y + 520).toBeGreaterThan(1440 * 0.5);
  });
});

describe('isLegacyPos', () => {
  it('recognizes the old absolute {x, y} shape', () => {
    expect(isLegacyPos({ x: 10, y: 20 })).toBe(true);
  });

  it('rejects the new corner-anchored shape', () => {
    expect(isLegacyPos({ anchorX: 'right', anchorY: 'bottom', offsetX: 16, offsetY: 16 })).toBe(false);
  });

  it('rejects null and non-objects', () => {
    expect(isLegacyPos(null)).toBe(false);
    expect(isLegacyPos(undefined)).toBe(false);
    expect(isLegacyPos('nope')).toBe(false);
  });
});

describe('clampPanelSize', () => {
  it('passes a size through unchanged when it already fits', () => {
    expect(clampPanelSize({ width: 400, height: 500 }, 1920, 1080, 16)).toEqual({ width: 400, height: 500 });
  });

  it('shrinks a size that exceeds the viewport minus margins', () => {
    const result = clampPanelSize({ width: 2000, height: 2000 }, 1000, 800, 16);
    expect(result).toEqual({ width: 1000 - 32, height: 800 - 32 });
  });

  it('grows a size below the minimum up to PANEL_MIN_SIZE', () => {
    expect(clampPanelSize({ width: 100, height: 100 }, 1920, 1080, 16)).toEqual(PANEL_MIN_SIZE);
  });

  it('prefers the minimum size even on a viewport too small to fit it (min wins over max)', () => {
    const result = clampPanelSize({ width: 500, height: 500 }, 200, 200, 16);
    expect(result).toEqual(PANEL_MIN_SIZE);
  });
});
