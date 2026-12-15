// A column can move between windows. A late stop or destroy from its old
// window must leave the new window's poller alone.
function createTailRegistry(limit, cancel) {
  const bySender = new Map();

  function stopAll(sender) {
    const tails = bySender.get(sender);
    if (!tails) return;
    bySender.delete(sender);
    for (const tail of tails.values()) cancel(tail);
  }

  function start(sender, columnId, create) {
    if (sender.isDestroyed()) return false;
    let tails = bySender.get(sender);
    if (!tails) {
      tails = new Map();
      bySender.set(sender, tails);
      sender.once('destroyed', () => stopAll(sender));
    }
    const previous = tails.get(columnId);
    if (!previous && tails.size >= limit) return false;
    const tail = create();
    if (previous) cancel(previous);
    tails.set(columnId, tail);
    return tail;
  }

  function stop(sender, columnId) {
    const tails = bySender.get(sender);
    const tail = tails?.get(columnId);
    if (!tail) return;
    tails.delete(columnId);
    cancel(tail);
  }

  return {
    start, stop,
    get(sender, columnId) { return bySender.get(sender)?.get(columnId); },
    get size() {
      let count = 0;
      for (const tails of bySender.values()) count += tails.size;
      return count;
    },
    clear() {
      for (const sender of bySender.keys()) stopAll(sender);
    },
  };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { createTailRegistry };
if (typeof window !== 'undefined') window.ClawdTails = { createTailRegistry };
