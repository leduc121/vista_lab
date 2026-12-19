'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');
const programs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'operator-programs.js'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');

test('operator cards share one track width and one fixed height, and long content scrolls inside the card', () => {
  assert.match(css, /\.program-list \{[^}]*--op-card-h:[^}]*grid-auto-rows: var\(--op-card-h\)/);
  assert.match(css, /\.program-list \.program-card \{[^}]*display: flex; flex-direction: column; height: 100%[^}]*overflow: hidden/);
  assert.match(css, /\.program-card-body \{[^}]*flex: 1 1 auto[^}]*overflow: auto/);
  assert.match(css, /\.program-list \.program-card-foot \{[^}]*flex: none/);   // Start stays at the bottom
});

test('every operator card (approved, ran, history) has a head, a scrolling body and a full-title tooltip', () => {
  assert.equal((programs.match(/class: 'program-card-body'/g) || []).length, 2);
  assert.equal((app.match(/class: 'program-card-body'/g) || []).length, 1);
  assert.ok(/h\('h3', \{ title: titleOf\(program\) \}/.test(programs) && /h\('h3', \{ title: titleOf\(run\) \}/.test(programs));
  assert.ok(/class: 'program-card-foot' \}, h\('button'|class: 'program-card-foot' \},\s*blocker/.test(programs.replace(/\n/g, ' ')) || programs.includes("class: 'program-card-foot'"));
});
