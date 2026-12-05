// What the Operator's execution view says about a run. Pure: no DOM, no IPC. It reports; it never decides whether a run may start or continue.
export const TELEMETRY_STALE_MS = 1500;
/** After this long without a first sample the agent is taken not to report motion (the installed Station runtime does not). */
export const FIRST_SAMPLE_WAIT_MS = 8000;
export const JOINT_LABELS = { shoulder_pan: 'Xoay vai', shoulder_lift: 'Nâng vai', elbow_flex: 'Khuỷu', wrist_flex: 'Gập cổ tay', wrist_roll: 'Xoay cổ tay', gripper: 'Kẹp' };
export const PHASE_LABELS = { approach: 'Đi từ tư thế hiện tại tới điểm bắt đầu', program: 'Đang chạy chương trình', return: 'Quay về tư thế ban đầu' };

const TERMINAL = { COMPLETED: ['COMPLETED', 'ok', 'Hoàn thành'], STOPPED: ['STOPPED', 'warn', 'Đã dừng'], FAILED: ['FAILED', 'bad', 'Thất bại'], TIMED_OUT: ['FAILED', 'bad', 'Quá thời gian'] };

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
  if (!sample) return { label: state.code === 'CONNECTING' ? 'Chờ dữ liệu từ robot' : 'Không có dữ liệu chuyển động (agent cũ hoặc lượt chạy không bắt đầu)', live: false };
  const origin = sample.source === 'so101-follower' ? 'ENCODER FOLLOWER SO-101' : 'FOLLOWER GIẢ (không phải robot thật)';
  if (state.code === 'RUNNING') return { label: `TRỰC TIẾP · ${origin}`, live: true };
  return { label: `ĐỨNG YÊN · tư thế đọc lần cuối · ${origin}`, live: false };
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
  if (step.op === 'home') return 'Về home';
  if (step.op === 'wait') return `Chờ ${step.seconds} s`;
  if (step.op === 'gripper') return `Kẹp ${step.percent}% trong ${step.duration_s} s`;
  return `${JOINT_LABELS[step.joint] || step.joint} → ${step.degrees}° trong ${step.duration_s} s`;
}
