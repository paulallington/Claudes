const test = require('node:test');
const assert = require('node:assert/strict');
const { groupKey, groupNames, mainOf, joinGroup, leaveGroup, setMain, moveTo, fromPopout } = require('../lib/project-groups');

const make = (...names) => names.map((name) => ({ name }));
const order = (ps) => ps.map((p) => p.name).join(' ');

test('a project is in the group it was put in, or the one its name starts with', () => {
  assert.deepEqual([{ name: 'AP-Finance' }, { name: 'Bakery' }, { name: 'Bakery', group: 'AP' }, { name: 'AP-X', group: ' Work ' }, { name: 'AP-X', group: ' ' }, { name: 'AP-X', group: 7 }, { name: 'AP-X', group: 'AP', ungrouped: true }, { name: '-x' }, {}, null].map(groupKey),
    ['AP', 'Bakery', 'AP', 'Work', 'AP', 'AP', null, '-x', null, null]);
  assert.deepEqual(['AP - Web', 'AP-', ' - x', 'a'].map((name) => groupKey({ name })), ['AP', 'AP', ' - x', 'a'], 'spaces around the hyphen');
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

test('joining a group that is all pinned pins it, and one that is not unpins it', () => {
  const ps = make('Shop', 'AP - 1', 'AP - 2', 'Q-1');
  ps[1].pinned = ps[2].pinned = true;
  const shop = ps[0];
  joinGroup(ps, shop, 'AP');
  assert.deepEqual([shop.pinned, groupKey(shop), order(ps)], [true, 'AP', 'AP - 1 AP - 2 Shop Q-1']);
  joinGroup(ps, shop, 'Q');
  assert.equal(shop.pinned, false);
  ps[0].pinned = false;
  joinGroup(ps, shop, 'AP');
  assert.equal(shop.pinned, false, 'some are and some are not, so it stays as it was');
});

test('dropped on one half of a group that is in both, it goes in that half', () => {
  for (const half of [true, false]) {
    const ps = make('A-1', 'A-2', 'Q');
    ps[0].pinned = true;
    joinGroup(ps, ps[2], 'A', half);
    assert.deepEqual([order(ps), !!ps.find((p) => p.name === 'Q').pinned], [half ? 'A-1 Q A-2' : 'A-1 A-2 Q', half]);
  }
});

test('a pop-out with an old copy can\'t undo whether its project is offered in Pass this on', () => {
  const now = { projects: [{ path: 'a', passOn: true }, { path: 'b' }] };
  assert.deepEqual(fromPopout(now, { projects: [{ path: 'a', spawnOptions: { x: 1 } }] }, 'a').projects[0], { path: 'a', spawnOptions: { x: 1 }, passOn: true });
  assert.equal('passOn' in fromPopout(now, { projects: [{ path: 'b', passOn: true }] }, 'b').projects[1], false);
});

test('a pop-out can only change its own project', () => {
  const now = { theme: 'dark', unpinnedCollapsed: true, activeProjectIndex: 1, collapsedGroups: { AP: true }, projects: [{ path: 'b', name: 'B', group: 'AP' }, { path: 'a', name: 'New name', groupMain: true, group: 'AP', spawnOptions: { x: 1 } }, { path: 'c', name: 'C' }] };
  const old = { theme: 'light', unpinnedCollapsed: false, activeProjectIndex: 0, projects: [{ path: 'a', name: 'A', pinned: true, spawnOptions: { x: 2 }, poppedOut: true }, { path: 'b', name: 'B', columnCount: 9 }, { path: 'gone', name: 'Gone' }] };
  assert.deepEqual(fromPopout(now, old, 'a'), { theme: 'light', unpinnedCollapsed: true, activeProjectIndex: 1, collapsedGroups: { AP: true }, projects: [now.projects[0], { path: 'a', name: 'New name', groupMain: true, group: 'AP', spawnOptions: { x: 2 }, poppedOut: true }, now.projects[2]] });
  assert.equal(old.projects[0].name, 'A', 'what was sent is left alone');
  assert.deepEqual(fromPopout(now, { projects: [] }, 'a').projects, now.projects);
  assert.equal(fromPopout({ projects: [] }, old, 'a'), old);
  assert.equal(fromPopout(null, old, 'a'), old);
  assert.equal(fromPopout({ ...now, _recovered: true }, old, 'a'), old, 'a backup is older than what the window has');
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
  ps[0].groupMain = ps[1].groupMain = true;             // two, after a rename
  setMain(ps, ps[1], false);
  assert.equal(mainOf(ps), ps[0], 'only that one');
  delete ps[0].groupMain;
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
  // Drawn as A-1 A-2 B-1 B-2.
  ps = make('A-1', 'B-1', 'B-2', 'A-2');
  moveTo(ps, ps[1], ps[3], true);
  assert.equal(order(ps), 'B-1 B-2 A-1 A-2', 'up is up, however they were kept');
  ps = make('A-1', 'B-1', 'B-2', 'A-2');
  moveTo(ps, ps[3], ps[1], true);
  assert.equal(order(ps), 'B-1 B-2 A-1 A-2');
  ps = make('X-1', 'X-2', 'A-1', 'B-1', 'B-2', 'A-2');
  moveTo(ps, ps[0], ps[2], true);
  assert.equal(order(ps), 'A-1 A-2 X-1 X-2 B-1 B-2', 'past the group it was dropped on, and no further');
  // Pinned ones are drawn in a list of their own.
  ps = make('AP-1', 'AP-2', 'z');
  ps[0].pinned = true;
  moveTo(ps, ps[1], ps[2], true);
  assert.equal(order(ps), 'AP-1 z AP-2');
});
