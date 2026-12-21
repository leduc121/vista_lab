// What the Operator's execution view says about a run. Pure: no DOM, no IPC. It reports; it never decides whether a run may start or continue.
export const TELEMETRY_STALE_MS = 1500;
/** After this long without a first sample the agent is taken not to report motion (the installed Station runtime does not). */
export const FIRST_SAMPLE_WAIT_MS = 8000;
export const JOINT_LABELS = { shoulder_pan: 'Xoay vai', shoulder_lift: 'Nâng vai', elbow_flex: 'Khuỷu', wrist_flex: 'Gập cổ tay', wrist_roll: 'Xoay cổ tay', gripper: 'Kẹp' };
export const PHASE_LABELS = { approach: 'Đi từ tư thế hiện tại tới điểm bắt đầu', program: 'Đang chạy chương trình', return: 'Quay về tư thế nghỉ (tư thế lúc bắt đầu)' };

const TERMINAL = { COMPLETED: ['COMPLETED', 'ok', 'Hoàn thành'], STOPPED: ['STOPPED', 'warn', 'Đã dừng'], FAILED: ['FAILED', 'bad', 'Thất bại'], TIMED_OUT: ['FAILED', 'bad', 'Quá thời gian'], NOT_STARTED: ['FAILED', 'warn', 'Không chạy'] };

/** One of CONNECTING, RUNNING, STOPPING, DISCONNECTED, COMPLETED, STOPPED, FAILED, IDLE. */
export function executionState({ running, stopping, last } = {}, telemetry = {}, now = Date.now()) {
  if (running) {
    if (stopping) return { code: 'STOPPING', tone: 'warn', label: 'Đang dừng…' };
    if (!telemetry.sample) {
      if (now - telemetry.startedAt > FIRST_SAMPLE_WAIT_MS) return { code: 'RUNNING', tone: 'warn', label: 'Đang chạy · không có dữ liệu chuyển động' };
      return { code: 'CONNECTING', tone: 'warn', label: 'Đang kết nối robot…' };
    }
    if (!(telemetry.ageMs <= TELEMETRY_STALE_MS)) return { code: 'DISCONNECTED', tone: 'bad', label: 'Mất dữ liệu từ robot' };
    return { code: 'RUNNING', tone: 'live', label: 'Đang chạy' };
  }
  if (!last) return { code: 'IDLE', tone: '', label: 'Chưa chạy' };
  const [code, tone, label] = TERMINAL[last.state] || ['FAILED', 'bad', last.state || 'Không chạy'];
  return { code, tone, label };
}

/** Where the pose on screen comes from and whether it is current. A frozen or missing pose is never presented as live. */
export function dataSource(state, telemetry = {}) {
  const sample = telemetry.sample;
  if (!sample) return { label: state.code === 'CONNECTING' ? 'Chờ dữ liệu từ robot' : 'Không có dữ liệu chuyển động từ Edge runtime (runtime trên máy chưa phát telemetry, hoặc lượt chạy không bắt đầu). Nút "Phát lại" chỉ chiếu KẾ HOẠCH đã duyệt.', live: false };
  const origin = sample.source === 'so101-follower' ? 'ENCODER FOLLOWER SO-101' : 'FOLLOWER GIẢ (không phải robot thật)';
  if (state.code === 'RUNNING') return { label: `TRỰC TIẾP · ${origin}`, live: true };
  return { label: `ĐỨNG YÊN · tư thế đọc lần cuối · ${origin}`, live: false };
}

/** A stored encoder pose shown while no telemetry has arrived yet: always labelled as not live. */
export function lastPoseLabel(known) {
  const when = Number.isFinite(known?.at) ? new Date(known.at).toLocaleTimeString('vi-VN') : '';
  return `TƯ THẾ ĐỌC LẦN CUỐI${when ? ` lúc ${when}` : ''} · CHƯA PHẢI TELEMETRY TRỰC TIẾP`;
}

/** Commanded target (the approved program's expected motion) beside the measured reading of the same control tick. No accuracy figure is derived. */
export function jointRows(sample) {
  const text = (name, value) => (Number.isFinite(value) ? `${value.toFixed(1)}${name === 'gripper' ? ' %' : '°'}` : '—');
  return Object.keys(JOINT_LABELS).map((name) => ({ name, label: JOINT_LABELS[name], commanded: text(name, sample?.commanded?.[name]), measured: text(name, sample?.measured?.[name]) }));
}

export function progressText(sample, steps) {
  if (!sample) return '';
  if (sample.phase !== 'program' || sample.step === null) return PHASE_LABELS[sample.phase] || '';
  return `Lệnh ${sample.step + 1}/${steps?.length ?? '?'}`;
}

export function stepText(step) {
  if (step.op === 'home') return 'Về HOME (giữa dải, không phải tư thế nghỉ)';
  if (step.op === 'wait') return `Chờ ${step.seconds} s`;
  if (step.op === 'gripper') return `Kẹp ${step.percent}% trong ${step.duration_s} s`;
  return `${JOINT_LABELS[step.joint] || step.joint} → ${step.degrees}° trong ${step.duration_s} s`;
}

