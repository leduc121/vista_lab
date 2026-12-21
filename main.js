const { app, BrowserWindow, WebContentsView, dialog, ipcMain, safeStorage, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const https = require('node:https');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { Readable } = require('node:stream');
const { createClient } = require('./api');
const { secureStorageAvailable: storageAvailable } = require('./session-security');
const { RememberedSession } = require('./remembered-session');
const { isTrustedMainFrame, validateTwinWsUrl, validateEvidenceDownloadUrl } = require('./ipc-security');
const { fromEnvironment: programExecutionFromEnvironment } = require('./program-execution');
const { StationReadiness, stationFingerprint } = require('./station-readiness');
const { mapSource } = require('./source-map');
const { VlaDemo } = require('./vla-demo');
const { AiTask } = require('./ai-task');
const { ModelSync } = require('./ai-model-sync');
const { EdgeRobotRuntime } = require('./robot-runtime');
const { EdgeSupervisor } = require('./edge-supervisor');
const { DeviceProvisioning } = require('./device-provisioning');
const { RecordingManager } = require('./recording-manager');
const { assertMayConnect, connectivityFacts } = require('./iot-policy');
const { PolicyActionRecorder } = require('./policy-action-recorder');
const { LeLabService } = require('./lelab-service');
const { RobotControlStation } = require('./lelab-station');
const { loadPairConfig, pinCalibration } = require('./lelab-policy');
const onboarding = require('./so101-onboarding');
const { OperatorAuth } = require('./operator-auth');
const { poseStore } = require('./pose-store');
const { StationApi } = require('./station-api');
const { StationBinding } = require('./station-binding');
const { registerRobotSetup, stationBusyReason } = require('./robot-setup');
const { SimWorker, installedPaths } = require('./sim-worker');
const { createAssignmentDeepLinkQueue } = require('./assignment-deep-link');
const { loadBuildInfo, windowTitle } = require('./build-info');
const buildInfo = loadBuildInfo(__dirname, require('./package.json').version);
const { readEnvironmentConfig, withEnvironmentConfig } = require('./environment-config');

const defaults = {
  mock: process.env.VISTA_DESKTOP_DEMO === '1',
  // Physical output is intentionally unavailable in Phase 1. Keep these
  // explicit in the main process so UI labels cannot enable hardware.
  fakeRobot: true,
  hardwareEnabled: false,
  // Operators must choose an environment explicitly. An unset release must
  // never silently connect a student to Production.
  educationApi: process.env.VISTA_EDUCATION_API || '',
  deviceProvisioningEnabled: process.env.VISTA_DEVICE_PROVISIONING_ENABLED === 'true',
  iot: { endpoint: 'am09ew70geib4-ats.iot.ap-southeast-1.amazonaws.com', port: 8883,
    thingName: 'vista-demo-f1c066c4-b5f2-45c4-b933-f034f3824dd9', robotId: 'f1c066c4-b5f2-45c4-b933-f034f3824dd9',
    topicPrefix: 'vista/demo/robots', caPath: '', certificatePath: '', privateKeyPath: '', enabled: false },
  supabaseUrl: process.env.VISTA_SUPABASE_URL || '',
  supabaseAnonKey: process.env.VISTA_SUPABASE_ANON_KEY || '',
  twinWsUrl: '',
  deviceMappings: {},
  rememberedUsername: ''
};
const configPath = () => path.join(app.getPath('userData'), 'config.json');
const sessionPath = () => path.join(app.getPath('userData'), 'session.enc');
const draftsDir = () => path.join(app.getPath('userData'), 'drafts');
const normalizeDeviceMappings = (source) => {
  const slots = ['leader-a', 'follower-a', 'leader-b', 'follower-b'];
  const result = {};
  if (!source || typeof source !== 'object' || Array.isArray(source)) return result;
  for (const slot of slots) {
    const item = source[slot];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const port = typeof item.port === 'string' && item.port.length <= 256 ? item.port : '';
    const deviceId = typeof item.deviceId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(item.deviceId) ? item.deviceId : '';
    result[slot] = { port, deviceId };
  }
  return result;
};
const loadConfig = () => {
  let twinWsUrl = '';
  let twinWsConfigurationError = '';
  const envUrl = process.env.VISTA_TWIN_WS_URL;
  if (envUrl) {
    try { twinWsUrl = validateTwinWsUrl(envUrl); }
    catch (error) { twinWsConfigurationError = error.message; }
  }
  try {
    const saved = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    let savedTwinWsUrl = '';
    try { savedTwinWsUrl = validateTwinWsUrl(saved.twinWsUrl); } catch {}
    const iot = { ...defaults.iot, ...(saved.iot && typeof saved.iot === 'object' ? saved.iot : {}) };
    iot.enabled = false;
    return { ...defaults, iot, rememberedUsername: typeof saved.rememberedUsername === 'string' ? saved.rememberedUsername.slice(0, 80) : '', deviceMappings: normalizeDeviceMappings(saved.deviceMappings), twinWsUrl: envUrl ? twinWsUrl : savedTwinWsUrl, twinWsConfigurationError, mujocoModelPath: typeof saved.mujocoModelPath === 'string' ? saved.mujocoModelPath : '', runtimeProfile: saved.runtimeProfile === 'robotics' ? 'robotics' : 'simulation', roboticsPython: typeof saved.roboticsPython === 'string' ? saved.roboticsPython : '', roboticsSource: typeof saved.roboticsSource === 'string' ? saved.roboticsSource : '', mock: defaults.mock };
  } catch { return { ...defaults, twinWsUrl, twinWsConfigurationError }; }
};

let config;
let client;
let mainWindow;
// Chromium only picks a keyring on desktops it recognises (not Hyprland, Sway, …): ask for the Secret Service there. Without one it stays
// "basic_text", which this app refuses to use. KDE keeps its own detection (kwallet).
if (process.platform === 'linux' && !app.commandLine.hasSwitch('password-store') && !/kde/i.test(process.env.XDG_CURRENT_DESKTOP || '')) app.commandLine.appendSwitch('password-store', 'gnome-libsecret');
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();
const assignmentDeepLinks = createAssignmentDeepLinkQueue((assignmentId) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('assignment:open', assignmentId);
});
const focusMainWindow = () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
};
app.on('second-instance', (_event, commandLine = []) => {
  focusMainWindow();
  for (const argument of commandLine) assignmentDeepLinks.enqueue(argument);
});
app.on('open-url', (event, url) => {
  event.preventDefault();
  assignmentDeepLinks.enqueue(url);
  focusMainWindow();
});
for (const argument of process.argv) assignmentDeepLinks.enqueue(argument);
let robotStation;
let simWorker;
let setupApi;
let activeDraftOwner = null;
// MQTT connectivity is OFF at every start. It is switched on only by an explicit local confirmation (IPC iot:runtime-connect), only when the
// operator launched the app with VISTA_IOT_ENABLED=true, and it is never saved to disk. It does not arm, enable torque or authorize motion.
let iotOptIn = false;
const edgeRuntime = new EdgeRobotRuntime();
let edgeSupervisor;
let deviceProvisioning;
let policyActionRecorder;

// Work around Chromium GPU-process startup failures on affected Linux hosts.
// This is an operator opt-in; it does not disable Electron's sandbox or
// change renderer isolation/web security settings.
if (process.platform === 'linux' && process.env.VISTA_ELECTRON_DISABLE_GPU === '1') {
  app.disableHardwareAcceleration();
}

function registerHandle(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isTrustedMainFrame(event, mainWindow, path.join(__dirname, 'renderer', 'index.html'))) throw new Error('Untrusted renderer.');
    return handler(...args);
  });
}

if (process.env.NODE_ENV === 'test' && process.env.VISTA_DESKTOP_TEST_USER_DATA) {
  app.setPath('userData', path.resolve(process.env.VISTA_DESKTOP_TEST_USER_DATA));
}

function persistSession(session) {
  if (!session || !secureStorageAvailable()) return false;
  const encrypted = safeStorage.encryptString(JSON.stringify(session));
  fs.writeFileSync(sessionPath(), encrypted, { mode: 0o600 });
  return true;
}

function clearPersistedSession() {
  try { fs.rmSync(sessionPath(), { force: true }); } catch {}
}

function readPersistedSession() {
  if (!secureStorageAvailable()) { clearPersistedSession(); return null; }
  try {
    const encrypted = fs.readFileSync(sessionPath());
    return JSON.parse(safeStorage.decryptString(encrypted));
  } catch { clearPersistedSession(); return null; }
}

function secureStorageAvailable() {
  return storageAvailable(safeStorage);
}

function apiError(error) {
  return { ok: false, error: error instanceof Error ? error.message : 'Request failed', code: error?.code, status: error?.status };
}

const twinMeshFiles = new Set([
  'base_motor_holder_so101_v1.stl', 'base_so101_v2.stl', 'sts3215_03a_v1.stl',
  'waveshare_mounting_plate_so101_v2.stl', 'motor_holder_so101_base_v1.stl',
  'rotation_pitch_so101_v1.stl', 'upper_arm_so101_v1.stl', 'under_arm_so101_v1.stl',
  'motor_holder_so101_wrist_v1.stl', 'sts3215_03a_no_horn_v1.stl',
  'wrist_roll_pitch_so101_v2.stl', 'wrist_roll_follower_so101_v1.stl',
  'moving_jaw_so101_v1.stl'
]);

function safeId(value) {
  const id = String(value || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) && !(config?.mock && /^demo-[0-9]$/.test(id))) throw new Error('Invalid draft key.');
  return id;
}

function draftPath(attemptId) {
  if (!activeDraftOwner || (!config.mock && !client.getSession?.())) throw new Error('Sign in before accessing local drafts.');
  return path.join(draftsDir(), activeDraftOwner, `${safeId(attemptId)}.json`);
}

function rememberDraftOwner(profile) {
  const identity = profile?.id || (config.mock && profile?.studentCode);
  activeDraftOwner = identity ? crypto.createHash('sha256').update(String(identity)).digest('hex') : null;
}

