// Pure view rules of the Robot Control Station page (display only: nothing here arms, gates or moves anything).
const PLACEHOLDER = {
  STARTING: 'Đang khởi động LeLab… giao diện sẽ tự hiện khi sẵn sàng (chưa điều khiển motor).',
  RUNNING: 'Đang mở giao diện LeLab…',
  ERROR: 'LeLab không khởi động được — bấm "Khởi động" để thử lại.',
  STOPPED: 'Robot Control Station chưa chạy — bấm "Khởi động" (chưa điều khiển motor).'
};

export function stationView(status, shown) {
  const service = status?.service;
  const state = service?.state || 'STOPPED';
  const running = state === 'RUNNING';
  const refused = service?.guard?.refusals ? service.guard.lastRefusal : null;
  const detail = service?.guard?.detail ? ` — ${service.guard.detail}` : '';
  const hint = refused === 'OUT_OF_RANGE' ? 'Leader đang vượt dải calibration của Follower ở khớp nêu trên: đưa khớp đó rời khỏi điểm chặn cuối.' : refused === 'FIRST_STEP_TOO_LARGE' ? 'Hai tay đang lệch quá xa: đưa Leader gần đúng tư thế Follower.' : 'Kiểm tra khớp có bị cản không và tư thế hai tay.';
  const recovery = running && !status?.armed && refused
    ? `Action Guard đã dừng teleoperation (${refused}${detail}), torque đã tắt. ${hint} Rồi bấm "Cho phép điều khiển motor" và Start Teleoperation lại.`
    : '';
  return { attach: running && !shown, detach: !running && shown, startDisabled: running && shown, placeholder: PLACEHOLDER[state] || PLACEHOLDER.STOPPED, recovery };
}
