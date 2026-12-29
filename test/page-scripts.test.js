'use strict';
// The page loads these one after another into one shared space, so a name declared in two of them stops the second from loading at all.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

test('no two scripts on a page declare the same name', () => {
  for (const page of ['index.html', 'codex-watch.html', 'findings-sticky.html']) {
    const files = [...fs.readFileSync(path.join(root, page), 'utf8').matchAll(/<script src="(?:\.\/)?([^"]+)"/g)].map((m) => m[1]).filter((f) => !f.startsWith('node_modules'));
    assert.ok(files.length, page);
    const shared = vm.createContext({});
    for (const f of files) {
      try { new vm.Script(fs.readFileSync(path.join(root, f), 'utf8'), { filename: f }).runInContext(shared); }
      catch (e) { assert.doesNotMatch(String(e && e.message), /already been declared/, page + ': ' + f); } // anything else needs a real window
    }
  }
});
