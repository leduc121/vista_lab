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
  // the server refused to hand the program over: nothing moved
  SUBMISSION_CHANGED: 'Bài nộp không còn đúng bản đã được duyệt nên phê duyệt bị hủy. Robot không chạy. Nhờ Instructor xem lại và duyệt lại.',
  SUBMISSION_SUPERSEDED: 'Học sinh đã nộp bản mới hơn nên phê duyệt cũ bị hủy. Robot không chạy. Nhờ Instructor duyệt bản mới.',
  STUDENT_NOT_ACTIVE: 'Học sinh không còn hoạt động trong lớp nên phê duyệt bị hủy. Robot không chạy.',
  ROBOT_BUSY: 'Robot đang chạy một chương trình khác. Đợi chương trình đó kết thúc rồi bấm chạy lại.',
  NOT_CLAIMABLE: 'Lệnh này không còn chờ chạy (đã thu hồi, đã chạy hoặc thiết bị khác đã nhận). Bấm Tải lại danh sách.',
  LAB_SESSION_REQUIRED: 'Lab Session của lệnh này đã kết thúc. Nhờ Instructor mở phiên mới và duyệt lại.',
  REVIEW_REVOKED: 'Instructor đã đổi kết quả duyệt chương trình này (yêu cầu sửa hoặc từ chối) nên phê duyệt bị hủy. Robot không chạy.',
  RERUN_REVOKED: 'Instructor đã thu hồi quyền chạy lại. Robot không chạy.',
  CLAIM_REFUSED: 'Máy chủ từ chối giao chương trình này. Robot không chạy. Bấm Tải lại danh sách để xem trạng thái mới nhất.',
};

/** Where a program came from. Anything that is not explicitly a Coding Studio request is an Assignment submission, so an older server's rows keep their meaning. */
export const SOURCE_LABELS = { ASSIGNMENT: 'Assignment', CODING_STUDIO: 'Coding Studio' };
export const sourceOf = (item) => ((item?.sourceType || item?.context?.sourceType) === 'CODING_STUDIO' ? 'CODING_STUDIO' : 'ASSIGNMENT');
/** The title the Operator sees: the assignment's, or the Student's own program title. Never "undefined". */
export const titleOf = (item) => (sourceOf(item) === 'CODING_STUDIO' ? item?.context?.programTitle || item?.programTitle : item?.context?.assignmentTitle || item?.assignmentTitle) || 'Chương trình';
const LANGUAGE_LABELS = { python: 'Python', blockly: 'Blockly' };
const REVIEW_LABELS = { SUBMITTED: 'Đã nộp', UNDER_REVIEW: 'Đang xem xét', CHANGES_REQUESTED: 'Yêu cầu sửa', REVIEWED: 'Đã nhận xét', REJECTED: 'Từ chối' };
export const reviewText = (review) => (review ? `${REVIEW_LABELS[review.status] || review.status}${review.score !== null && review.score !== undefined ? ` · ${review.score}/${review.scoreMax ?? 100}` : ''}` : '—');
/** Filter value of the queue: 'all' | 'assignment' | 'coding_studio'. */
export const matchesSource = (item, filter) => filter === 'all' || !filter || sourceOf(item).toLowerCase() === filter;

/** One server execution of the Lab Session in the shape the "already run" card draws. */
export const EXECUTION_STATES = { APPROVED: ['CHỜ CHẠY', 'warn'], CLAIMED: ['ĐÃ NHẬN', 'warn'], RUNNING: ['ĐANG CHẠY', 'warn'], COMPLETED: ['HOÀN THÀNH', 'ok'], STOPPED: ['ĐÃ DỪNG', 'warn'], FAILED: ['THẤT BẠI', 'bad'], TIMED_OUT: ['HẾT HẠN', 'bad'], CANCELLED: ['ĐÃ HỦY', 'bad'] };
export function sessionRun(execution) {
  const c = execution.context || {};
  return { id: execution.id, state: execution.state, physical: execution.physical === true, stepsDone: execution.stepsDone ?? null, code: execution.resultCode || null,
    at: execution.finishedAt || null, approvedAt: execution.createdAt || null, steps: execution.plan?.steps || null, source: execution.source || null,
    sourceType: sourceOf(execution), programTitle: c.programTitle || null, language: c.language || null,
    studentName: c.studentName || null, studentCode: c.studentCode || null, className: c.classroomName || null, assignmentTitle: c.assignmentTitle || null,
    robotName: c.robot?.name || null, grade: c.grade || null, rerunAllowed: execution.rerunAllowed, rerunBlockedReason: execution.rerunBlockedReason, runCount: execution.runCount, lastRunAt: execution.lastRunAt || null, ...(execution.started === undefined ? {} : { started: execution.started === true }) };
}

