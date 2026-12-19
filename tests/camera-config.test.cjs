'use strict';
// The shared camera configuration (Head / Wrist): saved choice, stable identity, never swapped for another camera. No DOM, no hardware.
const test = require('node:test');
const assert = require('node:assert/strict');

let cfg;
const memory = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), raw: m }; };
const dev = (deviceId, label) => ({ deviceId, label, kind: 'videoinput' });
test.before(async () => { cfg = await import('../renderer/camera-config.mjs'); });

test('a label gives a name and a USB id; a label without one is kept whole', () => {
  assert.deepEqual(cfg.parseLabel('Acme Cam 3 (ABCD:0123)'), { name: 'Acme Cam 3', vidpid: 'abcd:0123' });
  assert.deepEqual(cfg.parseLabel('Integrated thing'), { name: 'Integrated thing', vidpid: '' });
  assert.equal(cfg.describe(cfg.parseLabel('Acme Cam 3 (abcd:0123)')), 'Acme Cam 3 · abcd:0123');
});

test('the choice is saved and restored; garbage in storage is ignored', () => {
  const s = memory();
  const c = cfg.load(s);
  assert.deepEqual([c.head, c.wrist], [null, null]);
  c.head = cfg.selectionOf(dev('id1', 'Cam A (1111:2222)')); c.wrist = null;
  cfg.setExposure(c, c.head, 4000);
  cfg.save(s, c);
  const again = cfg.load(s);
  assert.equal(again.head.deviceId, 'id1'); assert.equal(again.wrist, null); assert.equal(cfg.exposureFor(again, again.head), 4000);
  s.setItem(cfg.CONFIG_KEY, '{nonsense'); assert.equal(cfg.load(s).head, null);
  s.setItem(cfg.CONFIG_KEY, JSON.stringify({ head: { name: 'x'.repeat(500), vidpid: '<script>' }, exposure: { a: -3, b: 'x', c: 50 } }));
  const odd = cfg.load(s); assert.equal(odd.head.name.length, 120); assert.equal(odd.head.vidpid, ''); assert.deepEqual(odd.exposure, { c: 50 });
});

test('the same device id is the camera; a changed id is followed only when exactly one device has that name and USB id; order never matters', () => {
  const a = cfg.selectionOf(dev('id1', 'Cam A (1111:2222)'));
  const list = [dev('x9', 'Cam B (3333:4444)'), dev('id1', 'Cam A (1111:2222)')];
  assert.equal(cfg.resolve(a, list).device.deviceId, 'id1');
  assert.equal(cfg.resolve(a, [...list].reverse()).device.deviceId, 'id1');                       // another order of /dev/video*
  assert.equal(cfg.resolve({ ...a, deviceId: 'old' }, list).device.deviceId, 'id1');              // renewed id, one match
  assert.equal(cfg.resolve({ ...a, deviceId: 'old' }, [...list, dev('id7', 'Cam A (1111:2222)')]).status, 'ambiguous');   // two identical models: never guessed
  assert.equal(cfg.resolve(a, [dev('x9', 'Cam B (3333:4444)')]).status, 'missing');               // unplugged: the other camera is NOT taken instead
  assert.equal(cfg.resolve(null, list).status, 'none');
});

test('exposure is kept per camera, not shared', () => {
  const c = cfg.load(memory());
  const a = cfg.selectionOf(dev('1', 'Cam A (1111:2222)')), b = cfg.selectionOf(dev('2', 'Cam B (3333:4444)'));
  cfg.setExposure(c, a, 4000); cfg.setExposure(c, b, 120);
  assert.equal(cfg.exposureFor(c, a), 4000); assert.equal(cfg.exposureFor(c, b), 120);
  cfg.setExposure(c, a, 0); assert.equal(cfg.exposureFor(c, a), null);                            // empty = the camera's own automatic exposure
});

test('slots map to a role: Wrist is the wrist camera, every other slot the Head camera', () => {
  assert.deepEqual(['top', 'front', 'wrist', 'handeye'].map(cfg.roleOf), ['head', 'head', 'wrist', 'wrist']);
});

test('settings of the previous version are carried over once: the Head camera of the saved calibration and the exposure per label', () => {
  const s = memory();
  s.setItem('vista.ai.camera.v1', JSON.stringify({ 'Cam A (1111:2222)': { exposureTime: 4000 } }));
  s.setItem('vista.ai.setup.v1', JSON.stringify({ calibrationCamera: 'Cam A (1111:2222)' }));
  const c = cfg.load(s);
  assert.equal(c.head.name, 'Cam A'); assert.equal(cfg.exposureFor(c, c.head), 4000); assert.equal(c.wrist, null);
  assert.equal(cfg.resolve(c.head, [dev('q', 'Cam A (1111:2222)')]).status, 'ok');
});

test('Devices & Station line: what is chosen, and what is gone', () => {
  const c = cfg.load(memory());
  assert.equal(cfg.summary(c), 'Head: chưa chọn · Wrist: không sử dụng');
  c.head = cfg.selectionOf(dev('1', 'Cam A (1111:2222)'));
  assert.match(cfg.summary(c), /^Head: Cam A · 1111:2222 · Wrist: không sử dụng$/);
  assert.match(cfg.summary(c, []), /đã ngắt/);
});
