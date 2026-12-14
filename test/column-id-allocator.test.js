const test = require('node:test');
const assert = require('node:assert/strict');
const { createColumnIdAllocator } = require('../lib/column-id-allocator');

test('next() returns 1, 2, 3 in order', () => {
  const a = createColumnIdAllocator();
  assert.deepEqual([a.next(), a.next(), a.next()], [1, 2, 3]);
});

test('allocators are independent', () => {
  const a = createColumnIdAllocator();
  const b = createColumnIdAllocator();
  a.next(); a.next();
  assert.equal(b.next(), 1);
});
