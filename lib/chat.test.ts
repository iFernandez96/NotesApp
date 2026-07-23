import { describe, expect, it } from 'vitest';
import {
  appendMessage,
  buildChatPrompt,
  deleteSession,
  deriveTitle,
  makeMessage,
  newSession,
  parseSlash,
  renameSession,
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
});