const ARM = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];
const HOME_SECONDS = 3;   // vista_edge.plan.HOME_S

/** The approved plan as the executor steps it: linear from the previous commanded pose, starting at home. This is the plan, not what a robot did. */
export function plannedTimeline(steps) {
  let pose = Object.fromEntries(ARM.map((name) => [name, 0])), t = 0;
  const segments = [];
  (steps || []).forEach((step, index) => {
    const to = { ...pose };
    let duration;
    if (step?.op === 'home') { duration = HOME_SECONDS; for (const name of ARM) to[name] = 0; }
    else if (step?.op === 'wait') duration = Number(step.seconds);
    else if (step?.op === 'gripper') { duration = Number(step.duration_s); to.gripper = Number(step.percent); }
    else if (step?.op === 'move_joint' && ARM.includes(step.joint)) { duration = Number(step.duration_s); to[step.joint] = Number(step.degrees); }
    if (!(duration > 0) || ARM.some((name) => !Number.isFinite(to[name]))) return;
    segments.push({ index, t0: t, t1: t + duration, from: pose, to });
    t += duration; pose = to;
  });
  return { segments, duration: t };
}

function plannedAt(timeline, t) {
  const last = timeline.segments[timeline.segments.length - 1];
  const segment = timeline.segments.find((s) => t < s.t1) || last;
  const k = Math.min(1, Math.max(0, (t - segment.t0) / (segment.t1 - segment.t0)));
  const commanded = Object.fromEntries(ARM.map((name) => [name, segment.from[name] + (segment.to[name] - segment.from[name]) * k]));
  return { measured: null, commanded, phase: 'program', step: segment.index };
}

function recordedAt(samples, t) {
  let i = 0;
  while (i + 1 < samples.length && samples[i + 1].t <= t) i += 1;
  const a = samples[i], b = samples[i + 1];
  if (!b || t <= a.t) return { measured: a.measured, commanded: a.commanded, phase: a.phase, step: a.step };
  const k = Math.min(1, (t - a.t) / (b.t - a.t));
  const mix = (x, y) => Object.fromEntries(Object.keys(x || {}).map((name) => [name, Number.isFinite(y?.[name]) ? x[name] + (y[name] - x[name]) * k : x[name]]));
  return { measured: mix(a.measured, b.measured), commanded: mix(a.commanded, b.commanded), phase: a.phase, step: a.step };
}

/**
 * What the Operator can play back after a run: the recorded measurement when the agent reported any, otherwise the approved plan, labelled as a plan.
 * `at(t)` gives `{measured, commanded, phase, step}`; `measured` is null for a plan. Returns null when there is nothing to show.
 */
export function replaySource({ recording, steps, state } = {}) {
  const samples = Array.isArray(recording?.samples) ? recording.samples.filter((s) => Number.isFinite(s?.t)) : [];
  if (samples.length) {
    const origin = samples[0].source === 'so101-follower' ? 'ENCODER FOLLOWER SO-101' : 'FOLLOWER GIẢ (không phải robot thật)';
    const partial = state && state !== 'COMPLETED' ? ` · lượt chạy ${state}: chỉ tới điểm đã ghi` : '';
    return { kind: 'measured', duration: samples[samples.length - 1].t, at: (t) => recordedAt(samples, t), label: `REPLAY DỮ LIỆU ĐO · ${origin}${partial}` };
  }
  const timeline = plannedTimeline(steps);
  if (!timeline.segments.length) return null;
  const note = state && state !== 'COMPLETED' ? ` · lượt chạy ${state}, robot chưa chắc đã thực hiện đủ` : '';
  return { kind: 'planned', duration: timeline.duration, at: (t) => plannedAt(timeline, t),
    label: `REPLAY KẾ HOẠCH đã duyệt · không phải dữ liệu đo từ robot (runtime không gửi telemetry)${note}` };
}

/**
 * Which command is executing, which are done and which one failed, from what the Edge reported. Never from a clock.
 * `sample` is the last telemetry of this execution; `last` its result once it ended. Preparation (approach) and the return mark nothing as running.
 */
export function commandMarks({ running, sample, last, count }) {
  const inProgram = sample?.phase === 'program' && Number.isInteger(sample.step) && sample.step >= 0 && sample.step < count;
  if (running) return { current: inProgram ? sample.step : null, done: inProgram ? sample.step : sample?.phase === 'return' ? count : 0, failed: null };
  if (last?.state === 'COMPLETED') return { current: null, done: count, failed: null };
  const done = Number.isInteger(last?.stepsDone) ? Math.min(last.stepsDone, count) : inProgram ? sample.step : 0;
  return { current: null, done, failed: last && last.state !== 'STOPPED' && inProgram ? sample.step : null };
}

export const SOURCE_REASONS = {
  no_source: 'Máy chủ không gửi mã nguồn của lượt này.',
  source_mismatch: 'Mã nguồn nhận được không khớp SHA-256 của bản đã duyệt.',
  steps_differ: 'Chạy lại mã nguồn cho ra lệnh khác kế hoạch đã duyệt (ví dụ có yếu tố ngẫu nhiên).',
  sandbox_unavailable: 'Máy này không chạy được sandbox để đọc dòng lệnh.',
};
