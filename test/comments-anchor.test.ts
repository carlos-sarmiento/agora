import { describe, expect, it } from 'vitest';
import { anchorFromQuote, anchorFromSelection, makeAnchor, relocate, viewThread, type Thread } from '../src/comments.js';

const doc = [
  '# Plan',
  '',
  'We will use **SQLite** for storage. See [the docs](https://example.test/x) first.',
  '',
  '1. Ship the *first* slice.',
  '2. Ship the second slice.',
  '',
  '- [ ] Write tests',
  '',
  'Ship the second slice.',
].join('\n');

describe('relocate', () => {
  const at = doc.indexOf('Ship the second slice.');
  const anchor = makeAnchor(doc, at, at + 'Ship the second slice.'.length);

  it('keeps offsets when edits are after the quote', () => {
    const next = doc + '\n\nMore.';
    expect(relocate(anchor, doc, next)).toMatchObject({ start: at, quote: 'Ship the second slice.' });
  });

  it('shifts offsets when text is inserted before the quote', () => {
    const next = 'Intro line.\n' + doc;
    const moved = relocate(anchor, doc, next)!;
    expect(moved.start).toBe(at + 12);
    expect(next.slice(moved.start, moved.end)).toBe('Ship the second slice.');
  });

  it('follows the quote across a rewrite that touches it, preferring the matching context', () => {
    const next = doc.replace('1. Ship the *first* slice.\n2. Ship the second slice.', '2. Ship the second slice.\n1. Ship the *first* slice.');
    const moved = relocate(anchor, doc, next)!;
    expect(next.slice(moved.start - 3, moved.start)).toBe('2. ');
  });

  it('returns null when the quoted text is gone', () => {
    const next = doc.replaceAll('Ship the second slice.', 'Ship slice two.');
    expect(relocate(anchor, doc, next)).toBeNull();
  });

  it('picks the occurrence matching its context when the quote repeats', () => {
    const last = doc.lastIndexOf('Ship the second slice.');
    const tail = makeAnchor(doc, last, last + 22);
    const next = 'X\n' + doc.replace('# Plan', '# Plan v2');
    const moved = relocate(tail, doc, next)!;
    expect(moved.start).toBe(next.lastIndexOf('Ship the second slice.'));
  });
});

