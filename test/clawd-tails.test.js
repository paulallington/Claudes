const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createTailRegistry } = require('../lib/clawd-tails');

function windowSender() {
  const sender = new EventEmitter();
  sender.isDestroyed = () => false;
  sender.destroy = () => {
    sender.isDestroyed = () => true;
    sender.emit('destroyed');
  };
  return sender;
}

test('destroy clears the latest timer of every owned tail and leaves other windows live', () => {
  const cleared = [];
  const tails = createTailRegistry(2, t => cleared.push(t.timer));
  const main = windowSender();
  const popout = windowSender();
  const first = tails.start(main, 1, () => ({ timer: 'first' }));
  tails.start(main, 2, () => ({ timer: 'second' }));
  const other = tails.start(popout, 1, () => ({ timer: 'other' }));
  assert.equal(main.listenerCount('destroyed'), 1);
  first.timer = 'rescheduled';
  main.destroy();
  assert.deepEqual(cleared, ['rescheduled', 'second']);
  assert.equal(tails.get(main, 1), undefined);
  assert.equal(tails.get(popout, 1), other);
  assert.equal(tails.size, 1);
  assert.equal(tails.start(main, 3, assert.fail), false);
});

test('the per-window cap rejects new work before setup but permits replacement and reuse', () => {
  const cleared = [];
  const tails = createTailRegistry(1, t => cleared.push(t.timer));
  const main = windowSender();
  const popout = windowSender();
  tails.start(main, 1, () => ({ timer: 'old' }));
  assert.equal(tails.start(main, 2, assert.fail), false);
  const replacement = tails.start(main, 1, () => ({ timer: 'new' }));
  assert.equal(tails.get(main, 1), replacement);
  tails.start(popout, 2, () => ({ timer: 'other' }));
  tails.stop(popout, 1);
  assert.deepEqual(cleared, ['old']);
  tails.stop(main, 1);
  tails.stop(main, 1);
  tails.start(main, 2, () => ({ timer: 'reused' }));
  assert.equal(main.listenerCount('destroyed'), 1);
  assert.equal(tails.size, 2);
  main.destroy();
  tails.clear();
  assert.deepEqual(cleared, ['old', 'new', 'reused', 'other']);
  assert.equal(tails.size, 0);
});
