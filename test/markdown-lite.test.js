const test = require('node:test');
const assert = require('node:assert');
const { parseMarkdown, parseInline, safeLink } = require('../lib/markdown-lite');
const text = (t) => ({ type: 'text', text: t });

test('reads paragraphs, headings, fences, lists, quotes and rules', () => {
  const b = parseMarkdown('# Title\n\nSome text\nnext line\n\n```ts\nconst a = 1;\n\nb();\n```\n- one\n- two\n  more\n\n3. three\n4. four\n> quoted\n---');
  assert.deepStrictEqual(b.map((x) => x.type), ['heading', 'paragraph', 'code', 'list', 'list', 'quote', 'rule']);
  assert.deepStrictEqual(b[1], { type: 'paragraph', lines: [[text('Some text')], [text('next line')]] });
  assert.deepStrictEqual(b[2], { type: 'code', language: 'ts', text: 'const a = 1;\n\nb();' });
  assert.deepStrictEqual(b[3].items.map((i) => i.children), [[text('one')], [text('two more')]]);
  assert.strictEqual(b[4].start, 3);
});

test('keeps nested lists nested, numbered inside bulleted', () => {
  const b = parseMarkdown('- a\n  - b\n    1. c\n    2. d\n- e');
  assert.strictEqual(b.length, 1);
  assert.strictEqual(b[0].items.length, 2);
  const inner = b[0].items[0].lists[0];
  assert.deepStrictEqual(inner.items[0].children, [text('b')]);
  assert.strictEqual(inner.items[0].lists[0].ordered, true);
  assert.strictEqual(inner.items[0].lists[0].items.length, 2);
});

test('a loose list with blank lines between items stays one list', () => {
  const b = parseMarkdown('1. a\n\n2. b\n\ntext');
  assert.deepStrictEqual(b.map((x) => x.type), ['list', 'paragraph']);
  assert.strictEqual(b[0].items.length, 2);
});

test('reads tables, with escaped pipes and short rows', () => {
  const b = parseMarkdown('| A | B |\n|---|:-:|\n| 1 | x \\| y |\n| 2 |\nafter');
  assert.strictEqual(b[0].type, 'table');
  assert.deepStrictEqual(b[0].head, [[text('A')], [text('B')]]);
  assert.deepStrictEqual(b[0].rows, [[[text('1')], [text('x | y')]], [[text('2')], []]]);
  assert.strictEqual(b[1].type, 'paragraph');
});

test('a line with a pipe but no divider is just text', () => {
  assert.strictEqual(parseMarkdown('a | b\nc | d')[0].type, 'paragraph');
});

test('fences: unclosed runs to the end, longer ones hold shorter ones, indented ones lose the indent', () => {
  assert.deepStrictEqual(parseMarkdown('Look:\n```\npartial')[1], { type: 'code', language: '', text: 'partial' });
  assert.strictEqual(parseMarkdown('````md\n```js\nx\n```\n````')[0].text, '```js\nx\n```');
  assert.strictEqual(parseMarkdown('1. do\n    ```sh\n    ls\n      -a\n    ```')[1].text, 'ls\n  -a');
});

test('reads code, emphasis and links inline', () => {
  assert.deepStrictEqual(parseInline('run `npm test` **now**, *please*'), [
    text('run '), { type: 'code', text: 'npm test' }, text(' '), { type: 'strong', children: [text('now')] },
    text(', '), { type: 'em', children: [text('please')] }]);
  assert.deepStrictEqual(parseInline('see [docs](https://example.com/a) or https://example.org/b.'), [
    text('see '), { type: 'link', text: 'docs', url: 'https://example.com/a' }, text(' or '),
    { type: 'link', text: 'https://example.org/b', url: 'https://example.org/b' }, text('.')]);
  assert.deepStrictEqual(parseInline('snake_case_name and 2*3*4'), [text('snake_case_name and 2*3*4')]);
});

test('only plain http(s) becomes a link, and HTML stays text', () => {
  for (const s of ['[x](javascript:alert(1))', '[x](https://user:pw@evil.example/)', '<img src=x onerror=alert(1)>']) {
    assert.deepStrictEqual(parseInline(s), [text(s)]);
  }
  assert.strictEqual(safeLink('https://a.example/\u0000'), null);
});

test('pathological input finishes quickly', () => {
  const t0 = Date.now();
  parseMarkdown('**a '.repeat(5000)); parseMarkdown('`'.repeat(20000)); parseMarkdown('|'.repeat(20000) + '\n' + '|-'.repeat(5000));
  parseMarkdown('> '.repeat(5000)); parseMarkdown(Array.from({ length: 300 }, (_, i) => ' '.repeat(i) + '- x').join('\n'));
  assert.ok(Date.now() - t0 < 2000, 'took ' + (Date.now() - t0) + 'ms');
});

test('a link to a file on this computer shows its name, and where it is', () => {
  const only = (s) => { const i = parseInline(s); assert.strictEqual(i.length, 1, s); return [i[0].type, i[0].text, i[0].path]; };
  assert.deepStrictEqual(only('[a.cs:69](</D:/Git Repos/x/a.cs:69>)'), ['code', 'a.cs:69', 'D:/Git Repos/x/a.cs']);
  assert.deepStrictEqual(only('[line 7](C:/bot/s.json:7)'), ['code', 'line 7', 'C:/bot/s.json']);
  assert.deepStrictEqual(only('[b](src/b.cs#L31)'), ['code', 'b', 'src/b.cs']);
  assert.deepStrictEqual(only('![](<file:///C:/a%20b/c.png>)'), ['code', 'c.png', 'C:/a b/c.png']);
  for (const s of ['[x](javascript:alert(1)', '[x](<javascript:alert.x>)', '[x](//host/a.png)', '[x](<\\\\host\\a.png>)', '[x](<file://host/a.png>)', '[x](#part)']) {
    assert.ok(parseInline(s).every((i) => i.type === 'text'), s);
  }
});

test('a long odd line is read at once', () => {
  const long = (s) => s.repeat(100000 / s.length);
  for (const s of ['# a' + long(' ') + 'x', '# a' + long('#') + 'x', 'http://a' + long('!') + 'a', '```' + long(' ') + '`', long('~') + '`', long(' ') + '```', '```\n' + long('~') + '\n```']) {
    const began = Date.now();
    parseMarkdown(s);
    assert.ok(Date.now() - began < 1000, s.slice(0, 12));
  }
});

test('headings keep a name that ends in #, and lose closing ones', () => {
  const text = (s) => parseMarkdown(s)[0].children[0].text;
  assert.strictEqual(text('# Learn C#'), 'Learn C#');
  assert.strictEqual(text('## Title ##'), 'Title');
});

test('a link that reads as one site and goes to another says so', () => {
  const text = (s) => parseMarkdown(s)[0].lines[0][0].text;
  assert.strictEqual(text('[https://bank.com/in](https://evil.example/x)'), 'https://bank.com/in (evil.example)');
  assert.strictEqual(text('[bank.com](https://evil.example)'), 'bank.com (evil.example)');
  for (const s of ['[https://bank.com](https://www.bank.com/in)', '[README.md](https://github.com/a)', '[our guide](https://a.example)']) assert.strictEqual(text(s), s.slice(1, s.indexOf(']')));
});
