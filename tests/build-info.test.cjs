'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadBuildInfo, windowTitle, shortCommit } = require('../build-info');

const pkg = require('../package.json');

test('the package version differs from every earlier build (0.3.3 was shipped twice with different code)', () => {
  assert.notEqual(pkg.version, '0.3.3');
  assert.match(pkg.version, /^[1-9]\d*\.\d+\.\d+$/);   // from 1.0.0 on
});

test('build-info: a packaged build names its version, commit and build date; a development checkout says so', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vista-build-info-'));
  try {
    assert.deepEqual(loadBuildInfo(dir, '9.9.9'), { version: '9.9.9', commit: 'unknown', dirty: false, builtAt: null, packaged: false });
    assert.equal(windowTitle(loadBuildInfo(dir, '9.9.9')), 'VISTA Lab Station 9.9.9 (dev)');
    fs.writeFileSync(path.join(dir, 'build-info.json'), JSON.stringify({ version: '0.3.4', commit: 'a'.repeat(40), dirty: false, builtAt: '2026-12-08T10:00:00.000Z' }));
    const info = loadBuildInfo(dir, '0.3.4');
    assert.equal(info.packaged, true); assert.equal(info.commit, 'a'.repeat(40)); assert.equal(shortCommit(info), 'aaaaaaa'); assert.equal(windowTitle(info), 'VISTA Lab Station 0.3.4 (aaaaaaa)');
    fs.writeFileSync(path.join(dir, 'build-info.json'), 'not json');
    assert.equal(loadBuildInfo(dir, '0.3.4').packaged, false, 'a damaged file is ignored, never trusted');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('build-info is packaged (files list) and generated before electron-builder; the main process names the build in the window title and cfg:get', () => {
  assert.ok(pkg.build.files.includes('build-info.js') && pkg.build.files.includes('build-info.json'));
  assert.match(pkg.scripts.dist, /write-build-info\.cjs && electron-builder/);
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /title: windowTitle\(buildInfo\)/); assert.match(main, /page-title-updated/); assert.match(main, /build: buildInfo/);
});