app.whenReady().then(() => {
  if (!hasSingleInstanceLock) return;
  if (process.defaultApp && process.argv[1]) app.setAsDefaultProtocolClient('vista-lab', process.execPath, [path.resolve(process.argv[1])]);
  else app.setAsDefaultProtocolClient('vista-lab');
  config = withEnvironmentConfig(loadConfig(), readEnvironmentConfig(app.getPath('userData')));
  client = createClient(config);
  edgeSupervisor = new EdgeSupervisor({ app, logPath: path.join(app.getPath('userData'), 'logs', 'edge-runtime.jsonl'), modelPath: config.mujocoModelPath,
    runtimeProfile: config.runtimeProfile, roboticsPython: config.roboticsPython, roboticsSource: config.roboticsSource,
    physicalProfilePath: path.join(app.getPath('userData'), 'physical-profile.json') });
  deviceProvisioning = new DeviceProvisioning({ safeStorage, storageDir: path.join(app.getPath('userData'), 'device-identity') });
  const recordings = new RecordingManager(path.join(app.getPath('userData'), 'recordings'));
  let recordingTimer = null;
  let recordingGeneration = 0;
  // The renderer can still open when a packaged runtime is absent; setup will report BLOCKED.
  edgeSupervisor.start();

  registerHandle('cfg:get', () => ({
    build: buildInfo,
    mock: config.mock,
    fakeRobot: true,
    hardwareEnabled: false,
    deviceMappings: config.deviceMappings,
    educationApi: config.educationApi,
    deviceProvisioningEnabled: config.deviceProvisioningEnabled,
    iot: { endpoint: config.iot.endpoint, port: config.iot.port, thingName: config.iot.thingName, robotId: config.iot.robotId, topicPrefix: config.iot.topicPrefix, enabled: iotOptIn },
    twinWsUrl: config.twinWsUrl,
    twinWsConfigurationError: config.twinWsConfigurationError,
    twinWsManagedByEnvironment: Boolean(process.env.VISTA_TWIN_WS_URL),
    rememberedUsername: config.rememberedUsername,
    persistentSession: secureStorageAvailable(),
    runtimeProfile: edgeSupervisor.runtimeProfile,
    roboticsPython: config.roboticsPython ? path.basename(config.roboticsPython) : '',
    roboticsSource: config.roboticsSource ? path.basename(config.roboticsSource) : ''
  }));
  registerHandle('edge:status', () => edgeRuntime.status());
  const requireLocalSession = () => {
    if (!operatorAuth?.isAuthorized?.()) throw new Error('operator_required');
  };
  // D4: every channel that can arm, move or reconfigure the physical robot needs a CURRENTLY verified Operator (robot.control in an active membership of the pinned
  // school, staff role only), re-asked from the Education API at the moment of the call. A Student session - or Demo mode - is never enough. Fail closed.
  // Deliberately open (SEC-1: NO session of any kind, not even a local/Student one, and no Operator token that could expire): edge:safety-estop, edge:physical-disarm, edge:disconnect,
  // edge:calibration-stop, edge:teleop-disable/estop/disconnect, program:stop, lelab:disarm/stop/hide. Each only releases, disables, disconnects or latches the E-stop; none can connect, arm, start or move.
  const requireOperator = () => operatorAuth.assertAuthorized();
  const policyDisabled = () => { throw new Error('VLA model runtime is disabled in Operator Desktop; model integration required.'); };
  registerHandle('policy:list', policyDisabled);
  registerHandle('policy:inspect', policyDisabled);
  registerHandle('policy:import', policyDisabled);
  registerHandle('policy:load', policyDisabled);
  registerHandle('policy:unload', policyDisabled);
  registerHandle('policy:stop', policyDisabled);
  policyActionRecorder = new PolicyActionRecorder(app.getPath('userData'));
  registerHandle('policy:run', policyDisabled);
  const stopFakeTeleoperation = () => {
    for (const pairId of ['pair-a', 'pair-b']) void edgeSupervisor.request('teleop_disconnect', { pairId }).catch(() => {});
  };
  registerHandle('edge:diagnostics', async () => { requireLocalSession(); return edgeSupervisor.diagnostics(); });
  registerHandle('runtime:select-python', async () => {
    await requireOperator();   // DSK-1: it chooses the executable the robotics runtime is launched with
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], title: 'Select isolated Python 3.12 robotics environment executable' });
    if (!result.canceled && result.filePaths?.[0]) config.roboticsPython = result.filePaths[0];
    return { roboticsPython: config.roboticsPython };
  });
  registerHandle('runtime:select-source', async () => {
    await requireOperator();
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'], title: 'Select VISTA Edge source root (contains edge/runtime.py)' });
    if (!result.canceled && result.filePaths?.[0]) config.roboticsSource = result.filePaths[0];
    return { roboticsSource: config.roboticsSource };
  });
  registerHandle('runtime:profile', async (profile) => {
    await requireOperator();   // DSK-1: switching to the robotics profile loads the hardware-capable runtime (an Operator has no Student session, so this replaces the local-session check)
    if (!['simulation', 'robotics'].includes(profile)) throw new Error('Choose simulation or robotics runtime profile.');
    const runtimeCheck = await edgeSupervisor.diagnostics();
    if (Object.values(runtimeCheck.status?.arms || {}).some((arm) => arm?.connected) || runtimeCheck.status?.safety?.state === 'EXECUTING') throw new Error('Runtime profile cannot change while an arm is connected or execution is active. Disconnect and stop first.');
    if (profile === 'robotics') {
      const python = config.roboticsPython;
      const source = config.roboticsSource || (!app.isPackaged ? __dirname : '');
      if (!python || !fs.existsSync(python) || !source || !fs.existsSync(path.join(source, 'edge', 'runtime.py'))) throw new Error('Select a valid isolated Python and VISTA Edge source tree first.');
      const run = promisify(execFile);
      try {
        const probe = await run(python, ['-c', "import sys, json, torch, numpy, lerobot, mujoco, serial; from lerobot.robots.so_follower import SO101Follower; from lerobot.teleoperators.so_leader import SO101Leader; print(json.dumps({'python': list(sys.version_info[:3]), 'torch': torch.__version__, 'cuda': torch.version.cuda, 'lerobot': lerobot.__version__, 'numpy': numpy.__version__, 'mujoco': mujoco.__version__, 'cudaAvailable': torch.cuda.is_available()}))"], { timeout: 30000, windowsHide: true, maxBuffer: 20000 });
        const environment = JSON.parse(probe.stdout.trim().split(/\r?\n/).at(-1));
        if (environment.python[0] !== 3 || environment.python[1] !== 12 || environment.torch !== '2.7.1+cpu' || environment.cuda !== null || environment.cudaAvailable || environment.lerobot !== '0.6.1' || environment.numpy !== '2.2.6' || environment.mujoco !== '3.17.0') {
          throw new Error(`Expected Python 3.12, Torch 2.7.1 CPU, LeRobot 0.6.1, NumPy 2.2.6 and MuJoCo 3.17.0; found ${JSON.stringify(environment)}.`);
        }
      } catch (error) { throw new Error(`Robotics environment validation failed: ${error.message}`); }
      config.roboticsPython = python; config.roboticsSource = source;
    }
    await edgeSupervisor.stop();
    iotOptIn = false; // the Edge process (and its MQTT session) is gone: connectivity must be re-enabled explicitly
    edgeSupervisor.runtimeProfile = profile;
    edgeSupervisor.roboticsPython = config.roboticsPython;
    edgeSupervisor.roboticsSource = config.roboticsSource;
    config.runtimeProfile = profile;
    fs.mkdirSync(path.dirname(configPath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(configPath(), JSON.stringify({ rememberedUsername: config.rememberedUsername, deviceMappings: config.deviceMappings, twinWsUrl: config.twinWsUrl, mujocoModelPath: config.mujocoModelPath || '', iot: config.iot, runtimeProfile: config.runtimeProfile, roboticsPython: config.roboticsPython, roboticsSource: config.roboticsSource }), { mode: 0o600 });
    fs.chmodSync(configPath(), 0o600);
    if (!edgeSupervisor.start()) throw new Error(edgeSupervisor.startError || 'Selected runtime profile failed to start.');
    return await edgeSupervisor.diagnostics();
  });
  registerHandle('recording:list', () => { requireLocalSession(); return recordings.list(); });
  registerHandle('recording:get', (episodeId) => { requireLocalSession(); return recordings.get(episodeId); });
  registerHandle('recording:start', async ({ experimentId, slot } = {}) => {
    requireLocalSession();
    if (!['leader-a','follower-a','leader-b','follower-b'].includes(slot)) throw new Error('Select a connected SO-101 arm.');
    if (!/^[0-9a-f-]{36}$/i.test(String(experimentId || ''))) throw new Error('Select a valid experiment.');
    const experiment = await client.experimentStatus(experimentId);
    if ((experiment?.id || experiment?.experiment_id) !== experimentId) throw new Error('Education API did not confirm the selected experiment identity.');
    const declaredPhysical = /physical|real_robot/i.test(String(experiment.execution_mode || experiment.executionMode || ''));
    const physicalRun = declaredPhysical ? await client.physicalStatus(experimentId).catch((error) => {
      if (error?.status === 404) return null;
      throw error;
    }) : null;
    const robotId = experiment?.robot_id || experiment?.robotId;
    if (!robotId) throw new Error('Experiment has no robot identity; recording cannot be scoped safely.');
    const diag = await edgeSupervisor.diagnostics(); const arm = diag.status?.arms?.[slot];
    if (!arm?.connected || !arm.deviceId) throw new Error('Selected arm is not connected with a verified device identity.');
    if (recordings.active) throw new Error('Another episode is recording.');
    const context = experiment.context && typeof experiment.context === 'object' ? experiment.context : {};
    const output = experiment.output_snapshot && typeof experiment.output_snapshot === 'object' ? experiment.output_snapshot : {};
    const command = output.iot && typeof output.iot === 'object' ? output.iot : {};
    const physicalCommand = physicalRun?.command && typeof physicalRun.command === 'object' ? physicalRun.command : {};
    const result = recordings.start({ experimentId, robotId, slot, deviceId: arm.deviceId, calibrated: arm.calibrated === true,
      attemptId: experiment.attempt_id || experiment.attemptId || context.attemptId,
      labSessionId: context.labSessionId,
      programVersionId: experiment.program_version_id || experiment.programVersionId || context.programVersionId,
      submissionId: experiment.submission_id || experiment.submissionId || context.submissionId,
      commandId: experiment.command_id || experiment.commandId || command.commandId || physicalRun?.commandId || physicalCommand.commandId,
      runId: experiment.run_id || experiment.runId || output.runId || physicalRun?.runId,
      runtimeKind: /PHYSICAL/i.test(arm.mode || '') ? 'PHYSICAL_ROBOT' : /MOCK/i.test(arm.mode || '') ? 'MOCK_RUNTIME' : /SIMULATION/i.test(arm.mode || '') ? 'SIMULATION' : 'UNVERIFIED_RUNTIME' });
    const generation = ++recordingGeneration;
    const sampleOnce = async () => {
      if (generation !== recordingGeneration) return;
      if (!recordings.active) { recordingTimer = null; return; }
      try {
        const role = slot.startsWith('leader-') ? 'leader' : 'follower';
        const sample = await edgeSupervisor.request('joint_state', { role, slot }, 3000);
        if (!recordings.active || generation !== recordingGeneration) return;
        recordings.append(sample);
      }
      catch (error) {
        if (generation !== recordingGeneration) return;
        recordingGeneration++;
        const interrupted = recordings.stop('INTERRUPTED'); recordingTimer = null;
        if (interrupted && !mainWindow?.isDestroyed()) mainWindow.webContents.send('recording:ended', { episodeId: interrupted.episodeId, status: 'INTERRUPTED', error: String(error.message).slice(0, 240) });
        return;
      }
      if (recordings.active) recordingTimer = setTimeout(sampleOnce, 50); else recordingTimer = null;
    };
    recordingTimer = setTimeout(sampleOnce, 0);
    return result;
  });
  registerHandle('recording:stop', () => { recordingGeneration++; if (recordingTimer) clearTimeout(recordingTimer); recordingTimer = null; return recordings.stop(); });
  registerHandle('recording:cancel', () => { recordingGeneration++; if (recordingTimer) clearTimeout(recordingTimer); recordingTimer = null; return recordings.cancel(); });
  const postPresigned = (target, fields, filename, fileSize, contentType, onProgress) => new Promise((resolve, reject) => {
    const url = new URL(target); if (url.protocol !== 'https:') return reject(new Error('Presigned upload must use HTTPS.'));
    const boundary = `----VISTA${crypto.randomBytes(18).toString('hex')}`;
    const chunks = []; for (const [key, value] of Object.entries(fields || {})) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${String(value)}\r\n`));
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${path.basename(filename)}"\r\nContent-Type: ${contentType}\r\n\r\n`));
    const end = Buffer.from(`\r\n--${boundary}--\r\n`); const total = chunks.reduce((n, b) => n + b.length, 0) + fileSize + end.length;
    const req = https.request(url, { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': total } }, (res) => { res.resume(); res.on('end', () => res.statusCode >= 200 && res.statusCode < 300 ? resolve() : reject(new Error(`Presigned upload returned HTTP ${res.statusCode}.`))); });
    req.on('error', reject); let sent = 0; const write = (buf) => { sent += buf.length; req.write(buf); onProgress?.(Math.min(99, Math.floor(sent * 100 / total))); };
    (async () => { try { for (const chunk of chunks) write(chunk); for await (const chunk of fs.createReadStream(filename)) write(chunk); write(end); req.end(); } catch (e) { req.destroy(e); } })();
  });
  registerHandle('recording:upload', async (episodeId) => {
    requireLocalSession(); if (config.mock) throw new Error('Evidence upload is disabled for Demo sessions.');
    const local = recordings.metadata(episodeId); const m = local.manifest;
    if (!m.endedAtMs || !['LOCAL_RECORDED','FAILED'].includes(m.status)) throw new Error('Only a stopped, non-interrupted local episode can be uploaded.');
    if (m.declaredRuntimeKind !== 'PHYSICAL_ROBOT' || !String(m.slot).startsWith('follower-')) throw new Error('The recording upload contract accepts only measured follower frames from owner-authorized real_robot experiments.');
    const integrity = recordings.verify(episodeId);
    if (integrity.integrity !== 'VERIFIED') throw new Error('Recording checksum is missing or does not match its sealed manifest.');
    const dir = recordings.directory(episodeId); const artifactPath = path.join(dir, 'trajectory.ndjson'); const fileSize = integrity.bytes;
    if (fileSize < 1 || fileSize > 256 * 1024 * 1024) throw new Error('Recording exceeds the per-file upload limit.');
    const file = { name: 'trajectory.ndjson', sizeBytes: fileSize, sha256: integrity.sha256, contentType: 'application/x-ndjson', artifactType: 'trajectory' };
    const auth = await client.requestRecordingUpload(m.experimentId, { episodeId: m.episodeId, files: [file] });
    if (auth.episodeId !== m.episodeId || auth.robotId !== m.robotId || auth.schema !== 'vista.robot.recording.v1' || !Array.isArray(auth.uploads) || !auth.manifest || auth.manifest.uploadLast !== true) throw new Error('Education API returned an upload scope that does not match this episode.');
    recordings.updateStatus(episodeId, 'UPLOADING');
    const report = (percent) => { if (!mainWindow?.isDestroyed()) mainWindow.webContents.send('recording:progress', { episodeId, percent }); };
    try {
      for (const upload of auth.uploads) { if (upload.name !== file.name || !upload.url || !upload.key) throw new Error('Upload authorization did not match the episode artifact.'); await postPresigned(upload.url, upload.fields, artifactPath, fileSize, file.contentType, report); }
      const manifest = { schema: auth.schema, episodeId: m.episodeId, robotId: m.robotId, experimentId: m.experimentId, startedAtMs: m.startedAtMs, endedAtMs: m.endedAtMs, declaredRuntimeKind: m.declaredRuntimeKind, files: [file] };
      const manifestAuth = auth.manifest; if (!manifestAuth.url || !manifestAuth.fields) throw new Error('Manifest upload authorization is incomplete.');
      const manifestPath = path.join(dir, 'manifest.upload.json'); fs.writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
      const manifestBytes = fs.readFileSync(manifestPath); await postPresigned(manifestAuth.url, manifestAuth.fields, manifestPath, manifestBytes.length, 'application/json', report);
      recordings.updateStatus(episodeId, 'UPLOADED'); report(100); return { status: 'UPLOADED' };
    } catch (error) { recordings.updateStatus(episodeId, 'FAILED', { uploadError: String(error.message).slice(0, 300) }); throw error; }
  });
  registerHandle('edge:ports', async () => { requireLocalSession(); return edgeSupervisor.request('ports'); });
  registerHandle('edge:connect', async (selection = {}) => {
    await requireOperator();
    robotStation.assertEdgeMayUseHardware(); // LeLab teleoperation/calibration and the Edge never own the arms at the same time
    if (!selection || typeof selection.port !== 'string' || typeof selection.deviceId !== 'string') throw new Error('Choose a discovered serial port and robot ID.');
    const roles = { 'leader-a': 'leader', 'follower-a': 'follower', 'leader-b': 'leader', 'follower-b': 'follower' };
    const slot = selection.slot || (selection.role === 'leader' ? 'leader-a' : 'follower-a');
    if (!roles[slot] || (selection.role && roles[slot] !== selection.role)) throw new Error('Select a valid SO-101 role slot.');
    return edgeSupervisor.request('connect', { ...selection, slot, role: roles[slot], mode: 'PHYSICAL ROBOT READ ONLY', confirmed: selection.confirmed === true }, 15000);
  });
  registerHandle('edge:disconnect', async (selection) => {
    if (typeof selection === 'string') selection = { role: selection };
    if (selection && typeof selection !== 'object') throw new Error('Select one arm slot to disconnect.');
    const slots = ['leader-a', 'follower-a', 'leader-b', 'follower-b'];
    if (selection?.slot && !slots.includes(selection.slot)) throw new Error('Select one of the four SO-101 arm slots.');
    return edgeSupervisor.request('disconnect', selection?.slot ? { slot: selection.slot } : selection?.role ? { role: selection.role } : {});
  });
  registerHandle('edge:joint-state', async (role = 'follower', slot) => {
    requireLocalSession();
    if (!['leader', 'follower'].includes(role)) throw new Error('Select Leader or Follower explicitly.');
    if (slot !== undefined && !['leader-a', 'follower-a', 'leader-b', 'follower-b'].includes(slot)) throw new Error('Select a valid SO-101 arm slot.');
    return edgeSupervisor.request('joint_state', { role, ...(slot ? { slot } : {}) });
  });
  registerHandle('edge:calibration-status', async () => { requireLocalSession(); return edgeSupervisor.request('calibration_status'); });
  registerHandle('edge:calibration-profiles', async (role) => {
    requireLocalSession();
    if (!['leader', 'follower'].includes(role)) throw new Error('Select leader or follower explicitly.');
    return edgeSupervisor.request('calibration_profiles', { role });
  });
  registerHandle('edge:calibration-start', async (params = {}) => {
    await requireOperator();
    robotStation.assertEdgeMayUseHardware();
    if (!params || typeof params !== 'object') throw new Error('Calibration selection is invalid.');
    const expectedRole = params.slot?.startsWith?.('leader-') ? 'leader' : params.slot?.startsWith?.('follower-') ? 'follower' : params.role;
    if (params.slot && (!['leader-a', 'follower-a', 'leader-b', 'follower-b'].includes(params.slot) || params.role !== expectedRole)) throw new Error('Calibration role does not match the selected arm slot.');
    return edgeSupervisor.request('calibration_start', {
      role: params.role, slot: params.slot, port: params.port, profileId: params.profileId,
      confirmed: params.confirmed === true
    }, 5000);
  });
  registerHandle('edge:calibration-complete-step', async () => { await requireOperator(); return edgeSupervisor.request('calibration_complete_step'); });
  registerHandle('edge:calibration-stop', async () => { return edgeSupervisor.request('calibration_stop', {}, 10000); });
  registerHandle('edge:teleop-status', async () => { requireLocalSession(); return edgeSupervisor.request('teleop_status'); });
  registerHandle('edge:safety-status', async () => { requireLocalSession(); return edgeSupervisor.request('safety_status'); });
  // Physical commissioning (operator arming). Status/arming need the local session; disarming and e-stop are always available.
  registerHandle('edge:physical-status', async () => { requireLocalSession(); return edgeSupervisor.request('physical_status'); });
  registerHandle('edge:physical-arm', async (ttlSeconds, confirmed) => {
    await requireOperator();
    robotStation.assertEdgeMayUseHardware();
    if (confirmed !== true) throw new Error('Arming requires explicit operator confirmation at the robot.');
    const ttl = Number(ttlSeconds);
    if (!Number.isFinite(ttl) || ttl < 1 || ttl > 600) throw new Error('Arming lasts at most 10 minutes.');
    return edgeSupervisor.request('physical_arm', { ttlSeconds: ttl, confirmed: true });
  });
  registerHandle('edge:physical-disarm', async () => edgeSupervisor.request('physical_disarm', {}));
  // A stop request is always safe and must remain available after session expiry.
  registerHandle('edge:safety-estop', async () => edgeSupervisor.request('safety_estop', {}));
  registerHandle('edge:safety-reset', async (confirmed) => {
    await requireOperator();
    if (confirmed !== true) throw new Error('Safety reset requires explicit operator confirmation.');
    return edgeSupervisor.request('safety_reset', { confirmed: true });
  });
  registerHandle('edge:teleop-configure', async (pairId, confirmed) => {
    await requireOperator();
    if (!['pair-a', 'pair-b'].includes(pairId)) throw new Error('Select one of the two fake simulation pairs.');
    if (confirmed !== true) throw new Error('Fake-pair setup requires explicit operator confirmation.');
    return edgeSupervisor.request('teleop_configure', {
      pairId, leaderPort: `fake://${pairId}/leader`, followerPort: `fake://${pairId}/follower`, confirmed
    });
  });
  registerHandle('edge:teleop-enable', async (pairId, confirmed) => {
    await requireOperator();
    if (!['pair-a', 'pair-b'].includes(pairId)) throw new Error('Select one of the two fake simulation pairs.');
    return edgeSupervisor.request('teleop_enable', { pairId, confirmed: confirmed === true });
  });
  registerHandle('edge:teleop-deadman', async (pairId, held, confirmed) => {
    await requireOperator();
    if (!['pair-a', 'pair-b'].includes(pairId) || typeof held !== 'boolean') throw new Error('Fake pair or deadman state is invalid.');
    return edgeSupervisor.request('teleop_deadman', { pairId, held, confirmed: confirmed === true });
  });
  registerHandle('edge:teleop-disable', async (pairId) => {
    if (!['pair-a', 'pair-b'].includes(pairId)) throw new Error('Select one of the two fake simulation pairs.');
    return edgeSupervisor.request('teleop_disable', { pairId });
  });
  registerHandle('edge:teleop-step', async (frame = {}) => {
    await requireOperator();
    if (!frame || !['pair-a', 'pair-b'].includes(frame.pairId)) throw new Error('Select a fake simulation pair.');
    return edgeSupervisor.request('teleop_step', {
      pairId: frame.pairId, leader: frame.leader, sequence: frame.sequence,
      timestamp: frame.timestamp, deadmanHeld: frame.deadmanHeld === true
    }, 1000);
  });
  registerHandle('edge:teleop-estop', async (pairId) => {
    if (!['pair-a', 'pair-b'].includes(pairId)) throw new Error('Select a fake simulation pair.');
    return edgeSupervisor.request('teleop_estop', { pairId });
  });
  registerHandle('edge:teleop-reset', async (pairId, confirmed) => {
    await requireOperator();
    if (!['pair-a', 'pair-b'].includes(pairId)) throw new Error('Select a fake simulation pair.');
    return edgeSupervisor.request('teleop_reset', { pairId, confirmed: confirmed === true });
  });
  registerHandle('edge:teleop-disconnect', async (pairId) => {
    if (!['pair-a', 'pair-b'].includes(pairId)) throw new Error('Select a fake simulation pair.');
    return edgeSupervisor.request('teleop_disconnect', { pairId });
  });

  // ---- Robot Control Station (embedded Hugging Face LeLab, Apache-2.0). The service/gateway/arbiter live in lelab-*.js; here only the Electron glue. ----
  const lelabPython = onboarding.resolveLeLabPython({ userData: app.getPath('userData') });
  const pairConfigPath = process.env.VISTA_SO101_PAIR || path.join(app.getPath('userData'), 'so101-pair.json');
  const devicesConfigPath = path.join(path.dirname(pairConfigPath), 'so101-devices.json');   // first-run state: roles assigned, calibration pending
  const calibrationRoot = onboarding.defaultCalibrationRoot();
  const guardDirRun = path.join(__dirname, 'lelab-guard').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  const loadStationPair = () => onboarding.loadPairOrDevices(pairConfigPath, devicesConfigPath);
  const stationLog = (entry) => { try { fs.mkdirSync(path.join(app.getPath('userData'), 'logs'), { recursive: true, mode: 0o700 }); fs.appendFileSync(path.join(app.getPath('userData'), 'logs', 'robot-control-station.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 }); } catch { /* logging must never block safety */ } };
  // VLA model demo: prompt -> real inference on a recorded sample observation. Display only: nothing here can reach the robot.
  const vla = new VlaDemo({ log: stationLog });
  const vlaProgress = (progress) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('vla:progress', progress); };
  registerHandle('vla:status', async () => { await requireOperator(); return vla.status(); });
  registerHandle('vla:import', async (repo, revision) => { await requireOperator(); return vla.importModel(repo, revision, vlaProgress); });
  registerHandle('vla:run', async (request) => { await requireOperator(); return vla.run(request, vlaProgress); });
  registerHandle('vla:cancel', async () => { await requireOperator(); return vla.cancel(); });
  app.on('before-quit', () => vla.cancel());
  // Operator mode (independent of the Student session): `robot.control` verified by the Education API; see operator-auth.js.
  const remembered = new RememberedSession({ file: path.join(app.getPath('userData'), 'operator-session.enc'), safeStorage, available: secureStorageAvailable, getConfig: () => config });
  const operatorAuth = new OperatorAuth({
    getConfig: () => config,
    onSession: (session) => remembered.update(session),
    onRefreshRejected: () => remembered.clear(),
    getOrganizationId: () => { try { return loadStationPair().operatorOrganizationId; } catch { return null; } },
    getAllowedRoles: () => { try { return loadStationPair().operatorRoleCodes || undefined; } catch { return undefined; } },
    log: stationLog,
    onRevoked: (reason) => {
      if (['token_rejected', 'missing_robot_control', 'role_not_operator'].includes(reason)) remembered.clear();   // access was withdrawn
      try { robotStation.disarmHardware(); } catch { /* not started */ } void robotStation._stopMotion?.().catch(() => {});
    }
  });
  robotStation = new RobotControlStation({
    operatorValid: () => operatorAuth.isAuthorized(), operatorStatus: () => operatorAuth.status(),
    staticDir: path.join(__dirname, 'third_party', 'lelab-frontend', 'dist'),
    calibrationBackupDir: path.join(app.getPath('userData'), 'calibration-backups'),
    // The LeLab buttons are the operator's explicit start (nothing starts by opening a page): a signed-in Operator needs no second permission step.
    requireArming: false,
    calibrationProfile: {
      files: () => [pairConfigPath, path.join(app.getPath('userData'), 'commissioning.json')],
      pin: ({ role, name }) => pinCalibration({ pairFile: pairConfigPath, executionFile: path.join(app.getPath('userData'), 'execution.json'), role, name })
    },
    service: new LeLabService({ python: lelabPython, guardDir: guardDirRun, // an external Python cannot read inside app.asar: guardDirRun points at app.asar.unpacked
      logPath: path.join(app.getPath('userData'), 'logs', 'lelab-service.log') }),
    loadPair: loadStationPair, log: stationLog,
    edgeBusy: async () => {
      try {
        const physical = await edgeSupervisor.request('physical_status');
        if (physical?.follower?.connected) return 'follower_connected';
        if (physical?.armed || physical?.state === 'ARMED' || physical?.state === 'EXECUTING') return 'physical_armed';
      } catch { /* Edge not running: it holds nothing */ }
      return null;
    }
  });
  let lelabView = null;
  const detachLeLabView = () => { if (lelabView) { try { mainWindow.contentView.removeChildView(lelabView); } catch { /* already detached */ } try { lelabView.webContents.close(); } catch { /* closed */ } lelabView = null; } };
  const attachLeLabView = (bounds) => {
    const origin = robotStation.origin(); const entry = robotStation.entryUrl();
    if (!origin || !entry) throw new Error('Robot Control Station chưa chạy.');
    if (!lelabView) {
      lelabView = new WebContentsView({ webPreferences: { partition: 'vista-lelab-station', contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, allowRunningInsecureContent: false } });
      const wc = lelabView.webContents;
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-navigate', (event, url) => { if (!url.startsWith(origin + '/')) event.preventDefault(); });
      wc.on('will-redirect', (event, url) => { if (!url.startsWith(origin + '/')) event.preventDefault(); });
      wc.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      wc.session.setPermissionCheckHandler(() => false);
      // Nothing outside the local gateway may load into the embedded view (no CDN, no Hugging Face, no telemetry).
      wc.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !(details.url.startsWith(origin + '/') || details.url.startsWith(origin.replace('http:', 'ws:') + '/') || details.url.startsWith('data:') || details.url.startsWith('blob:')) }));
      mainWindow.contentView.addChildView(lelabView);
      wc.loadURL(entry);
    }
    lelabView.setBounds(clampBounds(bounds));
  };
  const clampBounds = (b) => {
    const n = (v) => (Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);
    return { x: n(b?.x), y: n(b?.y), width: Math.max(1, n(b?.width)), height: Math.max(1, n(b?.height)) };
  };
  // ---- SO-101 onboarding (first run on a new computer). None of these opens a serial port or moves a motor; they read /dev/serial/by-id and write the owner's own config files. ----
  const onboardingEnv = () => ({ pairFile: pairConfigPath, devicesFile: devicesConfigPath, calibrationRoot, python: lelabPython, guardDir: guardDirRun });
  const resetPair = () => { robotStation.pair = null; robotStation.pairError = null; };
  registerHandle('onboarding:status', () => onboarding.onboardingStatus(onboardingEnv()));
  registerHandle('onboarding:save-devices', async (req) => {
    await requireOperator();   // DSK-1: assigns the Leader/Follower serials the Station controls
    const adapters = onboarding.discoverAdapters().adapters;
    const result = onboarding.saveDevicesConfig(devicesConfigPath, { leaderSerial: req?.leaderSerial, followerSerial: req?.followerSerial, calibrationRoot, organizationId: req?.organizationId, roleCodes: req?.roleCodes, adapters }, { replace: req?.replace === true });
    resetPair(); stationLog({ event: 'onboarding_devices_saved' }); return result;
  });
  registerHandle('onboarding:import-calibration', async (req) => {
    await requireOperator();
    const st = onboarding.loadPairOrDevices(pairConfigPath, devicesConfigPath);
    const serial = req?.role === 'leader' ? st.leader.usbSerial : req?.role === 'follower' ? st.follower.usbSerial : null;
    if (!serial) throw new Error('role_invalid');
    const result = onboarding.importCalibration({ src: req?.sourcePath, role: req.role, serial, root: calibrationRoot });
    stationLog({ event: 'onboarding_calibration_imported', role: req.role }); return result;
  });
  registerHandle('onboarding:finalize', async (req) => {
    await requireOperator();
    if (req?.confirmed !== true) throw new Error('confirmation_required');
    const result = onboarding.finalizePair(pairConfigPath, devicesConfigPath, { leaderConfig: req?.leaderConfig, followerConfig: req?.followerConfig }, { replace: req?.replace === true });
    resetPair(); stationLog({ event: 'onboarding_pair_finalized' }); return result;
  });
  registerHandle('lelab:status', () => robotStation.status());
  // Every handler that can lead to motor power requires a CURRENTLY verified Operator (re-asked from the Education API at the moment of the call).
  // Stop / disarm / hide / status stay open on purpose: nobody may be locked out of stopping the robot.
  registerHandle('operator:login', async (credentials) => {
    // an Operator never inherits (or leaves behind) a Student session
    try { await client.logout?.(); } catch { /* none */ } clearPersistedSession(); activeDraftOwner = null;
    setupApi?.logout();
    remembered.clear(); remembered.enabled = credentials?.remember === true;
    let result;
    try {
      result = await operatorAuth.login({ email: credentials?.email, password: credentials?.password });
      // the same verified session also serves Robot Setup, so nobody types a password twice
      try { await setupApi.adopt({ ...operatorAuth.handover(), permissions: operatorAuth.permissions }); } catch { /* Robot Setup asks the server again when it is opened */ }
    } catch (error) {
      // A station that is not bound, or is bound to another school, is not a reason to refuse the sign-in: staff with robot.control continue to
      // Robot Setup (students and other roles were already refused above). Operator functions stay locked until the station matches the account.
      if (!/operator_access_denied:(organization_not_configured|wrong_organization_or_inactive)/.test(error.message)) { remembered.clear(); throw error; }
      try { await setupApi.login({ email: credentials?.email, password: credentials?.password }); } catch (refused) { remembered.clear(); throw refused; }
      remembered.update(setupApi.handover());
      return { ...operatorAuth.status(), setupRequired: true };
    }
    // Import torch/LeLab while the Operator is still walking to the Station page. Starting the service opens no serial port and grants no motor permission.
    if (operatorAuth.isAuthorized()) robotStation.start().catch(() => { /* the Station page shows the state and Start retries */ });
    return result;
  });
  // Start-up with "Duy trì đăng nhập": fresh tokens, then the same school, role, robot.control and (in the renderer) Binding checks as a sign-in.
  registerHandle('operator:restore', async () => {
    if (operatorAuth.isAuthorized()) return { restored: true };
    const startedAt = Date.now(); let authorizedFrom = null;
    const timed = (outcome, result) => { stationLog({ event: 'session_restore_timing', outcome, keyringMs: remembered.timing?.keyringMs ?? null, refreshMs: remembered.timing?.refreshMs ?? null, authorizationMs: authorizedFrom ? Date.now() - authorizedFrom : null, totalMs: Date.now() - startedAt }); return result; };
    let session;
    try { session = await remembered.restore(); } catch (error) { return timed(error.message, { restored: false, error: error.message }); }
    if (!session) return { restored: false };
    authorizedFrom = Date.now();
    try { await client.logout?.(); } catch { /* none */ } clearPersistedSession(); activeDraftOwner = null;
    try {
      await operatorAuth.adopt(session);
    } catch (error) {
      if (/organization_not_configured|wrong_organization_or_inactive/.test(error.message)) {
        try { await setupApi.adopt({ ...session, permissions: operatorAuth.permissions }); return timed('setup_required', { restored: true, setupRequired: true }); }
        catch (refused) { if (refused.message === 'setup_access_denied') remembered.clear(); return timed(refused.message, { restored: false, error: refused.message }); }
      }
      return timed(error.message, { restored: false, error: error.message });
    }
    try { await setupApi.adopt({ ...operatorAuth.handover(), permissions: operatorAuth.permissions }); } catch { /* Robot Setup asks the server again when it is opened */ }
    return timed('restored', { restored: true });
  });
  registerHandle('app:quit', () => app.quit());   // closing is not signing out: a remembered session stays
  registerHandle('operator:logout', async () => { readiness.invalidate('operator_logout'); remembered.clear(); setupApi?.logout(); const st = operatorAuth.logout(); programs?.stop(); try { await robotStation.stop(); } catch { /* best effort */ } detachLeLabView(); return st; });
  registerHandle('operator:status', () => operatorAuth.status());
  registerHandle('operator:models', async () => { await operatorAuth.assertAuthorized(); return operatorAuth.getModelCatalogue(); });
  registerHandle('lelab:start', async (confirmed) => {
    await operatorAuth.assertAuthorized();
    if (confirmed !== true) throw new Error('Cần xác nhận rõ ràng để khởi động Robot Control Station (không điều khiển motor).');
    const started = await robotStation.start();
    return started.status;
  });
  // Start LeLab in the background as soon as the Robot Control Station page opens (importing torch takes 7-10 s): it opens no serial port and grants no motor
  // permission - arming, the gates, the guard and the owner/pair checks are unchanged. Needs a verified Operator like lelab:start; errors surface at Start.
  registerHandle('lelab:prewarm', async () => {
    await operatorAuth.assertAuthorized();
    const state = robotStation.status()?.service?.state;
    if (state === 'RUNNING' || state === 'STARTING') return { prewarming: state === 'STARTING', state };
    robotStation.start().catch(() => { /* the service state is ERROR/STOPPED; the Start button retries and shows the reason */ });
    return { prewarming: true, state: 'STARTING' };
  });
  registerHandle('lelab:arm', async (confirmed) => {
    await operatorAuth.assertAuthorized();
    if (confirmed !== true) throw new Error('Cần xác nhận rõ ràng của người vận hành trước khi cho phép LeLab điều khiển motor.');
    return robotStation.armHardware();
  });
  registerHandle('lelab:disarm', () => robotStation.disarmHardware());
  registerHandle('lelab:show', async (bounds) => { await operatorAuth.assertAuthorized(); attachLeLabView(bounds); return { shown: true }; });
  registerHandle('lelab:bounds', (bounds) => { if (!operatorAuth.isAuthorized()) { detachLeLabView(); throw new Error('operator_required'); } if (lelabView) lelabView.setBounds(clampBounds(bounds)); return { ok: true }; });
  registerHandle('lelab:hide', () => { detachLeLabView(); return { shown: false }; });
  registerHandle('lelab:stop', async () => { detachLeLabView(); return robotStation.stop(); });
  // Approved Program Execution (second mode, off unless configured). Shares the hardware lease with Teleoperation. Stop is never gated.
  // Robot Setup: which Robot Resource this station serves. A switch that was interrupted is rolled back before anything reads the files.
  // Fake follower serials are honoured only under NODE_ENV=test; otherwise adapters are read from /dev/serial/by-id (no port is opened).
  const testSerials = process.env.NODE_ENV === 'test' ? process.env.VISTA_SETUP_TEST_SERIALS : '';
  let programs = null;
  setupApi = new StationApi({ getConfig: () => config });
  const binding = new StationBinding({ configDir: app.getPath('userData'), api: setupApi, log: stationLog,
    pinnedOrganization: () => loadStationPair().operatorOrganizationId,
    discover: testSerials ? () => ({ adapters: testSerials.split(',').map((serial) => ({ serial })) }) : () => onboarding.discoverAdapters(),
    busyReason: stationBusyReason({ programStatus: () => programs?.status(), arbiterOwner: () => robotStation.arbiter.owner, edgeBusy: () => robotStation.edgeBusy() }) });
  const recovery = binding.recover();
  if (recovery.error) stationLog({ event: 'setup_recovery_failed', reason: recovery.error });
  const poses = poseStore({ file: path.join(app.getPath('userData'), 'last-pose.json'),
    commissioningFile: () => { try { const e = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'execution.json'), 'utf8')); return e.commissioning || null; } catch { return null; } } });
  const loadPrograms = () => programExecutionFromEnvironment(process.env, { poses, arbiter: robotStation.arbiter, configFile: path.join(app.getPath('userData'), 'execution.json'),
    allows: (robotId) => binding.allows(robotId),
    log: (entry) => { stationLog(entry); if (entry.event === 'program_finished') { if (entry.state !== 'COMPLETED' && entry.program?.physical) readiness.invalidate('run_not_completed'); try { binding.recordRun(programs.status().last); } catch { /* evidence is optional */ } } } });
  // station readiness: the manual check once per Lab Session; the automatic checks stay per run (station-readiness.js)
  const readiness = new StationReadiness({ log: stationLog, fingerprint: () => stationFingerprint(path.join(app.getPath('userData'), 'execution.json')) });
  const operatorId = () => (operatorAuth.isAuthorized() ? operatorAuth.handover()?.email || null : null);
  const readinessWatch = setInterval(() => {
    const owner = robotStation.arbiter.owner?.owner ?? robotStation.arbiter.owner;
    if (owner && owner !== 'NONE' && owner !== 'APPROVED_PROGRAM') readiness.invalidate('motor_owner_changed');
    if (aiTask?.runStatus().running) readiness.invalidate('motor_owner_changed');
    readiness.status(operatorId());
  }, 2000);
  readinessWatch.unref?.();
  programs = loadPrograms();
  // AI Task: planning in the VLA environment; the robot only through the station agent's safety parts, under the same arbiter (ai-task.js)
  const readExecution = () => { try { return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'execution.json'), 'utf8')); } catch { return null; } };
  // closed-loop rollout: the panel owns the live cameras, so the main process asks it for fresh frames once per block of actions and takes exactly the answer to that request
  const frameRequests = new Map();
  const requestFrames = (seq) => new Promise((resolve, reject) => {
    if (!mainWindow || mainWindow.isDestroyed()) return reject(new Error('no_window'));
    const timer = setTimeout(() => { frameRequests.delete(seq); reject(new Error('no_frames')); }, 12_000);
    frameRequests.set(seq, { resolve, timer });
    mainWindow.webContents.send('ai:rollout-need', seq);
  });
  const aiTask = new AiTask({ python: vla.python, dir: vla.dir, workDir: path.join(app.getPath('userData'), 'ai'), station: readExecution, arbiter: robotStation.arbiter, log: stationLog, frames: requestFrames });
  const modelSync = new ModelSync({ auth: operatorAuth, python: vla.python, dir: vla.dir, log: stationLog, autoVerify: true, robotId: () => { try { return binding.current()?.binding?.robotId || null; } catch { return null; } } });
  const aiProgress = (progress) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ai:progress', progress); };
  app.on('before-quit', () => { aiTask.cancel(); aiTask.stop(); aiTask.stopDetect(); modelSync.cancel(); });
  registerHandle('ai:status', async () => { await operatorAuth.assertAuthorized(); return aiTask.status(); });
  registerHandle('ai:detect', async (request) => { await operatorAuth.assertAuthorized(); return aiTask.detect(request); });   // read only: camera frame in, boxes out
  registerHandle('ai:verify', async (request) => { await operatorAuth.assertAuthorized(); return aiTask.verifyPlacement(request); });   // read only: a fresh frame in, "is the bulb in the chosen hole" out
  registerHandle('ai:detect-stop', async () => { await operatorAuth.assertAuthorized(); return { stopped: aiTask.stopDetect() }; });
  // Models of this school: read from the server, matched with this computer. Read only apart from the one-at-a-time download the Operator asks for.
  registerHandle('ai:models', async (options) => { await operatorAuth.assertAuthorized(); return modelSync.refresh({ force: options?.force === true }); });
  registerHandle('ai:model-verify', async (repo) => { await operatorAuth.assertAuthorized(); return modelSync.verifyLocal(String(repo || '')); });
  registerHandle('ai:model-download', async (repo) => { await operatorAuth.assertAuthorized(); return modelSync.download(String(repo || '')); });
  registerHandle('ai:model-download-cancel', async () => { await operatorAuth.assertAuthorized(); return modelSync.cancel(); });
  registerHandle('ai:plan', async (request) => {
    await operatorAuth.assertAuthorized();
    if (request?.method === 'act' || request?.method === 'smolvla') await modelSync.assertAllowed(String(request.model || ''));   // the school must still allow it, and these exact bytes must be here
    return aiTask.makePlan(request, aiProgress);
  });
  registerHandle('ai:cancel', async () => { await operatorAuth.assertAuthorized(); return aiTask.cancel(); });
  registerHandle('ai:pose', async () => { await operatorAuth.assertAuthorized(); await requireStationConsistent(); return aiTask.readPose(); });
  // Calibration points. The station binding is verified once, when calibration begins; each point then re-checks only the Operator (one round trip) before the
  // robot is read. The timing of each phase is returned so a slow click can be traced to its cause.
  let calibrationBound = false;
  registerHandle('ai:calibration-begin', async () => { await operatorAuth.assertAuthorized(); await requireStationConsistent(); calibrationBound = true; const reset = aiTask.resetCalibrationPoints(); aiTask.warmPoseReader(); return reset; });
  registerHandle('ai:calibration-point', async (pixel, index) => {
    const started = Date.now();
    await operatorAuth.assertAuthorized();
    if (!calibrationBound) throw new Error('calibration_not_started');
    const checkedAt = Date.now();
    const point = await aiTask.addCalibrationPoint(pixel, Number.isInteger(index) ? index : null);
    return { ...point, timing: { checkMs: checkedAt - started, readMs: Date.now() - checkedAt } };
  });
  registerHandle('ai:calibration-undo', async () => { await operatorAuth.assertAuthorized(); return aiTask.undoCalibrationPoint(); });
  registerHandle('ai:calibration-reset', async () => { await operatorAuth.assertAuthorized(); return aiTask.resetCalibrationPoints(); });
  registerHandle('ai:offsets-get', async () => { await operatorAuth.assertAuthorized(); return aiTask.graspOffsets(); });
  registerHandle('ai:offsets-save', async (offsets) => { await operatorAuth.assertAuthorized(); return aiTask.saveGraspOffsets(offsets); });
  registerHandle('ai:calibration-save', async (request) => { await operatorAuth.assertAuthorized(); return aiTask.saveCalibration(request); });
  registerHandle('ai:rollout-frames', (seq, frames, meta) => {      // answers a request the main process made itself; nothing to start or move
    const pending = frameRequests.get(seq);
    if (!pending || !frames || typeof frames !== 'object') return { accepted: false };
    frameRequests.delete(seq); clearTimeout(pending.timer);
    const clean = {};
    for (const [slot, url] of Object.entries(frames).slice(0, 3)) if (/^[a-z]{1,12}$/.test(slot) && typeof url === 'string' && url.startsWith('data:image/') && url.length < 3_000_000) clean[slot] = url;
    const slotMeta = {};
    for (const [slot, m] of Object.entries(meta && typeof meta === 'object' ? meta : {}).slice(0, 3)) if (clean[slot] && m && typeof m === 'object') slotMeta[slot] = { seq: Number.isFinite(m.seq) ? m.seq : null, ageMs: Number.isFinite(m.ageMs) ? m.ageMs : null, fps: Number.isFinite(m.fps) ? m.fps : null };
    pending.resolve({ images: clean, meta: slotMeta });
    return { accepted: true };
  });
  registerHandle('ai:start', async (planId, supported, options) => {
    await operatorAuth.assertAuthorized();
    await requireStationConsistent();
    if (programs?.status().running) throw new Error('program_already_running');
    robotStation.disarmHardware();
    const planModel = aiTask.planModel();
    if (planModel) await modelSync.assertAllowed(planModel);        // disabled since the plan was made, or the account lost the right: nothing new starts
    return aiTask.start(String(planId), { supported: supported === true, allows: (robotId) => binding.allows(robotId), durationS: options?.durationS });
  });
  registerHandle('ai:run-status', () => aiTask.runStatus());
  registerHandle('ai:stop', () => ({ stopping: aiTask.stop() }));
  const edgeHome = (process.env.NODE_ENV === 'test' && process.env.VISTA_SETUP_TEST_EDGE_HOME) || app.getPath('home');
  simWorker = new SimWorker({ ...installedPaths(edgeHome), log: stationLog,
    identity: () => { try { return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'execution.json'), 'utf8')).identity; } catch { return null; } } });
  // One sign-in for Robot Setup and the dashboard. Tokens stay in the main process; each side re-checks school, role and robot.control itself.
  registerHandle('setup:resume-session', async () => {
    const session = operatorAuth.handover();
    if (!session) return setupApi.status();
    try { return await setupApi.adopt(session); } catch { return setupApi.status(); }
  });
  registerHandle('setup:open-dashboard', async () => {
    const session = operatorAuth.isAuthorized() ? null : setupApi.handover();   // an Operator session that is still valid is left running
    if (session) {
      try { await client.logout?.(); } catch { /* none */ } clearPersistedSession(); activeDraftOwner = null;   // same rule as an Operator sign-in
      try { await operatorAuth.adopt(session); } catch (error) { stationLog({ event: 'operator_handover_refused', reason: error.message }); }
    }
    if (!operatorAuth.isAuthorized()) setupApi.logout();   // no access to this station: nothing stays signed in behind the sign-in screen
    return operatorAuth.status();
  });
  registerRobotSetup({ register: registerHandle, binding, api: setupApi, worker: simWorker,
    beforeSwitch: async () => { simWorker.stop(); detachLeLabView(); robotStation.disarmHardware(); await robotStation.stop().catch(() => {}); },
    // the station reads the new files at once; an Operator authorised for the previous school does not carry over
    afterSwitch: async () => { programs = loadPrograms(); operatorAuth.logout(); resetPair(); } });
  registerHandle('program:status', () => ({ ...(programs ? programs.status() : { enabled: false }), aiRunning: aiTask.runStatus().running }));
  registerHandle('program:recording', () => (programs ? programs.recording() : { id: null, samples: [], truncated: false }));
  registerHandle('program:history', async () => {
    await operatorAuth.assertAuthorized();
    const file = path.join(app.getPath('userData'), 'logs', 'robot-control-station.jsonl');
    try {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.includes('"program_finished"') || line.includes('"ai_run_finished"'));   // other events never push runs out
      return lines.flatMap((line) => { try { const row = JSON.parse(line); if (row.event === 'ai_run_finished') return [{ at: row.at || null, id: null, assignmentTitle: `AI Task (${row.method}): ${row.prompt}`, state: row.state, code: row.code || null, physical: true, durationMs: row.durationMs || null }]; if (row.event !== 'program_finished') return []; const last = row.last || row.result || row; const program = last.program || row.program || {}; return [{ at: row.at || null, id: program.id || last.executionId || null, state: last.state || row.state || 'UNKNOWN', code: last.code || row.code || null, detail: last.detail || row.detail || null, robotId: program.robotId || null, robotName: program.context?.robot?.name || null, steps: Array.isArray(program.steps) ? program.steps : null, submissionId: program.submissionId || null, physical: Boolean(program.physical), stepsDone: last.stepsDone ?? row.stepsDone ?? null, studentCode: program.context?.studentCode || null, className: program.context?.className || program.context?.classroomName || null, versionNumber: program.context?.versionNumber ?? null, grade: program.context?.grade || null, assignmentTitle: program.context?.assignmentTitle || null, sourceType: program.sourceType === 'CODING_STUDIO' ? 'CODING_STUDIO' : 'ASSIGNMENT', programTitle: program.context?.programTitle || null, studentName: program.context?.studentName || null, durationMs: last.durationMs || row.durationMs || null }]; } catch { return []; } }).slice(-100);
    } catch { return []; }
  });
  // the last server answer is kept only to find the source of an execution; readiness re-reads it before every run
  let labCache = null;
  const readLabSession = async () => {
    const data = await binding.labSession(operatorAuth.handover()?.token);
    if (data.available) labCache = data;
    readiness.observeSessions(data);
    return data;
  };
  registerHandle('program:session', async () => { await operatorAuth.assertAuthorized(); return readLabSession(); });
  registerHandle('program:telemetry', () => (programs ? programs.telemetry() : { running: null, sample: null, ageMs: null }));
  // SEC-1 (F-A): Operator school == pinned Station school == Edge Identity school (asked of the backend) == bound Robot Resource; else nothing is listed, checked or started
  // (called right AFTER the Operator gate, which has just re-verified the Operator against the Education API)
  const requireStationConsistent = async () => {
    const check = await binding.reconcile({ operatorOrganizationId: operatorAuth.verified?.organizationId });
    if (!check.ok) throw new Error(`station_inconsistent:${check.reason}`);
    return check;
  };
  registerHandle('program:list', async () => { await operatorAuth.assertAuthorized(); await requireStationConsistent(); return programs ? programs.list() : []; });
  registerHandle('program:preflight', async () => {
    await operatorAuth.assertAuthorized();
    await requireStationConsistent();
    if (!programs) throw new Error('program_execution_disabled');
    return programs.preflight();
  });
  const oneSession = (data) => {
    if (!data.available) throw new Error('readiness_connection_lost');
    if (data.sessions.length !== 1) throw new Error('readiness_session_required');
    return data.sessions[0];
  };
  registerHandle('program:readiness', () => readiness.status(operatorId()));
  /** The Operator's manual check: confirms the arm is supported, reads the pose with torque off, and binds the result to the open Lab Session. */
  registerHandle('program:readiness-check', async (supported) => {
    await operatorAuth.assertAuthorized();
    await requireStationConsistent();
    if (!programs) throw new Error('program_execution_disabled');
    if (supported !== true) throw new Error('support_not_confirmed');
    readiness.invalidate('preflight_failed');
    const session = oneSession(await readLabSession());
    const report = await programs.preflight();
    if (!report.ok) return { readiness: readiness.status(operatorId()), report };
    return { readiness: readiness.establish({ sessionId: session.id, expiresAt: session.expiresAt, operator: operatorId() }), report };
  });
  /** A physical run: readiness still holds for this session, then the automatic pose check runs now (never a cached pass). */
  const startApproved = async (id) => {
    const program = programs.listed.get(id);
    robotStation.disarmHardware();                  // a teleoperation permission never carries over into a program run
    if (program?.physical) {
      const session = oneSession(await readLabSession());
      const state = readiness.status(operatorId());
      if (state.state !== 'ready' || state.sessionId !== session.id) throw new Error('readiness_required');
      // the motors' real torque state, read now and before the preflight (which closes the bus with torque off and would hide it)
      const torque = await programs.torqueState();
      if (!torque.ok) { readiness.invalidate('torque_unreadable'); throw new Error('torque_unreadable'); }
      if (torque.on.length) { readiness.invalidate('torque_unexpected'); throw new Error('torque_unexpected'); }
      const report = await programs.preflight();
      if (!report.ok) { readiness.invalidate('preflight_failed'); throw new Error('preflight_failed'); }
    }
    programs.start(id, { supported: true });         // `supported` was confirmed by the Operator for this session (readiness); fake follower ignores it
    return programs.status();
  };
  let starting = false;                              // a double click or two windows never start twice
  const exclusively = async (action) => {
    if (starting) throw new Error('program_already_running');
    starting = true;
    try { return await action(); } finally { starting = false; }
  };
  const confirmedRun = async (confirmed) => {
    if (!programs) throw new Error('program_execution_disabled');
    if (confirmed !== true) throw new Error('Cần người vận hành xác nhận rõ ràng trước khi chạy chương trình.');
    if (programs.status().running) throw new Error('program_already_running');
  };
  registerHandle('program:start', async (id, confirmed) => {
    await operatorAuth.assertAuthorized();
    await requireStationConsistent();
    return exclusively(async () => { await confirmedRun(confirmed); return startApproved(String(id)); });
  });
  /** Run an approved program again: the server creates a NEW execution (only if the Instructor allowed it), then it starts like any other. Never retried. */
  registerHandle('program:rerun', async (id, confirmed) => {
    await operatorAuth.assertAuthorized();
    await requireStationConsistent();
    return exclusively(async () => {
    await confirmedRun(confirmed);
    const session = await readLabSession();
    const previous = [...(session.executions || []), ...(session.history || [])].find((e) => e.id === id);
    if (!previous) throw new Error('program_not_listed');
    if (previous.physical && readiness.status(operatorId()).state !== 'ready') throw new Error('readiness_required');
    const created = await binding.rerun(operatorAuth.handover()?.token, String(id));
    await programs.list();
    return startApproved(created.id);
    });
  });
  const sourceMaps = new Map();
  /** The submitted source of an execution and the line of each command, when it can be proven (source-map.js). Read only. */
  registerHandle('program:source', async (id) => {
    await operatorAuth.assertAuthorized();
    const find = () => [...(labCache?.executions || []), ...(labCache?.history || [])].find((e) => e.id === id);
    if (!find()) await readLabSession();
    const execution = find();
    if (!execution?.source) return { source: null, lines: null, reason: 'no_source' };
    if (!programs) return { source: execution.source, lines: null, reason: 'program_execution_disabled' };
    const key = `${execution.planSha256}:${execution.context?.sourceSha256}`;
    let mapped = sourceMaps.get(key);
    if (!mapped) {
      mapped = await mapSource({ python: programs.python, agentDir: programs.agentDir, source: execution.source, steps: execution.plan?.steps, sha256: execution.context?.sourceSha256 || null });
      if (mapped.ok) sourceMaps.set(key, mapped);
    }
    return { source: execution.source, language: execution.context?.language || null, lines: mapped.ok ? mapped.lines : null, reason: mapped.ok ? null : mapped.reason };
  });
  registerHandle('program:stop', () => { readiness.invalidate('stop_pressed'); const ai = aiTask.stop(); return { stopping: (programs ? programs.stop() : false) || ai }; });
  registerHandle('simulation:select-model', async () => {
    requireLocalSession();
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose SO-101 MuJoCo scene', properties: ['openFile'],
      filters: [{ name: 'MuJoCo XML scene', extensions: ['xml', 'mjcf'] }]
    });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    const selected = fs.realpathSync(result.filePaths[0]);
    if (!/\.(xml|mjcf)$/i.test(selected)) throw new Error('Choose a MuJoCo XML/MJCF file.');
    const simulation = await edgeSupervisor.request('load_model', { path: selected }, 30000);
    config.mujocoModelPath = selected;
    fs.mkdirSync(path.dirname(configPath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(configPath(), JSON.stringify({ rememberedUsername: config.rememberedUsername, deviceMappings: config.deviceMappings, twinWsUrl: config.twinWsUrl, mujocoModelPath: selected }), { mode: 0o600 });
    fs.chmodSync(configPath(), 0o600);
    return simulation;
  });
  registerHandle('edge:cancel-simulation', async () => {
    requireLocalSession();
    return edgeSupervisor.request('cancel_simulation');
  });
  registerHandle('edge:pause-simulation', async () => {
    requireLocalSession();
    return edgeSupervisor.request('pause_simulation');
  });
  registerHandle('edge:resume-simulation', async () => {
    requireLocalSession();
    return edgeSupervisor.request('resume_simulation');
  });
  registerHandle('provisioning:status', () => deviceProvisioning.status());
  const iotProvisioningStatus = async () => {
    const certificateReady = Boolean(config.iot.caPath && config.iot.certificatePath && config.iot.privateKeyPath
      && [config.iot.caPath, config.iot.certificatePath, config.iot.privateKeyPath].every((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } })
      && process.platform !== 'win32' && (() => { try { return (fs.statSync(config.iot.privateKeyPath).mode & 0o077) === 0; } catch { return false; } })());
    let runtimeStatus = { initialized: false, connected: false, error: 'Provision externally supplied IoT certificates to initialize the runtime.' };
    if (certificateReady) {
      try {
        runtimeStatus = await edgeSupervisor.request('mqtt_status');
        if (iotOptIn && !runtimeStatus.initialized) {
          await edgeSupervisor.request('mqtt_initialize', {
            host: config.iot.endpoint, thingName: config.iot.thingName, robotId: config.iot.robotId,
            caFile: config.iot.caPath, certFile: config.iot.certificatePath, keyFile: config.iot.privateKeyPath,
            dedupePath: path.join(app.getPath('userData'), 'iot-command-dedupe.json'),
            port: config.iot.port, topicPrefix: config.iot.topicPrefix, runtimeKind: 'PHYSICAL_ROBOT'
          });
          runtimeStatus = await edgeSupervisor.request('mqtt_status');
        }
      } catch (error) { runtimeStatus = { initialized: false, connected: false, error: error.message }; }
    }
    let physical = null;
    try { physical = await edgeSupervisor.request('physical_status'); } catch { physical = null; }
    const envEnabled = process.env.VISTA_IOT_ENABLED === 'true';
    return {
    endpoint: config.iot.endpoint, port: config.iot.port, thingName: config.iot.thingName,
    robotId: config.iot.robotId, topicPrefix: config.iot.topicPrefix, enabled: iotOptIn, policyEnabled: envEnabled,
    facts: connectivityFacts({ envEnabled, optedIn: iotOptIn, certificateReady, mqtt: runtimeStatus, physical }),
    certificateReady, runtime: runtimeStatus,
    caFile: config.iot.caPath ? path.basename(config.iot.caPath) : null,
    certificateFile: config.iot.certificatePath ? path.basename(config.iot.certificatePath) : null,
    privateKeyReference: config.iot.privateKeyPath ? path.basename(config.iot.privateKeyPath) : null,
    productionDispatch: false
    };
  };
  registerHandle('iot:status', iotProvisioningStatus);
  registerHandle('iot:runtime-connect', async (request) => {
    // Explicit, per-connection opt-in. Deny by default: operator policy (env) + local session + confirmation + credentials.
    await requireOperator();
    const before = await iotProvisioningStatus();
    assertMayConnect({ envEnabled: process.env.VISTA_IOT_ENABLED === 'true', confirmed: request?.confirmed === true,
      certificateReady: before.certificateReady, localSession: (() => { try { requireLocalSession(); return true; } catch { return false; } })() });
    iotOptIn = true;
    try {
      await iotProvisioningStatus(); // initializes the transport now that the operator opted in (it does not connect)
      const result = await edgeSupervisor.request('mqtt_connect');
      return { ...(await iotProvisioningStatus()), connectResult: result };
    } catch (error) {
      iotOptIn = false;
      try { await edgeSupervisor.request('mqtt_disconnect', {}, 1500); } catch {}
      throw error;
    }
  });
  registerHandle('iot:runtime-disconnect', async () => {
    requireLocalSession();
    try { await edgeSupervisor.request('mqtt_disconnect'); } finally { iotOptIn = false; }
    return iotProvisioningStatus();
  });
  registerHandle('iot:select-file', async (kind) => {
    await requireOperator();   // DSK-1: credential paths for the IoT connection are control configuration
    const key = { ca: 'caPath', certificate: 'certificatePath', privateKey: 'privateKeyPath' }[kind];
    if (!key) throw new Error('Select a supported certificate file role.');
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], title: 'Select externally provisioned AWS IoT credential' });
    if (result.canceled || !result.filePaths?.[0]) return iotProvisioningStatus();
    const selected = result.filePaths[0];
    if (!fs.statSync(selected).isFile() || fs.statSync(selected).size > 1024 * 1024) throw new Error('Credential file is invalid or exceeds 1 MB.');
    if (kind === 'privateKey' && (process.platform === 'win32' || (fs.statSync(selected).mode & 0o077))) throw new Error('Private key file must have owner-only permissions (0600); Windows ACL validation is not available.');
    config.iot[key] = selected;
    fs.mkdirSync(path.dirname(configPath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(configPath(), JSON.stringify({ rememberedUsername: config.rememberedUsername, deviceMappings: config.deviceMappings, twinWsUrl: config.twinWsUrl, mujocoModelPath: config.mujocoModelPath || '', iot: config.iot, runtimeProfile: config.runtimeProfile, roboticsPython: config.roboticsPython, roboticsSource: config.roboticsSource }), { mode: 0o600 });
    fs.chmodSync(configPath(), 0o600);
    return iotProvisioningStatus();
  });
  registerHandle('provisioning:create-key', () => { requireLocalSession(); return deviceProvisioning.createEnrollmentKey(); });
  registerHandle('provisioning:enroll', async (enrollmentCode) => { requireLocalSession(); if (!config.deviceProvisioningEnabled) throw new Error('Device provisioning is disabled by operator policy.'); return deviceProvisioning.enroll(enrollmentCode); });
  registerHandle('provisioning:refresh', async () => { requireLocalSession(); if (!config.deviceProvisioningEnabled) throw new Error('Device provisioning is disabled by operator policy.'); return deviceProvisioning.authenticate(); });
  registerHandle('evidence:open', async (experimentId, artifactId) => {
    requireLocalSession();
    if (config.mock) throw new Error('Evidence downloads require the real Education API.');
    const result = await client.experimentArtifactDownload(experimentId, artifactId);
    if (result?.status !== 'available' || typeof result.url !== 'string') throw new Error('This evidence file is not currently available.');
    await shell.openExternal(validateEvidenceDownloadUrl(result.url));
    return { status: 'opened' };
  });
  registerHandle('edge:simulate', async (attemptId, command, confirmation) => {
    if (!client.getSession?.() && !config.mock) throw new Error('Sign in before running a lab simulation.');
    if (typeof attemptId !== 'string' || !attemptId || attemptId.length > 80) throw new Error('Invalid lab attempt.');
    const attempt = await client.getAttempt(attemptId);
    if (attempt?.id !== attemptId || attempt?.status !== 'in_progress') throw new Error('VISTA no longer authorizes this attempt for local simulation.');
    if (!command || !Number.isSafeInteger(command.expiresAt) || command.expiresAt <= Date.now()) throw new Error('Simulation command is expired.');
    const authorization = { allowed: true, attemptId: attempt.id, expiresAt: Math.min(command.expiresAt, Date.now() + 5 * 60_000) };
    return edgeSupervisor.request('simulate', { attempt, authorization, command, confirmation }, 5 * 60_000,
      (frame) => { if (!mainWindow?.isDestroyed()) mainWindow.webContents.send('simulation:frame', frame); });
  });
  registerHandle('edge:cartesian-move', async (position) => {
    requireLocalSession();
    if (!Array.isArray(position) || position.length !== 3 || position.some((value) => typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1)) throw new Error('Cartesian target must contain three finite metre values within the local workspace envelope.');
    return edgeSupervisor.request('cartesian_move', { position }, 30000,
      (frame) => { if (!mainWindow?.isDestroyed()) mainWindow.webContents.send('simulation:frame', frame); });
  });
  registerHandle('cfg:set', (patch = {}) => {
    const activeSession = client.getSession?.();
    const next = { ...config };
    if (typeof patch.rememberedUsername === 'string') next.rememberedUsername = patch.rememberedUsername.slice(0, 80);
    if (patch.deviceMappings !== undefined) next.deviceMappings = normalizeDeviceMappings(patch.deviceMappings);
    if (typeof patch.twinWsUrl === 'string' && process.env.VISTA_TWIN_WS_URL) throw new Error('Twin endpoint is managed by VISTA_TWIN_WS_URL in the operator environment.');
    if (typeof patch.twinWsUrl === 'string') next.twinWsUrl = patch.twinWsUrl.trim() ? validateTwinWsUrl(patch.twinWsUrl) : '';
    config = next;
    fs.mkdirSync(path.dirname(configPath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(configPath(), JSON.stringify({ rememberedUsername: config.rememberedUsername, deviceMappings: config.deviceMappings, twinWsUrl: config.twinWsUrl, mujocoModelPath: config.mujocoModelPath || '', iot: config.iot, runtimeProfile: config.runtimeProfile, roboticsPython: config.roboticsPython, roboticsSource: config.roboticsSource }), { mode: 0o600 });
    fs.chmodSync(configPath(), 0o600);
    client = createClient(config);
    if (activeSession) client.setSession(activeSession);
    return { mock: config.mock, fakeRobot: true, hardwareEnabled: false, deviceMappings: config.deviceMappings, educationApi: config.educationApi, twinWsUrl: config.twinWsUrl, twinWsConfigurationError: config.twinWsConfigurationError, twinWsManagedByEnvironment: Boolean(process.env.VISTA_TWIN_WS_URL), rememberedUsername: config.rememberedUsername, persistentSession: secureStorageAvailable(), runtimeProfile: config.runtimeProfile, roboticsPython: config.roboticsPython ? path.basename(config.roboticsPython) : '', roboticsSource: config.roboticsSource ? path.basename(config.roboticsSource) : '' };
  });

  registerHandle('session:restore', async () => { clearPersistedSession(); activeDraftOwner = null; return { user: null, persistent: secureStorageAvailable() }; });

  const allowed = new Set(['login','setupStudent','changeStudentPassword','recoverStudent','logout','me','listLabs','pythonAssignments','pythonJobs','pythonJob','createPythonJob','cancelPythonJob','submitPythonJob','myRobotExecutions','enrollments','learningPath','history','assignment','startAttempt','getAttempt','getProgram','createProgram','updateProgram','createProgramVersion','submitAttempt','createSchematicExperiment','runSchematic','experimentStatus','experimentEvents','experimentResult','physicalEligibility','activePhysicalExecution','physicalStatus','programVersions','experimentArtifacts','digitalTwinAvailability','issueTwinViewerScope','requestRecordingUpload','experimentRecordings','recordingDownload']);
  registerHandle('api', async (method) => ({ ok: false, error: allowed.has(method) ? 'Student learning workflows are not available in Operator Desktop.' : 'Method not allowed' }));

  registerHandle('draft:load', (assignmentId) => {
    const file = draftPath(assignmentId);
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  });
  registerHandle('draft:save', (assignmentId, draft) => {
    if (!draft || typeof draft !== 'object' || JSON.stringify(draft).length > 2_000_000) throw new Error('Draft is invalid or too large.');
    const file = draftPath(assignmentId);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(draft), { mode: 0o600 });
    return { saved: true };
  });
  registerHandle('asset:twin-urdf', () => fs.readFileSync(path.join(__dirname, 'renderer', 'assets', 'so101', 'urdf', 'so101_new_calib.urdf'), 'utf8'));
  registerHandle('asset:twin-mesh', (filename) => {
    if (typeof filename !== 'string' || !twinMeshFiles.has(filename)) throw new Error('SO-101 mesh is not in the bundled asset list.');
    return fs.readFileSync(path.join(__dirname, 'renderer', 'assets', 'so101', 'meshes', filename));
  });

  mainWindow = new BrowserWindow({
    width: 1320, height: 860, minWidth: 980, minHeight: 680,
    title: windowTitle(buildInfo),
    backgroundColor: '#0c1011',   // same as the page: no white flash while it loads
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true
    }
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://' + path.join(__dirname, 'renderer', 'index.html'))) event.preventDefault();
  });
  mainWindow.on('page-title-updated', (event) => event.preventDefault());   // the title names the build (version + commit); the page may not replace it
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html')).then(() => assignmentDeepLinks.setReady());
});

app.on('window-all-closed', () => app.quit());
let edgeShutdownStarted = false;
app.on('before-quit', (event) => {
  if (edgeShutdownStarted || !edgeSupervisor) return;
  event.preventDefault();
  edgeShutdownStarted = true;
  simWorker?.stop();
  void Promise.resolve(robotStation?.stop?.()).catch(() => {}).then(() => edgeSupervisor.stop()).finally(() => app.quit());
});
