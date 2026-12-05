'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('highlighting escapes the program and never changes its text', async () => {
  const { highlightPython, lineNumbers } = await import('../renderer/python-highlight.mjs');
  const source = 'robot.move_joint("shoulder_pan", 20)  # <img src=x>\nif a < b and True:\n    print(\'&\')\n';
  const html = highlightPython(source);
  assert.ok(!html.includes('<img'));
  assert.equal(html.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'), `${source}\n`);
  for (const kind of ['robot', 'string', 'number', 'comment', 'keyword', 'builtin']) assert.ok(html.includes(`py-${kind}`), kind);
  assert.equal(lineNumbers(source), '1\n2\n3\n4');
});

test('no state of the Python workspace paints a light background', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'features.css'), 'utf8').split('/* Python assignment workspace')[1];
  assert.doesNotMatch(css, /background:\s*(white|#fff\b|#f[0-9a-f]{5}\b)/i);
});
