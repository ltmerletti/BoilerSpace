import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex, chunkText, search } from '../extension/lib/search.js';

// Every character of text must belong to at least one chunk: walk the chunks
// from the end and check each one starts before the next one ends.
function coversAllText(chunks, text) {
  let cursor = text.length;
  for (let i = chunks.length - 1; i >= 0; i--) {
    const at = text.lastIndexOf(chunks[i], cursor);
    if (at === -1 || at + chunks[i].length < cursor) return false;
    cursor = at;
  }
  return cursor === 0;
}

test('chunking a long passage never drops text at a word boundary', () => {
  // The only space is at 500, so the first chunk ends there. The next chunk
  // must still start before the marker or the text between is never indexed.
  const text = 'a'.repeat(500) + ' MARKERWORD.' + 'b'.repeat(1000);
  const chunks = chunkText(text, { size: 900, overlap: 150 });
  assert.ok(chunks.some((chunk) => chunk.includes('MARKERWORD')), 'the marker between chunks must be kept');
  assert.ok(coversAllText(chunks, text), 'every character must appear in a chunk');
});

test('a word in a skipped gap is still found by search', () => {
  const doc = { id: 'notes', courseId: 1, kind: 'content', title: 'Lecture notes', label: 'Lecture notes', url: null,
    text: 'a'.repeat(500) + ' NEEDLE.' + 'b'.repeat(1000) };
  const results = search(buildIndex([doc]), 'needle');
  assert.equal(results.length, 1, 'the only occurrence of needle must be indexed');
});

test('chunks keep the requested overlap when no boundary adjustment is needed', () => {
  const chunks = chunkText('x'.repeat(2000), { size: 900, overlap: 150 });
  assert.deepEqual(chunks.map((chunk) => chunk.length), [900, 900, 500]);
  assert.ok(chunks[1].startsWith(chunks[0].slice(-150)));
  assert.ok(chunks[2].startsWith(chunks[1].slice(-150)));
});
