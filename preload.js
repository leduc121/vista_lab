const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vista', Object.freeze({
  call: (method, ...args) => ipcRenderer.invoke('api', method, ...args),
  getCfg: () => ipcRenderer.invoke('cfg:get'),
  setCfg: (config) => ipcRenderer.invoke('cfg:set', config),
  restoreSession: () => ipcRenderer.invoke('session:restore'),
  onAssignmentDeepLink: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, assignmentId) => callback(assignmentId);
    ipcRenderer.on('assignment:open', listener);
    return () => ipcRenderer.removeListener('assignment:open', listener);
  },
  edgeStatus: () => ipcRenderer.invoke('edge:status'),
  listPolicies: () => ipcRenderer.invoke('policy:list'),
  inspectPolicy: (repositoryId, revision) => ipcRenderer.invoke('policy:inspect', repositoryId, revision),
  importPolicy: (repositoryId, revision) => ipcRenderer.invoke('policy:import', repositoryId, revision),
  loadPolicy: (policyId, device) => ipcRenderer.invoke('policy:load', policyId, device),
  unloadPolicy: () => ipcRenderer.invoke('policy:unload'),
  stopPolicy: () => ipcRenderer.invoke('policy:stop'),
  runPolicy: (prompt, experiment) => ipcRenderer.invoke('policy:run', prompt, experiment),
  onPolicyProgress: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('policy:progress', listener);
    return () => ipcRenderer.removeListener('policy:progress', listener);
  },
  onPolicyFrame: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, frame) => callback(frame);
    ipcRenderer.on('policy:frame', listener);
    return () => ipcRenderer.removeListener('policy:frame', listener);
  },
  aiStatus: () => ipcRenderer.invoke('ai:status'),
  aiModels: (options) => ipcRenderer.invoke('ai:models', options),
  aiModelDownload: (repo) => ipcRenderer.invoke('ai:model-download', repo),
  aiModelDownloadCancel: () => ipcRenderer.invoke('ai:model-download-cancel'),
  aiModelVerify: (repo) => ipcRenderer.invoke('ai:model-verify', repo),
  aiPlan: (request) => ipcRenderer.invoke('ai:plan', request),
  aiDetect: (request) => ipcRenderer.invoke('ai:detect', request),
  aiVerify: (request) => ipcRenderer.invoke('ai:verify', request),
  aiDetectStop: () => ipcRenderer.invoke('ai:detect-stop'),
  aiCancel: () => ipcRenderer.invoke('ai:cancel'),
  aiPose: () => ipcRenderer.invoke('ai:pose'),
  aiCalibrationBegin: () => ipcRenderer.invoke('ai:calibration-begin'),
  aiCalibrationPoint: (pixel, index) => ipcRenderer.invoke('ai:calibration-point', pixel, index),
  aiCalibrationUndo: () => ipcRenderer.invoke('ai:calibration-undo'),
  aiCalibrationReset: () => ipcRenderer.invoke('ai:calibration-reset'),
  aiOffsetsGet: () => ipcRenderer.invoke('ai:offsets-get'),
  aiOffsetsSave: (offsets) => ipcRenderer.invoke('ai:offsets-save', offsets),
  aiCalibrationSave: (request) => ipcRenderer.invoke('ai:calibration-save', request),
  aiStart: (planId, supported, options) => ipcRenderer.invoke('ai:start', planId, supported, options),
  aiRolloutFrames: (seq, frames, meta) => ipcRenderer.invoke('ai:rollout-frames', seq, frames, meta),
  onAiRolloutNeed: (callback) => {
    const listener = (_event, seq) => callback(seq);
    ipcRenderer.on('ai:rollout-need', listener);
    return () => ipcRenderer.removeListener('ai:rollout-need', listener);
  },
  aiRunStatus: () => ipcRenderer.invoke('ai:run-status'),
  aiStop: () => ipcRenderer.invoke('ai:stop'),
  onAiProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('ai:progress', listener);
    return () => ipcRenderer.removeListener('ai:progress', listener);
  },
  vlaStatus: () => ipcRenderer.invoke('vla:status'),
  vlaImport: (repo, revision) => ipcRenderer.invoke('vla:import', repo, revision),
  vlaRun: (request) => ipcRenderer.invoke('vla:run', request),
  vlaCancel: () => ipcRenderer.invoke('vla:cancel'),
  onVlaProgress: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('vla:progress', listener);
    return () => ipcRenderer.removeListener('vla:progress', listener);
  },
  edgeDiagnostics: () => ipcRenderer.invoke('edge:diagnostics'),
  operatorLogin: (credentials) => ipcRenderer.invoke('operator:login', credentials),
  operatorLogout: () => ipcRenderer.invoke('operator:logout'),
  operatorStatus: () => ipcRenderer.invoke('operator:status'),
  operatorRestore: () => ipcRenderer.invoke('operator:restore'),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  operatorModels: () => ipcRenderer.invoke('operator:models'),
  onboardingStatus: () => ipcRenderer.invoke('onboarding:status'),
  onboardingSaveDevices: (req) => ipcRenderer.invoke('onboarding:save-devices', req),
  onboardingImportCalibration: (req) => ipcRenderer.invoke('onboarding:import-calibration', req),
  onboardingFinalize: (req) => ipcRenderer.invoke('onboarding:finalize', req),
  lelabStatus: () => ipcRenderer.invoke('lelab:status'),
  programStatus: () => ipcRenderer.invoke('program:status'),
  programTelemetry: () => ipcRenderer.invoke('program:telemetry'),
  programRecording: () => ipcRenderer.invoke('program:recording'),
  programHistory: () => ipcRenderer.invoke('program:history'),
  programSession: () => ipcRenderer.invoke('program:session'),
  programList: () => ipcRenderer.invoke('program:list'),
  programStart: (id, confirmed) => ipcRenderer.invoke('program:start', id, confirmed),
  programRerun: (id, confirmed) => ipcRenderer.invoke('program:rerun', id, confirmed),
  programSource: (id) => ipcRenderer.invoke('program:source', id),
  programReadiness: () => ipcRenderer.invoke('program:readiness'),
  programReadinessCheck: (supported) => ipcRenderer.invoke('program:readiness-check', supported),
  programPreflight: () => ipcRenderer.invoke('program:preflight'),
  programStop: () => ipcRenderer.invoke('program:stop'),
  // Robot Setup: configuration of this station's Robot Resource binding. No channel moves or opens the robot.
  setup: Object.freeze(Object.fromEntries(['status', 'login', 'logout', 'resources', 'enroll', 'acceptance', 'check-sessions', 'suspend-current', 'resume-current',
    'preflight', 'apply', 'restore', 'enable-physical', 'worker-start', 'worker-stop', 'auto-prepare', 'auto-start', 'auto-status', 'auto-cancel', 'auto-diagnostics', 'auto-station', 'auto-unbind', 'auto-resume', 'resume-session', 'open-dashboard'].map((name) => [name.replace(/-([a-z])/g, (_, c) => c.toUpperCase()), (value) => ipcRenderer.invoke(`setup:${name}`, value)]))),
  lelabStart: (confirmed) => ipcRenderer.invoke('lelab:start', confirmed),
  lelabPrewarm: () => ipcRenderer.invoke('lelab:prewarm'),
  lelabArm: (confirmed) => ipcRenderer.invoke('lelab:arm', confirmed),
  lelabDisarm: () => ipcRenderer.invoke('lelab:disarm'),
  lelabShow: (bounds) => ipcRenderer.invoke('lelab:show', bounds),
  lelabBounds: (bounds) => ipcRenderer.invoke('lelab:bounds', bounds),
  lelabHide: () => ipcRenderer.invoke('lelab:hide'),
  lelabStop: () => ipcRenderer.invoke('lelab:stop'),
  selectRoboticsPython: () => ipcRenderer.invoke('runtime:select-python'),
  selectRoboticsSource: () => ipcRenderer.invoke('runtime:select-source'),
  setRuntimeProfile: (profile) => ipcRenderer.invoke('runtime:profile', profile),
  recordingList: () => ipcRenderer.invoke('recording:list'),
  recordingGet: (episodeId) => ipcRenderer.invoke('recording:get', episodeId),
  recordingStart: (params) => ipcRenderer.invoke('recording:start', params),
  recordingStop: () => ipcRenderer.invoke('recording:stop'),
  recordingCancel: () => ipcRenderer.invoke('recording:cancel'),
  recordingUpload: (episodeId) => ipcRenderer.invoke('recording:upload', episodeId),
  onRecordingProgress: (callback) => { if (typeof callback !== 'function') return () => {}; const listener = (_event, progress) => callback(progress); ipcRenderer.on('recording:progress', listener); return () => ipcRenderer.removeListener('recording:progress', listener); },
  onRecordingEnded: (callback) => { if (typeof callback !== 'function') return () => {}; const listener = (_event, result) => callback(result); ipcRenderer.on('recording:ended', listener); return () => ipcRenderer.removeListener('recording:ended', listener); },
  edgePorts: () => ipcRenderer.invoke('edge:ports'),
  edgeConnect: (selection) => ipcRenderer.invoke('edge:connect', selection),
  edgeDisconnect: (selection) => ipcRenderer.invoke('edge:disconnect', selection),
  edgeJointState: (role, slot) => ipcRenderer.invoke('edge:joint-state', role, slot),
  edgeCalibrationStatus: () => ipcRenderer.invoke('edge:calibration-status'),
  edgeCalibrationProfiles: (role) => ipcRenderer.invoke('edge:calibration-profiles', role),
  edgeCalibrationStart: (params) => ipcRenderer.invoke('edge:calibration-start', params),
  edgeCalibrationCompleteStep: () => ipcRenderer.invoke('edge:calibration-complete-step'),
  edgeCalibrationStop: () => ipcRenderer.invoke('edge:calibration-stop'),
  physicalCommissioningStatus: () => ipcRenderer.invoke('edge:physical-status'),
  physicalCommissioningArm: (ttlSeconds, confirmed) => ipcRenderer.invoke('edge:physical-arm', ttlSeconds, confirmed),
  physicalCommissioningDisarm: () => ipcRenderer.invoke('edge:physical-disarm'),
  teleopStatus: () => ipcRenderer.invoke('edge:teleop-status'),
  safetyStatus: () => ipcRenderer.invoke('edge:safety-status'),
  safetyEmergencyStop: () => ipcRenderer.invoke('edge:safety-estop'),
  safetyReset: (confirmed) => ipcRenderer.invoke('edge:safety-reset', confirmed),
  teleopConfigurePair: (pairId, confirmed) => ipcRenderer.invoke('edge:teleop-configure', pairId, confirmed),
  teleopEnable: (pairId, confirmed) => ipcRenderer.invoke('edge:teleop-enable', pairId, confirmed),
  teleopDeadman: (pairId, held, confirmed) => ipcRenderer.invoke('edge:teleop-deadman', pairId, held, confirmed),
  teleopDisable: (pairId) => ipcRenderer.invoke('edge:teleop-disable', pairId),
  teleopStep: (frame) => ipcRenderer.invoke('edge:teleop-step', frame),
  teleopEmergencyStop: (pairId) => ipcRenderer.invoke('edge:teleop-estop', pairId),
  teleopReset: (pairId, confirmed) => ipcRenderer.invoke('edge:teleop-reset', pairId, confirmed),
  teleopDisconnect: (pairId) => ipcRenderer.invoke('edge:teleop-disconnect', pairId),
  provisioningStatus: () => ipcRenderer.invoke('provisioning:status'),
  createEnrollmentKey: () => ipcRenderer.invoke('provisioning:create-key'),
  enrollDevice: (code) => ipcRenderer.invoke('provisioning:enroll', code),
  refreshDeviceProvisioning: () => ipcRenderer.invoke('provisioning:refresh'),
  iotProvisioningStatus: () => ipcRenderer.invoke('iot:status'),
  selectIotCredential: (kind) => ipcRenderer.invoke('iot:select-file', kind),
  connectIotRuntime: (confirmed) => ipcRenderer.invoke('iot:runtime-connect', { confirmed: confirmed === true }),
  disconnectIotRuntime: () => ipcRenderer.invoke('iot:runtime-disconnect'),
  openExperimentEvidence: (experimentId, artifactId) => ipcRenderer.invoke('evidence:open', experimentId, artifactId),
  runSimulation: (attemptId, command, confirmation) => ipcRenderer.invoke('edge:simulate', attemptId, command, confirmation),
  moveCartesianSimulation: (position) => ipcRenderer.invoke('edge:cartesian-move', position),
  cancelSimulation: () => ipcRenderer.invoke('edge:cancel-simulation'),
  pauseSimulation: () => ipcRenderer.invoke('edge:pause-simulation'),
  resumeSimulation: () => ipcRenderer.invoke('edge:resume-simulation'),
  selectMuJoCoModel: () => ipcRenderer.invoke('simulation:select-model'),
  onSimulationFrame: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, frame) => callback(frame);
    ipcRenderer.on('simulation:frame', listener);
    return () => ipcRenderer.removeListener('simulation:frame', listener);
  },
  loadDraft: (assignmentId) => ipcRenderer.invoke('draft:load', assignmentId),
  saveDraft: (assignmentId, draft) => ipcRenderer.invoke('draft:save', assignmentId, draft),
  loadTwinUrdf: () => ipcRenderer.invoke('asset:twin-urdf'),
  loadTwinMesh: (filename) => ipcRenderer.invoke('asset:twin-mesh', filename)
}));
