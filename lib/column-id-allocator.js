// One counter for the whole app, owned by the main process, so two windows
// sharing the pty-server never mint the same column id.
function createColumnIdAllocator() {
  var last = 0;
  return { next: function () { return ++last; } };
}

module.exports = { createColumnIdAllocator };