describe('anchorFromSelection', () => {
  it('maps rendered text across emphasis and link targets to the exact source', () => {
    const a = anchorFromSelection(doc, { quote: 'SQLite for storage. See the docs first', start_line: 3, end_line: 3 });
    expect(a.quote).toBe('SQLite** for storage. See [the docs](https://example.test/x) first');
  });

  it('ignores list numbers and task markers', () => {
    expect(anchorFromSelection(doc, { quote: 'Ship the first slice' }).quote).toBe('Ship the *first* slice');
    expect(anchorFromSelection(doc, { quote: 'Write tests', start_line: 8, end_line: 8 }).quote).toBe('Write tests');
  });

  it('uses the block lines to choose among repeats', () => {
    const a = anchorFromSelection(doc, { quote: 'Ship the second slice.', start_line: 10, end_line: 10 });
    expect(a.start).toBe(doc.lastIndexOf('Ship the second slice.'));
  });

  it('uses the text before the selection to choose among repeats in one block', () => {
    const src = 'alpha beta alpha beta';
    const a = anchorFromSelection(src, { quote: 'alpha', before: 'alpha beta ' });
    expect(a.start).toBe(11);
  });

  it('matches smart quotes and dashes rendered by the typographer', () => {
    const src = 'He said "go" -- now.';
    expect(anchorFromSelection(src, { quote: '\u201cgo\u201d \u2013 now' }).quote).toBe('go" -- now');
  });

  it('maps selections on and after supplementary-plane letters', () => {
    const src = '\u{10400}abc \u{1D400}x';
    expect(anchorFromSelection(src, { quote: 'a' }).quote).toBe('a');
    expect(anchorFromSelection(src, { quote: 'bc' }).quote).toBe('bc');
    expect(anchorFromSelection(src, { quote: '\u{10428}a' }).quote).toBe('\u{10400}a');
    expect(anchorFromSelection(src, { quote: '\u{1D400}x' }).quote).toBe('\u{1D400}x');
    expect(anchorFromSelection(src, { quote: 'x' }).quote).toBe('x');
  });

  it('rejects selections with no words and text not in the source', () => {
    expect(() => anchorFromSelection(doc, { quote: '  ...  ' })).toThrow(/Select some words/);
    expect(() => anchorFromSelection(doc, { quote: 'nowhere to be found' })).toThrow(/could not be found/);
  });

  // "sample" is a hidden link target in prose but visible code in the fence.
  const fenced = [
    'See the sample below.',
    '',
    '~~~markdown',
    'Link: [x](sample)',
    '~~~',
    '',
    'Inline \x60[y](sample)\x60 too.',
  ].join('\n').replace(/\\x60/g, '\x60');

  it('keeps fenced and inline code literal and stays inside the selected block', () => {
    const inFence = anchorFromSelection(fenced, { quote: 'sample', start_line: 3, end_line: 5 });
    expect(inFence.start).toBe(fenced.indexOf('(sample)') + 1);
    const inline = anchorFromSelection(fenced, { quote: 'sample', start_line: 7, end_line: 7 });
    expect(inline.start).toBe(fenced.lastIndexOf('sample'));
    expect(anchorFromSelection(fenced, { quote: 'sample', start_line: 1, end_line: 1 }).start).toBe(fenced.indexOf('sample'));
    // Words that are not in the reader's block are an error, never a match elsewhere.
    expect(() => anchorFromSelection(fenced, { quote: 'below', start_line: 3, end_line: 5 })).toThrow(/that part of the document/);
  });

  it('chooses the repeated phrase the reader selected and reports its occurrence', () => {
    const lead = 'The quick brown fox jumps over the lazy dog then ';
    const src = '# T\n\n' + lead + 'target and ' + lead + 'target end.';
    const second = src.lastIndexOf('target');
    const sel = anchorFromSelection(src, { quote: 'target', before: lead + 'target and ' + lead, start_line: 3, end_line: 3 });
    expect(sel.start).toBe(second);
    const thread: Thread = {
      schema: 2, id: 't', status: 'open', anchor: sel, outdated: false, created_by: 'a', created_at: 'x', updated_at: 'x',
      resolved_by: null, resolved_at: null, message_count: 1, first: { id: 'm', author: 'a', body: 'b', created_at: 'x' }, latest: { id: 'm', author: 'a', body: 'b', created_at: 'x' },
    };
    const view = viewThread(thread, src).anchor!;
    expect(view.plain_occurrence).toBe(1);
    // The 24-character lead-in alone cannot tell the two apart.
    const projected = 'thequickbrownfoxjumpsoverthelazydogthentarget';
    expect(projected.endsWith(view.plain_prefix + 'target')).toBe(true);
    const first = anchorFromSelection(src, { quote: 'target', before: lead, start_line: 3, end_line: 3 });
    expect(viewThread({ ...thread, anchor: first }, src).anchor!.plain_occurrence).toBe(0);
  });

  const viewOf = (src: string, anchor: ReturnType<typeof makeAnchor>) => viewThread({
    schema: 2, id: 't', status: 'open', anchor, outdated: false, created_by: 'a', created_at: 'x', updated_at: 'x',
    resolved_by: null, resolved_at: null, message_count: 1, first: { id: 'm', author: 'a', body: 'b', created_at: 'x' }, latest: { id: 'm', author: 'a', body: 'b', created_at: 'x' },
  }, src).anchor!;

  it('uses before_offset to place a repeat when the before tail is short', () => {
    const src = '# T\n\n' + Array.from({ length: 50 }, () => 'same words here').join(' ') + '\n';
    const occurrences = [...src.matchAll(/words/g)].map((m) => m.index!);
    const projectedBefore = (n: number) => n * 'samewordshere'.length + 'same'.length;
    const a = anchorFromSelection(src, { quote: 'words', before: 'same', before_offset: projectedBefore(37), start_line: 3, end_line: 3 });
    expect(a.start).toBe(occurrences[37]);
  });

  it('views a paragraph after a leading blank line without hanging', () => {
    const src = '\nA plain paragraph.\n';
    const at = src.indexOf('plain');
    const started = Date.now();
    expect(viewOf(src, makeAnchor(src, at, at + 5))).toMatchObject({ start_line: 2, plain_occurrence: 0 });
    const many = '\n\n\nA plain paragraph.';
    expect(viewOf(many, makeAnchor(many, many.indexOf('plain'), many.indexOf('plain') + 5)).start_line).toBe(4);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('counts occurrences across a loose list, the block the viewer searches', () => {
    const lead = 'The quick brown fox jumps over the lazy dog then ';
    const src = '# T\n\n- ' + lead + 'target\n\n- ' + lead + 'target\n';
    const second = src.lastIndexOf('target');
    expect(viewOf(src, makeAnchor(src, second, second + 6)).plain_occurrence).toBe(1);
    const first = src.indexOf('target');
    expect(viewOf(src, makeAnchor(src, first, first + 6)).plain_occurrence).toBe(0);
  });
});

describe('anchorFromQuote', () => {
  it('requires a unique match or an occurrence', () => {
    expect(() => anchorFromQuote(doc, 'Ship the second slice.')).toThrow(/appears 2 times/);
    expect(anchorFromQuote(doc, 'Ship the second slice.', 2).start).toBe(doc.lastIndexOf('Ship the second slice.'));
    expect(() => anchorFromQuote(doc, 'absent')).toThrow(/does not appear/);
    expect(() => anchorFromQuote(doc, 'Ship the second slice.', 3)).toThrow(/between 1 and 2/);
  });
});

describe('viewThread', () => {
  it('reports 1-based lines and the plain projection', () => {
    const anchor = anchorFromQuote(doc, 'Ship the *first* slice.');
    const thread: Thread = {
      schema: 2, id: 't', status: 'open', anchor, outdated: false, created_by: 'a', created_at: 'x', updated_at: 'x',
      resolved_by: null, resolved_at: null, message_count: 1, first: { id: 'm', author: 'a', body: 'b', created_at: 'x' }, latest: { id: 'm', author: 'a', body: 'b', created_at: 'x' },
    };
    expect(viewThread(thread, doc).anchor).toMatchObject({ start_line: 5, end_line: 5, plain_quote: 'shipthefirstslice' });
  });

  it('views an outdated thread whose offsets run past a shorter document', () => {
    const anchor = makeAnchor(doc, doc.length - 22, doc.length);
    const thread: Thread = {
      schema: 2, id: 't', status: 'open', anchor, outdated: true, created_by: 'a', created_at: 'x', updated_at: 'x',
      resolved_by: null, resolved_at: null, message_count: 1, first: { id: 'm', author: 'a', body: 'b', created_at: 'x' }, latest: { id: 'm', author: 'a', body: 'b', created_at: 'x' },
    };
    expect(viewThread(thread, 'Short.').anchor).toMatchObject({ quote: 'Ship the second slice.', plain_quote: 'shipthesecondslice' });
  });
});
