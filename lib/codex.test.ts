import { describe, expect, it } from 'vitest';
import { extractJson, parseCodexReply } from './codex';

describe('extractJson', () => {
  const obj = '{"term":"ls","definition":"list","example":"ls -la","tags":["files"]}';

  it('returns already-clean JSON unchanged', () => {
    expect(extractJson(obj)).toBe(obj);
    expect(JSON.parse(extractJson(obj)).term).toBe('ls');
  });

  it('strips a ```json code fence', () => {
    expect(extractJson('```json\n' + obj + '\n```')).toBe(obj);
  });

  it('strips a bare ``` fence', () => {
    expect(extractJson('```\n' + obj + '\n```')).toBe(obj);
  });

  it('digs JSON out of surrounding prose', () => {
    const wrapped = `Sure! Here is the note you asked for:\n\n${obj}\n\nHope that helps.`;
    expect(extractJson(wrapped)).toBe(obj);
    expect(JSON.parse(extractJson(wrapped)).example).toBe('ls -la');
  });

  it('trims surrounding whitespace', () => {
    expect(extractJson(`\n\n   ${obj}   \n`)).toBe(obj);
  });

  it('handles nested braces by taking first { to last }', () => {
    const nested = '{"a":{"b":1},"c":2}';
    expect(extractJson('noise ' + nested + ' tail')).toBe(nested);
  });

  it('returns the input untouched when there is no object, so JSON.parse can throw', () => {
    expect(extractJson('no json here')).toBe('no json here');
    expect(() => JSON.parse(extractJson('no json here'))).toThrow();
  });
});

describe('parseCodexReply', () => {
  const stream = [
    JSON.stringify({ type: 'thread.started', id: 'th_abc123' }),
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({ type: 'item.started', item: { type: 'agent_message' } }),
    JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'Use `ls -la`.' } }),
    JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 1200, output_tokens: 60, context_window: 200000 },
      rate_limits: {
        primary: { used_percent: 12.5, window_minutes: 300, resets_in_seconds: 3600 },
        secondary: { used_percent: 3, window_minutes: 10080, resets_in_seconds: 200000 },
      },
    }),
  ].join('\n');

  it('extracts the final agent message text', () => {
    expect(parseCodexReply(stream).text).toBe('Use `ls -la`.');
  });

  it('extracts token usage and derives context %', () => {
    const u = parseCodexReply(stream).usage!;
    expect(u.inputTokens).toBe(1200);
    expect(u.outputTokens).toBe(60);
    expect(u.totalTokens).toBe(1260);
    expect(u.contextWindow).toBe(200000);
    expect(u.contextUsedPercent).toBe(1); // 1260/200000 -> 1%
  });

  it('extracts thread id and best-effort rate-limit windows', () => {
    const r = parseCodexReply(stream);
    expect(r.threadId).toBe('th_abc123');
    const w = r.rateLimits!.windows;
    expect(w).toHaveLength(2);
    expect(w[0]).toMatchObject({ label: '5h', usedPercent: 12.5, resetsInSeconds: 3600 });
    expect(w[1]).toMatchObject({ label: 'weekly', usedPercent: 3 });
  });

  it('takes the last agent message when several arrive', () => {
    const two = [
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'first' } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'second' } }),
    ].join('\n');
    expect(parseCodexReply(two).text).toBe('second');
  });

  it('falls back to raw text when the stream is not JSON (codex ignored --json)', () => {
    const r = parseCodexReply('just plain text\nno json');
    expect(r.text).toBe('just plain text\nno json');
    expect(r.usage).toBeUndefined();
  });
});