/** Codes of an approval that ended before anything ran: expired, withdrawn, or refused when the station asked for it. */
const NEVER_RAN = new Set(['NOT_STARTED_IN_TIME', 'NOT_APPROVED', 'SUBMISSION_CHANGED', 'SUBMISSION_SUPERSEDED', 'STUDENT_NOT_ACTIVE', 'ROBOT_BUSY', 'NOT_CLAIMABLE', 'LAB_SESSION_REQUIRED', 'REVIEW_REVOKED', 'CLAIM_REFUSED', 'RERUN_REVOKED']);
/** Which tab a run belongs to. `skipped` = never executed, so it is history but NOT a failed execution. Display only. */
export function runBucket(run) {
  if (['APPROVED', 'CLAIMED', 'RUNNING'].includes(run.state)) return 'waiting';
  if (run.state === 'COMPLETED') return 'completed';
  if (run.started === false || NEVER_RAN.has(run.code) || (run.state === 'CANCELLED' && run.started !== true)) return 'skipped';
  return 'failed';
}
/** Badge text and tone of one run. */
export function runBadge(run) {
  const bucket = runBucket(run);
  if (bucket === 'completed') return ['HOÀN THÀNH', 'ok'];
  if (bucket === 'skipped') return [run.state === 'TIMED_OUT' || run.code === 'NOT_STARTED_IN_TIME' ? 'KHÔNG CHẠY · HẾT HẠN' : 'KHÔNG CHẠY · ĐÃ HỦY', ''];
  if (run.state === 'RUNNING') return ['ĐANG CHẠY', 'running'];
  if (run.state === 'CLAIMED') return ['ĐÃ NHẬN', 'running'];
  if (run.state === 'TIMED_OUT') return ['QUÁ THỜI GIAN', 'bad'];
  const [label] = EXECUTION_STATES[run.state] || [run.state];
  return [label, bucket === 'waiting' ? 'warn' : 'bad'];
}
/** One list of runs from the server's ended history, its open Lab Sessions and (only without a server answer) this computer's log. Newest first, no duplicates. */
export function mergeRuns({ session, local = [] }) {
  const detail = new Map(local.filter((r) => r.id).map((r) => [r.id, r]));
  if (!session?.available) return [...detail.values()].reverse();
  const byId = new Map();
  for (const execution of [...session.executions, ...(session.history || [])]) byId.set(execution.id, execution);   // history last: it knows whether a run started
  const time = (run) => Date.parse(run.at || run.approvedAt) || 0;
  return [...byId.values()].map((e) => ({ ...sessionRun(e), detail: detail.get(e.id)?.detail || null })).sort((a, b) => time(b) - time(a));
}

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
  if (sourceOf(program) === 'CODING_STUDIO') {
    return [
      ['Mã lệnh', String(program.id || '—').slice(0, 8)],
      ['Nguồn', 'Coding Studio — học sinh tự viết, không thuộc bài tập'],
      ['Chương trình', c.programTitle || '—'],
      ['Mô tả của học sinh', c.programDescription || '—'],
      ['Ngôn ngữ', LANGUAGE_LABELS[c.language] || c.language || '—'],
      ['Học sinh', c.studentName ? `${c.studentName}${c.studentCode ? ` · ${c.studentCode}` : ''}` : '—'],
      ['Lớp', c.classroomName || '—'],
      ['Bản đã nộp', `bản sửa ${c.instructorReview?.revisionNumber ?? '—'} · mã nguồn SHA-256 ${short(c.sourceSha256)} · kế hoạch ${short(program.planSha256)} · nộp ${when(c.submittedAt)}`],
      ['Nhận xét của Instructor', reviewText(c.instructorReview)],
      ['Robot', c.robot ? `${c.robot.name} · ${c.robot.serialNo}${c.robot.model ? ` · ${c.robot.model}` : ''}` : program.robotId || '—'],
      ['Mô phỏng', simulationText(c.simulation)],
      ['Phê duyệt', c.approvedBy ? `${c.approvedBy} · ${when(c.approvedAt)} · bắt đầu trước ${when(program.startBefore)}` : '—'],
      ['Chế độ', program.physical ? 'ROBOT THẬT — tay robot sẽ chuyển động' : 'Follower giả — không điều khiển motor'],
    ];
  }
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
export function startBlocker(program, { running, commissioned, readiness, now = Date.now() } = {}) {
  if (program.otherResource) return 'Station đang gắn với Robot Resource khác. Xem Thiết lập robot.';
  if (!program.valid) return 'Kế hoạch không hợp lệ hoặc không khớp dấu vân tay đã duyệt.';
  if (!program.context) return 'Không có thông tin học sinh/bài tập từ server.';
  if (running) return 'Đang có một chương trình chạy.';
  if (program.startBefore && !(Date.parse(program.startBefore) > now)) return 'Phê duyệt đã hết hạn bắt đầu.';
  if (program.physical && !commissioned) return 'Máy này chưa được commissioning cho robot thật.';
  if (program.physical && readiness?.state !== 'ready') return 'Station chưa sẵn sàng cho Lab Session này. Kiểm tra torque ở khung phía trên.';
  return '';
}

