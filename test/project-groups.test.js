const test = require('node:test');
const assert = require('node:assert/strict');
const { groupKey, groupNames, mainOf, joinGroup, leaveGroup, setMain, moveTo } = require('../lib/project-groups');

const make = (...names) => names.map((name) => ({ name }));
const order = (ps) => ps.map((p) => p.name).join(' ');

test('a project is in the group it was put in, or the one its name starts with', () => {
  assert.deepEqual([{ name: 'AP-Finance' }, { name: 'Bakery' }, { name: 'Bakery', group: 'AP' }, { name: 'AP-X', group: ' Work ' }, { name: 'AP-X', group: ' ' }, { name: 'AP-X', group: 7 }, { name: 'AP-X', group: 'AP', ungrouped: true }, { name: '-x' }, {}, null].map(groupKey),
    ['AP', 'Bakery', 'AP', 'Work', 'AP', 'AP', null, '-x', null, null]);
  assert.deepEqual(groupNames(make('Shop', 'AP-1', 'Z', 'AP-2', 'Q-1', 'Q-2')), ['AP', 'Q']);
});

test('joining a group puts a project beside the others, and leaving takes it out', () => {
  const ps = make('Shop', 'Other', 'AP-1', 'AP-2', 'Last');
  assert.equal(joinGroup(ps, ps[0], 'AP'), true);
  assert.equal(order(ps), 'Other AP-1 AP-2 Shop Last');
  const shop = ps[3];
  assert.equal(joinGroup(ps, shop, 'AP'), false, 'already in it');
  setMain(ps, shop, true);
  leaveGroup(shop);
  assert.deepEqual(shop, { name: 'Shop', ungrouped: true });
  const one = ps.find((p) => p.name === 'AP-1');
  joinGroup(ps, one, 'Work');
  assert.deepEqual(one, { name: 'AP-1', group: 'Work' });
  assert.equal(order(ps), 'Other Shop AP-1 AP-2 Last', 'nobody else there, so it stays put');
  joinGroup(ps, one, 'AP');
  assert.equal('group' in one, false, 'its name says so already');
  assert.equal(joinGroup(ps, { name: 'Stranger' }, 'AP'), false);
});

test('one main project at a time', () => {
  const ps = make('z', 'AP-1', 'AP-2', 'Q-1');
  ps[3].groupMain = true;
  setMain(ps, ps[1], true);
  setMain(ps, ps[2], true);
  assert.equal(order(ps), 'z AP-2 AP-1 Q-1', 'and it goes first');
  assert.deepEqual([mainOf(ps.slice(0, 3)), ps[2].groupMain, ps[3].groupMain], [ps[1], undefined, true]);
  setMain(ps, ps[1], false);
  assert.equal(mainOf(ps.slice(0, 2)), null);
  assert.equal(mainOf([{ groupMain: 'yes' }]), null);
});

test('dragging one project lands where it always has', () => {
  for (const [from, to, want] of [[0, 2, 'b c a d'], [3, 1, 'a d b c'], [1, 1, 'a b c d']]) {
    const ps = make('a', 'b', 'c', 'd');
    assert.equal(moveTo(ps, ps[from], ps[to], false), from !== to);
    assert.equal(order(ps), want);
  }
});

test('a whole group moves together, and never into the middle of another', () => {
  let ps = make('AP-1', 'x', 'AP-2', 'Q-1', 'Q-2', 'z');
  moveTo(ps, ps[2], ps[3], true);
  assert.equal(order(ps), 'x Q-1 Q-2 AP-1 AP-2 z');
  moveTo(ps, ps[3], ps[2], true);
  assert.equal(order(ps), 'x AP-1 AP-2 Q-1 Q-2 z');
  moveTo(ps, ps[1], ps[5], true);
  assert.equal(order(ps), 'x Q-1 Q-2 z AP-1 AP-2');
  assert.equal(moveTo(ps, ps[4], ps[5], true), false, 'dropped on itself');
  assert.equal(moveTo(ps, ps[4], { name: 'gone' }, true), false);
  // Pinned ones are drawn in a list of their own.
  ps = make('AP-1', 'AP-2', 'z');
  ps[0].pinned = true;
  moveTo(ps, ps[1], ps[2], true);
  assert.equal(order(ps), 'AP-1 z AP-2');
});
