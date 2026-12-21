/**
 * One camera configuration for the whole station: Head and Wrist, chosen by the Operator from the cameras that are really connected, remembered, and read by every
 * screen that shows or uses a camera (Vision + FK/IK, ACT, SmolVLA, Devices & Station). Nothing here names a maker, model or USB id: a camera is whatever the
 * browser lists, told apart by its device id and by the name and USB id (vid:pid) in its label, never by its position in the list (/dev/video0, /dev/video2, ...).
 * The browser does not expose a serial number, so two cameras of the same model with a changed device id are reported as ambiguous instead of being guessed.
 * This file has no DOM access so it can be tested directly.
 */
export const CONFIG_KEY = 'vista.camera.v2';
const LEGACY_EXPOSURE_KEY = 'vista.ai.camera.v1';
const LEGACY_SETUP_KEY = 'vista.ai.setup.v1';

/** "Name (vid:pid)" is how the browser labels a USB camera; the id is optional because not every device has one. */
export function parseLabel(label) {
  const text = String(label || '').trim();
  const match = /^(.*?)\s*\(([0-9a-f]{4}:[0-9a-f]{4})\)\s*$/i.exec(text);
  return match ? { name: match[1].trim() || text, vidpid: match[2].toLowerCase() } : { name: text, vidpid: '' };
}

/** What the Operator reads in a list: the device name and its USB id. */
export const describe = (selection) => (selection?.name ? (selection.vidpid ? `${selection.name} · ${selection.vidpid}` : selection.name) : '');

/** Stable key of one camera (not of one connection): used for its exposure and to tell the Head camera a calibration belongs to. */
export const identityOf = (selection) => (selection?.name ? `${selection.name}|${selection.vidpid || ''}` : '');

/** A saved choice from a device the browser listed. */
export const selectionOf = (device) => ({ deviceId: device.deviceId, ...parseLabel(device.label) });

/** The role a stream slot plays: the Wrist camera, or the Head camera for every other slot (top, front, ...). */
export const roleOf = (slot) => (slot === 'wrist' || slot === 'handeye' ? 'wrist' : 'head');

const clean = (value) => (value && typeof value === 'object' && typeof value.name === 'string' && value.name
  ? { deviceId: String(value.deviceId || ''), name: value.name.slice(0, 120), vidpid: /^[0-9a-f]{4}:[0-9a-f]{4}$/.test(value.vidpid || '') ? value.vidpid : '' } : null);

/** The saved configuration. Settings of the previous version (exposure per label, the Head camera a calibration was made with) are carried over once. */
export function load(storage) {
  try {
    const saved = JSON.parse(storage.getItem(CONFIG_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      const exposure = {};
      for (const [key, value] of Object.entries(saved.exposure || {})) if (Number.isFinite(Number(value)) && Number(value) > 0) exposure[key] = Number(value);
      return { head: clean(saved.head), wrist: clean(saved.wrist), exposure };
    }
  } catch { /* unreadable: start from the previous version's settings */ }
  const config = { head: null, wrist: null, exposure: {} };
  try {
    for (const [label, value] of Object.entries(JSON.parse(storage.getItem(LEGACY_EXPOSURE_KEY) || '{}'))) {
      const id = identityOf(parseLabel(label));
      if (id && Number(value?.exposureTime) > 0) config.exposure[id] = Number(value.exposureTime);
    }
    const label = JSON.parse(storage.getItem(LEGACY_SETUP_KEY) || '{}').calibrationCamera;
    if (label) config.head = { deviceId: '', ...parseLabel(label) };         // the camera the saved calibration was made with
  } catch { /* nothing to carry over */ }
  return config;
}

export function save(storage, config) {
  try { storage.setItem(CONFIG_KEY, JSON.stringify({ head: config.head, wrist: config.wrist, exposure: config.exposure })); } catch { /* the choice lasts for this session */ }
}

/**
 * Which connected device is the saved choice? The same device id first; otherwise the one device with the same name and USB id (a device id can change when the
 * browser's profile is reset). Several matching devices are never guessed between, and a missing one is never replaced by another camera.
 * @returns {{status: 'none'|'ok'|'missing'|'ambiguous', device: object|null}}
 */
export function resolve(selection, devices) {
  if (!selection) return { status: 'none', device: null };
  // On Linux the browser derives a device id from the /dev/videoN node: after a replug ANOTHER camera can get that node, so an id only counts while the name and USB id still agree.
  const byId = selection.deviceId && devices.find((d) => d.deviceId === selection.deviceId && (!d.label || identityOf(parseLabel(d.label)) === identityOf(selection)));
  if (byId) return { status: 'ok', device: byId };
  const same = devices.filter((d) => identityOf(parseLabel(d.label)) === identityOf(selection));
  if (same.length === 1) return { status: 'ok', device: same[0] };
  return { status: same.length > 1 ? 'ambiguous' : 'missing', device: null };
}

/** One line for Devices & Station: the saved choice, as it is now. */
export function summary(config, devices = null) {
  const part = (label, selection, none) => {
    if (!selection) return `${label}: ${none}`;
    const state = devices ? resolve(selection, devices).status : 'ok';
    return `${label}: ${describe(selection)}${state === 'missing' ? ' (đã ngắt)' : state === 'ambiguous' ? ' (nhiều thiết bị trùng, chọn lại)' : ''}`;
  };
  return `${part('Head', config.head, 'chưa chọn')} · ${part('Wrist', config.wrist, 'không sử dụng')}`;
}

/** Exposure the Operator set for this camera, or null to leave the camera on its own (automatic) exposure. */
export const exposureFor = (config, selection) => config.exposure[identityOf(selection)] ?? null;
export function setExposure(config, selection, value) {
  const id = identityOf(selection);
  if (!id) return;
  if (Number(value) > 0) config.exposure[id] = Number(value); else delete config.exposure[id];
}