/** Heading, tone and explanation of the station readiness. */
export function readinessText(readiness) {
  if (readiness?.state === 'ready') return ['Đã kiểm tra, sẵn sàng trong session', 'ok', `Kiểm tra lúc ${new Date(readiness.checkedAt).toLocaleTimeString('vi-VN')} · Lab Session hết hạn lúc ${new Date(readiness.expiresAt).toLocaleTimeString('vi-VN')}. Mỗi lần chạy vẫn tự đọc lại tư thế (torque tắt).`];
  if (readiness?.state === 'expired') return ['Session hết hạn', 'bad', 'Nhờ Instructor mở Lab Session mới, rồi kiểm tra lại.'];
  if (readiness?.state === 'recheck') return ['Cần kiểm tra lại', 'warn', readiness.text || ''];
  return ['Station chưa sẵn sàng', 'warn', 'Mở Lab Session, đỡ tay robot, rồi kiểm tra torque một lần cho cả phiên.'];
}

const RERUN_BLOCKED = {
  LAB_SESSION_REQUIRED: 'Lab Session của lượt này đã kết thúc.',
  RERUN_NOT_GRANTED: 'Instructor chưa cho phép chạy lại (bấm “Allow re-runs this Lab Session” trên Web).',
  ALREADY_APPROVED: 'Đang có một lượt của chương trình này chờ chạy hoặc đang chạy.',
  NOT_RERUNNABLE: 'Lượt này chưa từng chạy ở station.',
  RERUN_NOT_AVAILABLE: 'Máy chủ chưa bật chức năng chạy lại.',
};
/** Why “run again” is off, or ''. The server's `rerunAllowed` decides; without it (older server) it is never offered. */
export function rerunBlocker(run, { running, commissioned, readiness } = {}) {
  if (run.rerunAllowed === undefined) return 'Máy chủ chưa hỗ trợ chạy lại: cần một lượt duyệt mới trên Web.';
  if (!run.rerunAllowed) return RERUN_BLOCKED[run.rerunBlockedReason] || run.rerunBlockedReason || 'Không được phép chạy lại.';
  if (running) return 'Đang có một chương trình chạy.';
  if (run.physical && !commissioned) return 'Máy này chưa được commissioning cho robot thật.';
  if (run.physical && readiness?.state !== 'ready') return 'Station chưa sẵn sàng. Kiểm tra torque ở khung phía trên.';
  return '';
}

