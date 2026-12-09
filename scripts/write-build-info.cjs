'use strict';
// Writes build-info.json (version, Git commit, build date) next to package.json so the packaged app can say exactly which code it contains.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const version = require(path.join(root, 'package.json')).version;
const dirty = git('status', '--porcelain', '--untracked-files=no').length > 0;
const info = { schema: 'vista.lab-station.build-info.v1', version, commit: git('rev-parse', 'HEAD'), dirty, builtAt: new Date().toISOString() };
// The approved-program Edge client (vista_edge) is NOT packaged: the Station configures it separately. Record which Edge source this build was released and tested with.
if (/^[0-9a-f]{40}$/.test(process.env.VISTA_EDGE_SOURCE_COMMIT || '')) info.edgeSourceCommit = process.env.VISTA_EDGE_SOURCE_COMMIT;
fs.writeFileSync(path.join(root, 'build-info.json'), `${JSON.stringify(info, null, 2)}\n`);
console.log(`build-info.json: ${version} ${info.commit.slice(0, 7)}${dirty ? '+dirty' : ''} ${info.builtAt}`);
