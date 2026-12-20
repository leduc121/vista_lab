'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ModelSync, normalizeSyncModel } = require('../ai-model-sync');

const REV = 'a'.repeat(40), BREV = 'b'.repeat(40), SUM = 'c'.repeat(64);
const row = (over = {}, reg = {}) => ({ id: 'm1', name: 'ACT x', version: 'aaaaaaaa', license: 'Apache-2.0', source: 's', checksumSha256: SUM, physicalAcceptance: 'NOT_ACCEPTED', updatedAt: '2026-12-17T00:00:00Z',
  registry: { type: 'act', huggingFaceId: 'team/act-x', revision: REV, files: ['config.json', 'model.safetensors', 'policy_preprocessor.json'], cameras: ['front', 'wrist'], stateDim: 6, actionDim: 6, origin: 'catalogue', ...reg }, ...over });
const smol = () => row({ id: 'm2', name: 'Smol' }, { type: 'smolvla', huggingFaceId: 'team/smol', backbone: { huggingFaceId: 'HuggingFaceTB/SmolVLM2-500M-Video-Instruct', revision: BREV } });

function fixture({ models = [row()], syncError = null, registry = {}, present = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vista-sync-'));
  fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify(registry));
  const state = { models, syncError, spawns: [], present, reports: [], reportError: null, disk: SUM };
  const auth = { reportModelVerification: async (id, body) => { if (state.reportError) throw new Error(state.reportError); state.reports.push({ id, ...body }); return {}; }, getModelSync: async () => { if (state.syncError) throw new Error(state.syncError); return { organizationId: 'org', models: state.models.map(normalizeSyncModel).filter(Boolean) }; } };
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
    state.spawns.push({ cmd, args, opts });
    setImmediate(() => {
      if (state.importResult) {
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({ type: 'progress', stage: 'Tải checkpoint…' })}\n${JSON.stringify({ type: 'result', model: state.importResult })}\n`));
        if (state.importWrites) fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify({ [state.importResult.repo]: state.importResult }));
      } else child.stdout.emit('data', Buffer.from(`${JSON.stringify({ type: 'error', code: 'REPOSITORY_UNAVAILABLE', message: 'offline' })}\n`));
      child.emit('close', 0);
    });
    return child;
  };
  const logs = [];
  const sync = new ModelSync({ auth, python: '/vla/python', dir: '/vla', home, spawn, log: (e) => logs.push(e), exists: () => state.present, now: () => 1_000_000, robotId: () => state.robotId === undefined ? 'robot-1' : state.robotId, hashFile: async (file, name) => (name ? state.others?.[name] ?? SUM : state.disk) });
  return { sync, state, home, logs };
}
const localRecord = (over = {}) => ({ repo: 'team/act-x', revision: REV, sha256: SUM, path: '/cache/act-x', architecture: 'act', files: { 'model.safetensors': SUM }, ...over });
const code = async (p) => { try { await p; return 'ok'; } catch (e) { return e.message.split(':')[1]; } };

test('normalizeSyncModel accepts a pinned ACT/SmolVLA row and drops anything unpinned, unsafe or unsupported', () => {
  assert.equal(normalizeSyncModel(row()).repo, 'team/act-x');
  assert.equal(normalizeSyncModel(smol()).backbone.revision, BREV);
  for (const bad of [
    row({}, { type: 'evo1' }), row({ checksumSha256: 'x' }), row({}, { revision: 'main' }), row({}, { huggingFaceId: '../etc' }), row({}, { files: ['config.json', 'model.safetensors', '../x.json'] }),
    row({}, { files: ['config.json'] }), row({}, { stateDim: 7 }), row({}, { files: ['config.json', 'model.safetensors', 'run.py'] }),
    row({ id: 'm2' }, { type: 'smolvla', backbone: undefined }), null, 'x', row({}, undefined) && { ...row(), registry: null },
  ]) assert.equal(normalizeSyncModel(bad), null);
});

test('a task declared in the web registry reaches the station with the sync; a bad declaration and an offline sync change nothing', async () => {
  const good = { task: 'Pick a block into the tray', objects: ['red', null], destinations: ['tray'] };
  assert.deepEqual(normalizeSyncModel(row({}, { supportedTasks: [good] })).task, good);
  for (const bad of [[{ ...good, objects: ['Red;'] }], [{ ...good, destinations: ['sink'] }], [{ ...good, task: 'x' }], [{ ...good, objects: [] }], 'x', []]) assert.equal(normalizeSyncModel(row({}, { supportedTasks: bad })).task, null);
  assert.equal(normalizeSyncModel(row()).task, null);                          // importing declares nothing
  const f = fixture({ models: [row({}, { supportedTasks: [good] })] });
  await f.sync.refresh({ force: true });
  const file = path.join(f.home, 'registry-tasks.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8'))['team/act-x'], { ...good, note: 'Declared in the school AI model registry.' });
  f.state.syncError = 'offline';
  await f.sync.refresh({ force: true });
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8'))['team/act-x']);          // the last declaration stays while the server cannot be read
  f.state.syncError = null; f.state.models = [row()];
  await f.sync.refresh({ force: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});             // removed in the registry, removed here
});

test('view: not_downloaded, ready, and a same-commit checkpoint with other bytes is incompatible (never run)', async () => {
  let f = fixture();
  assert.equal((await f.sync.refresh()).models[0].state, 'not_downloaded');
  f = fixture({ registry: { 'team/act-x': localRecord() } });
  assert.equal((await f.sync.refresh()).models[0].state, 'ready');
  f = fixture({ registry: { 'team/act-x': localRecord({ sha256: 'd'.repeat(64) }) } });
  assert.equal((await f.sync.refresh()).models[0].state, 'incompatible');
  f = fixture({ registry: { 'team/act-x': localRecord() }, present: false });
  assert.equal((await f.sync.refresh()).models[0].state, 'not_downloaded');         // record without the file on disk
  f = fixture({ models: [smol()], registry: { 'team/smol': localRecord({ repo: 'team/smol', architecture: 'smolvla' }) } });
  assert.equal((await f.sync.refresh()).models[0].state, 'not_downloaded');         // SmolVLA also needs its backbone
});

test('assertAllowed reads the server fresh: a disabled model, a lost right or an unreachable server stops a new run; only the exact pinned bytes pass', async () => {
  const f = fixture({ registry: { 'team/act-x': localRecord() } });
  assert.equal((await f.sync.assertAllowed('team/act-x')).repo, 'team/act-x');
  f.state.models = [];                                                               // School Admin disabled it since the last sync
  assert.equal(await code(f.sync.assertAllowed('team/act-x')), 'MODEL_NOT_ALLOWED');
  f.state.syncError = 'model_sync_not_authorized';                                   // account lost the permission
  assert.equal(await code(f.sync.assertAllowed('team/act-x')), 'MODEL_SYNC_UNAVAILABLE');
  f.state.syncError = 'model_sync_unavailable';                                      // server down: fail closed
  assert.equal(await code(f.sync.assertAllowed('team/act-x')), 'MODEL_SYNC_UNAVAILABLE');
  const other = fixture();
  assert.equal(await code(other.sync.assertAllowed('team/act-x')), 'MODEL_NOT_READY');
  assert.equal(await code(other.sync.assertAllowed('someone/else')), 'MODEL_NOT_ALLOWED');
});

test('download: never fetches what is already here, runs the importer at the pinned commit without a shell, one at a time', async () => {
  const ready = fixture({ registry: { 'team/act-x': localRecord() } });
  await ready.sync.download('team/act-x');
  assert.equal(ready.state.spawns.length, 0);

  const f = fixture({ models: [smol()] });
  f.state.importResult = { repo: 'team/smol', revision: REV, sha256: SUM, path: '/cache/smol', backbonePath: '/cache/bb', architecture: 'smolvla', files: { 'model.safetensors': SUM } };
  f.state.importWrites = true;
  const first = f.sync.download('team/smol');
  await new Promise((r) => setImmediate(r));
  assert.equal(await code(f.sync.download('team/smol')), 'DOWNLOAD_BUSY');
  assert.equal((await f.sync.refresh()).models[0].state, 'downloading');
  await first;
  const call = f.state.spawns[0];
  assert.equal(call.cmd, '/vla/python');
  assert.deepEqual(call.args.slice(1), ['import', '--repo', 'team/smol', '--revision', REV, '--backbone-revision', BREV]);
  assert.equal(call.opts.shell, undefined);
  assert.ok(!('VISTA_YOLO_WEIGHTS' in call.opts.env));
  assert.equal(f.state.spawns.length, 1);
});

test('download: a checkpoint whose SHA-256 differs from the server pin is removed from the registry and reported, not used', async () => {
  const f = fixture();
  f.state.importResult = { repo: 'team/act-x', revision: REV, sha256: 'd'.repeat(64), path: '/cache/act-x', architecture: 'act', files: { 'model.safetensors': SUM } };
  f.state.importWrites = true;
  assert.equal(await code(f.sync.download('team/act-x')), 'INTEGRITY_MISMATCH');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.home, 'models.json'), 'utf8')), {});
  const view = await f.sync.refresh();
  assert.equal(view.models[0].state, 'error');
  assert.equal(view.models[0].error.code, 'INTEGRITY_MISMATCH');
  assert.ok(f.logs.some((e) => e.event === 'ai_model_download_failed'));
});

test('download: refuses a model the server does not list (no arbitrary repository) and reports a failed importer', async () => {
  const f = fixture();
  assert.equal(await code(f.sync.download('evil/model')), 'MODEL_NOT_ALLOWED');
  assert.equal(f.state.spawns.length, 0);
  assert.equal(await code(f.sync.download('team/act-x')), 'REPOSITORY_UNAVAILABLE');
  const g = fixture({ syncError: 'model_sync_unavailable' });
  assert.equal(await code(g.sync.download('team/act-x')), 'MODEL_SYNC_UNAVAILABLE');
});

test('download verifies the file ON DISK, compares it with the server pin and reports it; checksum, runtime and physical stay three separate facts', async () => {
  const f = fixture();
  f.state.importResult = { repo: 'team/act-x', revision: REV, sha256: SUM, path: '/cache/act-x', architecture: 'act', files: { 'model.safetensors': SUM } };
  f.state.importWrites = true;
  const view = await f.sync.download('team/act-x');
  assert.deepEqual(f.state.reports, [{ id: 'm1', revision: REV, artifactSha256: SUM, robotId: 'robot-1', runtime: 'NOT_TESTED' }]);
  assert.deepEqual({ ...view.models[0].verification, at: undefined }, { checksum: 'VERIFIED', reported: true, reportError: null, at: undefined, runtime: 'NOT_TESTED', physical: 'NOT_VERIFIED' });
});

test('the importer saying "matches" is not trusted: if the bytes on disk hash differently the checkpoint is removed and the mismatch is reported', async () => {
  const f = fixture();
  f.state.importResult = { repo: 'team/act-x', revision: REV, sha256: SUM, path: '/cache/act-x', architecture: 'act', files: { 'model.safetensors': SUM } };
  f.state.importWrites = true;
  f.state.disk = 'e'.repeat(64);
  assert.equal(await code(f.sync.download('team/act-x')), 'INTEGRITY_MISMATCH');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.home, 'models.json'), 'utf8')), {});
  assert.equal(f.state.reports.length, 1);
  assert.equal(f.state.reports[0].artifactSha256, 'e'.repeat(64));
});

test('a checkpoint of another revision than the registered one is refused even when its hash matches', async () => {
  const f = fixture();
  f.state.importResult = { repo: 'team/act-x', revision: BREV, sha256: SUM, path: '/cache/act-x', architecture: 'act', files: { 'model.safetensors': SUM } };
  f.state.importWrites = true;
  assert.equal(await code(f.sync.download('team/act-x')), 'INTEGRITY_MISMATCH');
  assert.equal(f.state.reports.length, 0);          // the existing revision check fires before anything is reported as verified
});

test('when the server cannot be told, the local verdict stands and is shown as not reported; no robot bound means not reported either', async () => {
  const f = fixture({ registry: { 'team/act-x': localRecord() } });
  f.state.reportError = 'model_verification_http_503';
  const view = await f.sync.download('team/act-x');                 // ready but unverified: verify runs and the report fails
  assert.equal(view.models[0].verification.checksum, 'VERIFIED');
  assert.equal(view.models[0].verification.reported, false);
  assert.equal(view.models[0].verification.reportError, 'model_verification_http_503');
  const g = fixture({ registry: { 'team/act-x': localRecord() } });
  g.state.robotId = null;
  assert.equal((await g.sync.verifyLocal('team/act-x')).models[0].verification.reportError, 'no_robot_bound');
});

test('a model that was only synced (metadata) has no verification; a changed pin invalidates an older verdict', async () => {
  const f = fixture({ registry: { 'team/act-x': localRecord() } });
  assert.equal((await f.sync.refresh()).models[0].verification, null);
  await f.sync.verifyLocal('team/act-x');
  assert.equal((await f.sync.refresh()).models[0].verification.checksum, 'VERIFIED');
  f.state.models = [row({ checksumSha256: 'f'.repeat(64) })];
  assert.equal((await f.sync.refresh({ force: true })).models[0].verification, null);
});

test('before every plan and Start the checkpoint on disk is hashed again: a file changed after the download is refused, removed and reported', async () => {
  const f = fixture({ registry: { 'team/act-x': localRecord() } });
  assert.equal((await f.sync.assertAllowed('team/act-x')).repo, 'team/act-x');
  assert.equal(f.state.reports.length, 1);                                           // first check reports the verified verdict once
  assert.equal((await f.sync.assertAllowed('team/act-x')).repo, 'team/act-x');
  assert.equal(f.state.reports.length, 1);                                           // an unchanged, already reported verdict is not sent again at every Start
  f.state.disk = 'f'.repeat(64);                                                     // the bytes were modified on this computer
  assert.equal(await code(f.sync.assertAllowed('team/act-x')), 'INTEGRITY_MISMATCH');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.home, 'models.json'), 'utf8')), {});
  assert.equal(f.state.reports.length, 2);
  assert.equal(f.state.reports[1].artifactSha256, 'f'.repeat(64));
  f.state.disk = SUM;
  assert.equal(await code(f.sync.assertAllowed('team/act-x')), 'MODEL_NOT_READY');   // the record is gone: it has to be downloaded and verified again
});

test('the re-check applies to any model family and any pinned values, and an unreadable file refuses the run', async () => {
  const OTHER_REV = '1'.repeat(40), OTHER_SUM = '2'.repeat(64);
  const f = fixture({ models: [row({ id: 'm7', checksumSha256: OTHER_SUM }, { type: 'smolvla', huggingFaceId: 'other-team/other-model', revision: OTHER_REV, backbone: { huggingFaceId: 'a/b', revision: BREV } })],
    registry: { 'other-team/other-model': { repo: 'other-team/other-model', revision: OTHER_REV, sha256: OTHER_SUM, path: '/cache/o', backbonePath: '/cache/b', architecture: 'smolvla', files: { 'model.safetensors': OTHER_SUM } } } });
  f.state.disk = OTHER_SUM;
  assert.equal((await f.sync.assertAllowed('other-team/other-model')).repo, 'other-team/other-model');
  f.sync.hashFile = async () => { throw new Error('EIO'); };
  f.sync.verifications.clear();
  assert.equal(await code(f.sync.assertAllowed('other-team/other-model')), 'VERIFY_FAILED');
});

test('every file of the download manifest is re-checked before use: a changed pre-processor refuses the run and drops the record', async () => {
  const files = { 'model.safetensors': SUM, 'policy_preprocessor.json': SUM, 'config.json': SUM };
  const f = fixture({ registry: { 'team/act-x': localRecord({ files }) } });
  await f.sync.assertAllowed('team/act-x');
  f.state.others = { 'policy_preprocessor.json': 'e'.repeat(64) };
  assert.equal(await code(f.sync.assertAllowed('team/act-x')), 'INTEGRITY_MISMATCH');
  assert.equal(f.state.reports.at(-1).artifactSha256, SUM);                                  // the checkpoint itself is unchanged and reported as it is
  assert.equal(await code(f.sync.assertAllowed('team/act-x')), 'MODEL_NOT_READY');
});

test('a record from an older download has no manifest: it has to be prepared again before it can be used', async () => {
  const f = fixture({ registry: { 'team/act-x': localRecord({ files: undefined }) } });
  assert.equal((await f.sync.refresh({ force: true })).models[0].state, 'not_downloaded');
  assert.equal(await code(f.sync.assertAllowed('team/act-x')), 'MODEL_NOT_READY');
});

test('download shows the importer\'s real byte counts, no total means no percentage, and a cancel leaves nothing ready and no error state', async () => {
  const f = fixture();
  let child;
  f.sync.spawn = () => {
    child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => setImmediate(() => child.emit('close', null));
    return child;
  };
  const running = f.sync.download('team/act-x');
  while (!child) await new Promise((r) => setImmediate(r));
  const say = (m) => child.stdout.emit('data', Buffer.from(`${JSON.stringify(m)}\n`));
  say({ type: 'progress', phase: 'download', stage: 'Tải checkpoint…', downloaded: 120, total: 206 });
  assert.deepEqual(f.sync.view().models[0].download, { phase: 'download', downloaded: 120, total: 206, cancellable: true });
  say({ type: 'progress', phase: 'download', stage: 'Tải checkpoint…', downloaded: 5, total: null });
  assert.equal(f.sync.view().models[0].download.downloaded, null);
  assert.equal(await code(f.sync.download('team/act-x')), 'DOWNLOAD_BUSY');
  assert.equal(f.sync.cancel(), true);
  assert.equal(await code(running), 'CANCELLED');
  assert.equal(f.sync.view().models[0].state, 'not_downloaded');
});
