'use strict';
/** Identity of THIS build: application version, the Git commit it was built from and when. `build-info.json` is written by `scripts/write-build-info.cjs` at package time. */
const fs = require('node:fs');
const path = require('node:path');

function loadBuildInfo(dir = __dirname, version = '') {
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(path.join(dir, 'build-info.json'), 'utf8')); } catch { /* a development checkout has no build-info.json */ }
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
  return { version: text(saved?.version, 32) || version, commit: text(saved?.commit, 40) || 'unknown', dirty: saved?.dirty === true, builtAt: text(saved?.builtAt, 40) || null, packaged: Boolean(saved) };
}
const shortCommit = (info) => (info.commit && info.commit !== 'unknown' ? `${info.commit.slice(0, 7)}${info.dirty ? '+dirty' : ''}` : 'dev');
const windowTitle = (info) => `VISTA Lab Station ${info.version} (${shortCommit(info)})`;

module.exports = { loadBuildInfo, shortCommit, windowTitle };
