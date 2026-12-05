'use strict';
// Robot Control Station view rules: the LeLab screen appears by itself when the background start finishes, and a guard refusal says how to retry.
const test = require('node:test');
const assert = require('node:assert/strict');
const load = () => import('../renderer/station-state.mjs');
const status = (state, extra = {}) => ({ service: { state, guard: { installed: true, refusals: 0 }, ...extra.service }, armed: false, ...extra.top });

test('P0: a service that became RUNNING while the page was open is attached (it used to stay blank with Start disabled)', async () => {
  const { stationView } = await load();
  assert.equal(stationView(status('STARTING'), false).attach, false);
  assert.match(stationView(status('STARTING'), false).placeholder, /Đang khởi động/);
  assert.equal(stationView(status('RUNNING'), false).attach, true);
  assert.equal(stationView(status('RUNNING'), false).startDisabled, false, 'Start stays usable until the screen is really shown');
  assert.equal(stationView(status('RUNNING'), true).attach, false);
  assert.equal(stationView(status('RUNNING'), true).startDisabled, true);
});

test('a service that stopped or crashed releases the screen and Start is usable again', async () => {
  const { stationView } = await load();
  for (const state of ['STOPPED', 'ERROR']) {
    const view = stationView(status(state), true);
    assert.equal(view.detach, true); assert.equal(view.startDisabled, false); assert.match(view.placeholder, /Khởi động/);
  }
});

test('after a guard refusal the page says torque is off and how to start again; the message goes away once permission is granted again', async () => {
  const { stationView } = await load();
  const failed = status('RUNNING', { service: { guard: { installed: true, refusals: 1, lastRefusal: 'FIRST_STEP_TOO_LARGE' } } });
  const text = stationView(failed, true).recovery;
  assert.match(text, /FIRST_STEP_TOO_LARGE/); assert.match(text, /torque đã tắt/); assert.match(text, /Leader gần đúng tư thế/); assert.match(text, /Cho phép điều khiển motor/); assert.match(text, /Start/);
  assert.equal(stationView({ ...failed, armed: true }, true).recovery, '');
  const range = status('RUNNING', { service: { guard: { installed: true, refusals: 1, lastRefusal: 'OUT_OF_RANGE', detail: "target 99.47 of 'elbow_flex' is outside [-99.38, 99.38]" } } });
  assert.match(stationView(range, true).recovery, /OUT_OF_RANGE.*99\.47.*elbow_flex/);
  assert.equal(stationView(status('RUNNING'), true).recovery, '');
});
