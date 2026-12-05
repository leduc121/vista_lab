'use strict';
// The .deb grants user namespaces to this one binary (Chromium sandbox stays on) and removes that grant when the package is removed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');   // Windows checkouts use CRLF

test('post-install writes a userns-only profile for the application binary and never disables a protection', () => {
  const script = read('packaging/linux/after-install.tpl');
  assert.match(script, /profile \$\{executable\} "\/opt\/\$\{sanitizedProductName\}\/\$\{executable\}" flags=\(unconfined\) \{\n  userns,/);
  assert.doesNotMatch(script, /no-sandbox|apparmor_restrict_unprivileged_userns|aa-disable|systemctl (stop|disable)/);
  assert.match(read('packaging/linux/after-remove.tpl'), /remove\|purge\)[\s\S]*rm -f \/etc\/apparmor\.d\/\$\{executable\}/);
});

test('the build wires the scripts, ships every module main.js needs, and has an icon', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.build.deb.afterInstall, 'packaging/linux/after-install.tpl');
  assert.equal(pkg.build.deb.afterRemove, 'packaging/linux/after-remove.tpl');
  for (const match of read('main.js').matchAll(/require\('\.\/([\w-]+)'\)/g)) assert.ok(pkg.build.files.includes(`${match[1]}.js`), `${match[1]}.js is not packaged`);
  assert.ok(fs.existsSync(path.join(root, pkg.build.linux.icon)));
});