/** A failed start or rerun, in words. */
export function actionError(error) {
  const code = String(error?.message || error || '').replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
  const text = { readiness_required: 'Station chưa sẵn sàng. Kiểm tra torque lại.', readiness_connection_lost: 'Không xác minh được Lab Session (mất kết nối).', readiness_session_required: 'Không có đúng một Lab Session đang mở cho robot này.',
    readiness_robot_not_found: 'Không thấy follower đã đăng ký trên USB.', preflight_failed: 'Kiểm tra tư thế tự động không đạt. Kiểm tra lại torque để xem khớp nào.', program_already_running: 'Đang có một chương trình chạy.', support_not_confirmed: 'Cần xác nhận tay robot đang được đỡ.',
    torque_unexpected: 'Không chạy: motor đang giữ torque ngoài lượt chạy. Đỡ tay robot rồi kiểm tra lại station.', torque_unreadable: 'Không chạy: không đọc được trạng thái torque của motor. Kiểm tra cáp, nguồn rồi kiểm tra lại station.' }[code];
  return text || RERUN_BLOCKED[Object.keys(RERUN_BLOCKED).find((key) => code.includes(key))] || resultText(code) || code;
}

export function preflightText(report) {
  if (!report) return 'Chưa kiểm tra tư thế.';
  if (report.code) return `Không đọc được tư thế: ${report.code}: ${resultText(report.code)}`;
  if (report.ok) return `Tư thế hiện tại ĐẠT (${report.tolerance}). Giữ nguyên tay và bấm Start.`;
  return `CHƯA ở home: ${Object.entries(report.away || {}).map(([joint, value]) => `${joint} ${value}`).join(', ')}. Đỡ tay và đưa về home bằng tay (torque đang tắt); robot không tự di chuyển.`;
}

/** Why the approved list could not be loaded, for the Operator. `kind` is shown as a short heading; the list is never presented as empty in these cases. */
export function listProblem(error) {
  const text = String(error?.message || error || '').replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
  const station = /^station_inconsistent:(.+)$/.exec(text)?.[1];
  if (/^operator_/.test(text)) return { kind: 'Phiên Operator đã hết hạn', text: 'Đăng nhập lại để tải danh sách.', code: text };
  if (text === 'program_list_auth' || station === 'edge_identity_rejected') return { kind: 'Danh tính Edge của trạm bị từ chối', text: 'Máy chủ không chấp nhận thiết bị này (đã bị thu hồi hoặc hết hiệu lực). Kiểm tra trong Robot Setup.', code: station || text };
  if (text === 'program_list_offline' || station === 'edge_identity_unverifiable') return { kind: 'Không kết nối được máy chủ', text: 'Kiểm tra mạng rồi bấm Thử lại.', code: station || text };
  if (text === 'program_list_timeout') return { kind: 'Quá thời gian chờ', text: 'Trạm không nhận được danh sách trong 90 giây. Kiểm tra mạng rồi bấm Thử lại.', code: text };
  if (text === 'program_list_rate_limited' || station === 'edge_identity_rate_limited') return { kind: 'Máy chủ đang giới hạn tần suất', text: 'Đợi một phút rồi bấm Thử lại.', code: station || text };
  if (/^program_list_http_\d{3}$/.test(text)) return { kind: 'Máy chủ trả lỗi', text: `Education API trả HTTP ${text.slice(-3)}. Bấm Thử lại; nếu vẫn lỗi, báo quản trị.`, code: text };
  if (text === 'program_list_pagination') return { kind: 'Lỗi khi đọc nhiều trang', text: 'Không đọc được đầy đủ hàng đợi nên không hiển thị danh sách thiếu.', code: text };
  if (station === 'edge_identity_not_bound_to_resource') return { kind: 'Thiết bị Edge chưa gắn robot', text: 'Máy chủ không giao chương trình cho thiết bị chưa gắn robot. Nhờ School Admin tạo mã cho đúng robot trên Web (School → Edge devices), rồi mở Thiết lập robot trên máy này. Simulation Edge không bị ảnh hưởng.', code: station };
  if (station) return { kind: 'Cấu hình trạm chưa khớp', text: 'Operator, trạm, danh tính Edge và robot phải cùng một trường và cùng Resource. Kiểm tra trong Robot Setup.', code: station };
  return { kind: 'Không tải được danh sách', text: 'Trạm không chạy được phần đọc hàng đợi. Xem log trạm, rồi bấm Thử lại.', code: text || 'unknown' };
}
