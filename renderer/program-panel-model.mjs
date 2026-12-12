// What the Operator reads before confirming an approved program. Pure: no DOM, no IPC.
const RESULT_TEXT = {
  STOP_REQUESTED: 'Đã dừng theo yêu cầu Stop (Operator, Instructor, hết Lab Session hoặc mất kết nối server).',
  START_POSE_NOT_HOME: 'Tay robot chưa ở tư thế home. Torque không được bật. Đưa tay về home bằng tay rồi xin duyệt lại.',
  TRACKING_ERROR: 'Khớp không đi theo lệnh. Đã tắt torque. Kiểm tra vật cản, cáp và nguồn trước khi thử lại.',
  OUTSIDE_COMMISSIONED_LIMITS: 'Chương trình vượt giới hạn khớp hoặc tốc độ đã nghiệm thu cho robot này.',
  PHYSICAL_DRIVER_NOT_COMMISSIONED: 'Máy này chưa được commissioning cho robot thật.',
  CALIBRATION_CHANGED: 'File hiệu chuẩn không đúng bản đã chốt.',
  MOTOR_BUSY: 'Cổng motor đang bị tiến trình khác giữ (Teleoperation hoặc script).',
  ROBOT_NOT_CONNECTED: 'Không thấy đúng follower đã đăng ký.',
  NOT_APPROVED: 'Không còn phê duyệt hợp lệ cho đúng chương trình này.',
  RUN_TIMEOUT: 'Quá thời gian chạy cho phép.',
};

export const resultText = (code) => (code ? RESULT_TEXT[code] || code : '');

export function simulationText(simulation) {
  if (!simulation) return 'KHÔNG CÓ bằng chứng mô phỏng lúc nộp bài';
  const parts = [simulation.engine || 'engine không rõ'];
  if (Number.isFinite(simulation.durationS)) parts.push(`${simulation.durationS} s`);
  if (Number.isFinite(simulation.maxTrackingErrorDeg)) parts.push(`sai số lớn nhất ${simulation.maxTrackingErrorDeg}°`);
  if (Number.isFinite(simulation.collisions)) parts.push(`va chạm ${simulation.collisions}`);
  return `${simulation.ok ? 'ĐẠT' : 'KHÔNG ĐẠT'} (${parts.join(', ')})`;
}

const when = (value) => (value ? new Date(value).toLocaleString('vi-VN') : '—');
const short = (hash) => (typeof hash === 'string' ? hash.slice(0, 12) : '—');

/** Label/value pairs of one approved program. */
export function programFacts(program) {
  const c = program.context || {};
  return [
    ['Mã lệnh', String(program.id || '—').slice(0, 8)],
    ['Học sinh', c.studentName ? `${c.studentName}${c.studentCode ? ` · ${c.studentCode}` : ''}` : '—'],
    ['Khoá / Lớp', [c.courseTitle, c.classroomName].filter(Boolean).join(' / ') || '—'],
    ['Bài tập', c.assignmentTitle || '—'],
    ['Bản đã nộp', `phiên bản ${c.versionNumber ?? '—'} · mã nguồn ${short(c.sourceSha256)} · kế hoạch ${short(program.planSha256)} · nộp ${when(c.submittedAt)}`],
    ['Robot', c.robot ? `${c.robot.name} · ${c.robot.serialNo}${c.robot.model ? ` · ${c.robot.model}` : ''}` : program.robotId || '—'],
    ['Mô phỏng', simulationText(c.simulation)],
    ['Phê duyệt', c.approvedBy ? `${c.approvedBy} · ${when(c.approvedAt)} · bắt đầu trước ${when(program.startBefore)}` : '—'],
    ['Chế độ', program.physical ? 'ROBOT THẬT — tay robot sẽ chuyển động' : 'Follower giả — không điều khiển motor'],
  ];
}

/** Why Start is not offered, or '' when it is. */
export function startBlocker(program, { running, commissioned, posed, supported, now = Date.now() } = {}) {
  if (program.otherResource) return 'Station đang gắn với Robot Resource khác. Xem Thiết lập robot.';
  if (!program.valid) return 'Kế hoạch không hợp lệ hoặc không khớp dấu vân tay đã duyệt.';
  if (!program.context) return 'Không có thông tin học sinh/bài tập từ server.';
  if (running) return 'Đang có một chương trình chạy.';
  if (program.startBefore && !(Date.parse(program.startBefore) > now)) return 'Phê duyệt đã hết hạn bắt đầu.';
  if (program.physical && !commissioned) return 'Máy này chưa được commissioning cho robot thật.';
  if (program.physical && !posed) return 'Cần kiểm tra tư thế (torque tắt) đạt trong 60 giây gần nhất.';
  if (program.physical && !supported) return 'Cần xác nhận tay robot đang được đỡ cơ học.';
  return '';
}

export function preflightText(report) {
  if (!report) return 'Chưa kiểm tra tư thế.';
  if (report.code) return `Không đọc được tư thế: ${report.code}: ${resultText(report.code)}`;
  if (report.ok) return `Tư thế home ĐẠT (sai lệch ≤ ${report.tolerance}). Giữ nguyên tay và bấm Start.`;
  return `CHƯA ở home: ${Object.entries(report.away || {}).map(([joint, value]) => `${joint} ${value}`).join(', ')}. Đỡ tay và đưa về home bằng tay (torque đang tắt); robot không tự di chuyển.`;
}
