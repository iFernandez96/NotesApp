import { describe, expect, it } from 'vitest';
import { extractJson } from './codex';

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
