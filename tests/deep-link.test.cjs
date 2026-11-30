const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const load = () => {
  try { return require('../deep-link'); } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return {};
  }
};

const id = '7fef64a0-04be-44fb-9fa2-c42cf949f865';

test('accepts only a single assignment UUID in the vista-lab protocol', () => {
  const { parseDeepLink } = load();
  assert.equal(typeof parseDeepLink, 'function');
  assert.deepEqual(parseDeepLink(`vista-lab://assignment/${id}`), { assignmentId: id });
  for (const uri of [
    `vista-lab://assignment/${id}/extra`, `vista-lab://assignment/${id}?token=secret`,
    `vista-lab://assignment/${id}#fragment`, 'vista-lab://assignment/../../etc/passwd',
    'vista-lab://experiment/' + id, 'https://assignment/' + id,
    'vista-lab://assignment/%2e%2e', 'vista-lab://assignment/not-a-uuid',
    `vista-lab://assignment/${id}@evil.test`, 'vista-lab://assignment/' + id + '\n'
  ]) assert.equal(parseDeepLink(uri), null, uri);
});

test('pending navigation keeps one target until authorized navigation consumes it', () => {
  const { createPendingNavigation } = load();
  assert.equal(typeof createPendingNavigation, 'function');
  const pending = createPendingNavigation();
  assert.equal(pending.offer(`vista-lab://assignment/${id}`), true);
  assert.equal(pending.offer(`vista-lab://assignment/${id}`), false);
  assert.deepEqual(pending.peek(), { assignmentId: id });
  assert.equal(pending.offer('vista-lab://assignment/../../bad'), false);
  assert.deepEqual(pending.peek(), { assignmentId: id });
  pending.consume(id);
  assert.equal(pending.peek(), null);
});

test('active simulation, recording, or teleoperation blocks lab switching', () => {
  const { isDeepLinkBusy } = load();
  assert.equal(typeof isDeepLinkBusy, 'function');
  assert.equal(isDeepLinkBusy({ simulation: false, recording: false, teleoperation: {} }), false);
  assert.equal(isDeepLinkBusy({ simulation: true, recording: false, teleoperation: {} }), true);
  assert.equal(isDeepLinkBusy({ simulation: false, recording: true, teleoperation: {} }), true);
  assert.equal(isDeepLinkBusy({ simulation: false, recording: false, teleoperation: { 'pair-a': { enabled: true } } }), true);
  assert.equal(isDeepLinkBusy({ simulation: false, recording: false, teleoperation: { 'pair-a': { deadmanHeld: true } } }), true);
});

test('packaged Desktop declares the URI handler and single-instance lifecycle', () => {
  const root = path.join(__dirname, '..');
  const manifest = require('../package.json');
  assert.ok(manifest.build.protocols.some((item) => item.schemes.includes('vista-lab')));
  assert.ok(manifest.build.files.includes('deep-link.js'));
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /requestSingleInstanceLock\(\)/);
  assert.match(main, /app\.on\('second-instance'/);
  assert.match(main, /app\.on\('open-url'/);
  assert.match(main, /registerHandle\('deep-link:busy'/);
  const installer = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
  assert.match(installer, /APP_PROTOCOL_ENABLED=0/);
  assert.match(installer, /MimeType=x-scheme-handler\/vista-lab/);
  assert.match(installer, /xdg-mime default vista-lab-station\.desktop x-scheme-handler\/vista-lab/);
});
