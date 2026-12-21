// Operator screens: station overview, Approved Programs, and the Physical Execution view with the SO-101 Digital Twin.
// Display and the existing program:* calls only. Gates, approval, motor lease and Stop live in the main process and the Edge executor, unchanged.
import { loading as loadingView } from './loader.js';
import { mountTwinViewer, poseFromReadings } from './twin-viewer.js';
import { highlightPython } from './python-highlight.mjs';
import { SOURCE_LABELS, actionError, readinessText, rerunBlocker, listProblem, matchesSource, mergeRuns, preflightText, programFacts, resultText, reviewText, runBadge, runBucket, simulationText, sourceOf, startBlocker, titleOf } from './program-panel-model.mjs';
import { SOURCE_REASONS, commandMarks, dataSource, executionState, jointRows, lastPoseLabel, progressText, replaySource, stepText, JOINT_LABELS } from './execution-model.mjs';

const TELEMETRY_POLL_MS = 150;
const SESSION_POLL_MS = 15000;
let dismissed = null;   // the finished run the Operator has closed

const when = (value) => (value ? new Date(value).toLocaleString('vi-VN') : '—');
const robotName = (program) => { const r = program?.context?.robot; return r ? `${r.name} · ${r.serialNo}` : program?.robotId || '—'; };
const modeBadge = (h, program) => h('span', { class: `op-badge mode ${program.physical ? 'real' : 'fake'}` }, program.physical ? 'ROBOT THẬT' : 'FOLLOWER GIẢ');
const sourceBadge = (h, item) => h('span', { class: `op-badge ${sourceOf(item) === 'CODING_STUDIO' ? 'accent' : ''}`, 'data-source': sourceOf(item) }, SOURCE_LABELS[sourceOf(item)]);
const title = (h, heading, subline, ...actions) => h('header', { class: 'op-head' }, h('div', {}, h('h1', {}, heading), subline ? h('p', { class: 'view-subline' }, subline) : ''), h('div', { class: 'op-head-actions' }, ...actions));

/** Always-visible Stop while an approved program runs, whatever screen the Operator is on. */
export function stopBar({ h, bridge }) {
  const text = h('div', {});
  const note = h('div', { class: 'op-stop-note', role: 'alert' });
  const el = h('div', { class: 'op-stopbar', hidden: true },
    text, note, h('button', { class: 'danger-action', onclick: async () => { await bridge.programStop(); } }, 'STOP'));
  return {
    el,
    update(status, sessionExpired = false) {
      el.hidden = !(status?.running || status?.aiRunning);
      text.textContent = status?.aiRunning ? 'Tác vụ AI đang điều khiển robot' : status?.stopping ? 'Đang dừng chương trình…' : 'Chương trình đã duyệt đang chạy';
      note.textContent = sessionExpired ? 'Phiên Operator đã hết hạn. Stop vẫn hoạt động.' : '';
    },
  };
}

/** Station readiness for the open Lab Session, with the one manual check. Used on Robot Programs and on Devices & Station. */
export function readinessPanel({ h, bridge, onChange = () => {} }) {
  let readiness = null, report = null, supported = false, busy = false, note = '', key = '';
  const el = h('section', { class: 'op-readiness', 'data-testid': 'station-readiness' });
  const check = async () => {
    busy = true; note = ''; draw();
    try { const result = await bridge.programReadinessCheck(supported); readiness = result.readiness; report = result.report; }
    catch (error) { report = null; note = actionError(error); }
    busy = false; supported = false; draw(); onChange(readiness);
  };
  function draw() {
    const [heading, tone, detail] = readinessText(readiness);
    el.className = `op-readiness ${tone}`;
    el.replaceChildren(
      h('div', {}, h('strong', { role: 'status' }, heading), h('p', { class: 'faint' }, detail),
        h('p', { class: 'faint', 'data-testid': 'readiness-limit' }, 'Xác nhận này do Desktop giữ; máy chủ không biết trạng thái torque hay USB. Trước mỗi lượt robot thật, Desktop đọc lại torque và tư thế.'), report && !report.ok ? h('p', { class: 'program-error', role: 'alert' }, preflightText(report)) : '', note ? h('p', { class: 'program-error', role: 'alert' }, note) : ''),
      h('div', { class: 'op-readiness-actions' },
        h('label', {}, h('input', { type: 'checkbox', checked: supported, onchange: (event) => { supported = event.target.checked; draw(); } }), ' Tay robot đang được đỡ cơ học; tôi đã xử lý nguyên nhân nếu lượt trước lỗi'),
        h('button', { class: readiness?.state === 'ready' ? 'ghost' : 'primary', disabled: busy || !supported, onclick: check }, busy ? 'Đang kiểm tra…' : readiness?.state === 'ready' ? 'Kiểm tra lại torque' : 'Kiểm tra station và torque')));
  }
  const refresh = async () => {
    const next = await bridge.programReadiness?.().catch(() => null);
    if (!next) return;
    const nextKey = JSON.stringify(next);
    if (nextKey === key) return;
    key = nextKey; readiness = next; draw(); onChange(readiness);
  };
  draw();
  return { el, refresh, get value() { return readiness; } };
}

export function overviewView({ h, bridge, every, sheet, go }) {
  const grid = h('div', { class: 'op-grid' });
  const card = (label, value, detail, tone = '') => h('article', { class: `op-tile ${tone}` }, h('h3', {}, label), h('strong', {}, value), detail ? h('p', {}, detail) : '');
  sheet.replaceChildren(h('div', { class: 'sheet-container op-page' },
    title(h, 'Tổng quan trạm', 'Trạng thái máy trạm, robot và lượt thực thi. Trang này chỉ đọc.',
      h('button', { class: 'primary', onclick: () => go('programs') }, 'Xem Approved Programs')),
    grid));
  every(async () => {
    const [lab, programs, operator] = await Promise.all([bridge.lelabStatus().catch(() => null), bridge.programStatus().catch(() => null), bridge.operatorStatus().catch(() => null)]);
    const owner = lab?.hardware?.owner || 'NONE';
    const run = programs?.running ? `ĐANG CHẠY ${programs.running.slice(0, 8)}` : programs?.last ? `${programs.last.state} · lượt gần nhất` : 'Không có';
    grid.replaceChildren(
      card('Operator', operator?.authorized ? 'Đã xác thực' : 'Chưa xác thực', operator?.authorized && operator.expiresAt ? `Token còn ${Math.max(0, Math.round((operator.expiresAt - Date.now()) / 60000))} phút, tự làm mới` : operator?.reason, operator?.authorized ? 'ok' : 'bad'),
      card('Robot SO-101', lab?.pair ? 'Đã nhận Leader và Follower' : 'Chưa nhận đủ tay robot', lab?.pair ? `Leader ${lab.pair.leaderSerial} · Follower ${lab.pair.followerSerial}` : `${lab?.pairError || 'Chưa đọc được'}. Nếu vừa cắm lại USB, dùng Find Port để tìm lại cổng.`, lab?.pair ? 'ok' : 'bad'),
      card('Quyền điều khiển motor', owner === 'NONE' ? 'Đang rảnh' : owner, owner === 'NONE' ? 'Chưa tiến trình nào giữ motor' : 'Một chủ tại một thời điểm'),
      card('Chạy chương trình đã duyệt', programs?.enabled ? 'Đã cấu hình' : 'Chưa cấu hình', programs?.enabled ? (programs.commissioned ? 'Có file commissioning robot thật' : 'Chỉ follower giả') : 'Thiếu execution.json hoặc Edge agent', programs?.enabled ? 'ok' : 'warn'),
      card('Teleoperation', lab?.service?.state || 'STOPPED', 'Quản lý ở Robot Control Station'),
      card('Lượt thực thi', run, programs?.running ? titleOf(programs.program) : programs?.last?.program ? titleOf(programs.last.program) : '', programs?.running ? 'warn' : ''));
  }, 2000);
}

export function programsView({ h, bridge, every, onDispose, sheet }) {
  let state = { enabled: false }, programs = [], note = '', loading = false, execution = null, disposed = false, listKey = '', busy = false;
  let statusKnown = false, loadedAt = 0, problem = null;   // "empty" is only ever said after a successful load
  const page = h('div', { class: 'sheet-container op-page approved-programs' });
  sheet.replaceChildren(page);

  const readiness = readinessPanel({ h, bridge, onChange: () => { if (!disposed && !execution) paintPrograms(); } });

  const spinner = h('div', { class: 'op-empty', 'data-testid': 'program-state-loading' }, loadingView('Đang tải danh sách…'));
  const load = async () => {
    loading = true; problem = null; renderList();
    try { programs = await bridge.programList(); loadedAt = Date.now(); }
    catch (error) { programs = []; loadedAt = 0; problem = listProblem(error); }
    await loadRuns();
    loading = false; renderList();
  };
  /** The open Lab Session as the server has it. The log of THIS computer is only the fallback when the server cannot be asked, and adds local error detail. */
  let runs = [], session = null, sessionAt = 0, sessionBusy = false, paintedKey = '', tab = 'waiting', skippedOpen = false;
  const asked = new Set();   // differences the queue has already been re-read for
  const loadRuns = async () => {
    if (sessionBusy) return;
    sessionBusy = true;
    try {
      const [local, server] = await Promise.all([bridge.programHistory?.().catch(() => null), bridge.programSession?.().catch(() => null)]);
      if (local) runs = local;
      // a failed refresh keeps the last server answer on screen (the note says it could not be updated)
      if (server?.available) session = server; else if (server) session = session?.available ? { ...session, stale: server.reason } : server;
      sessionAt = Date.now();
    } finally { sessionBusy = false; }
    // The queue decides what may be started. When the Lab Session disagrees with it (newly approved, or finished / ended elsewhere), read the queue again, once.
    if (!session?.available || session.truncated || !loadedAt || loading || state.running) return;
    const approved = new Set(session.executions.filter((e) => e.state === 'APPROVED').map((e) => e.id));
    const listed = new Set(programs.map((p) => p.id));
    const changed = [...[...approved].filter((id) => !listed.has(id)).map((id) => `new:${id}`), ...[...listed].filter((id) => !approved.has(id)).map((id) => `gone:${id}`)].filter((key) => !asked.has(key));
    changed.forEach((key) => asked.add(key));
    if (changed.length) load();
  };

  const start = async (program) => {
    const c = program.context || {};
    const what = `${SOURCE_LABELS[sourceOf(program)]} · ${c.studentName || '?'} · ${titleOf(program)} · ${c.robot?.name || program.robotId}`;
    const question = program.physical
      ? `CHẠY TRÊN ROBOT THẬT?\n\n${what}\n\nTay robot sẽ chuyển động. Bạn đang đứng tại robot, tay robot được đỡ, đã sẵn sàng cắt nguồn. Khi kết thúc hoặc Stop, torque tắt và tay có thể sụp.`
      : `Chạy trên FOLLOWER GIẢ?\n\n${what}`;
    if (busy || !window.confirm(question)) return;
    busy = true;
    try { state = await bridge.programStart(program.id, true); note = ''; dismissed = null; programs = programs.filter((p) => p.id !== program.id); }
    catch (error) { note = `Không bắt đầu được: ${actionError(error)}`; }
    busy = false; await readiness.refresh(); renderList(); draw();
  };

  const rerun = async (run) => {
    const what = `${run.studentName || '?'} · ${titleOf(run)} · ${run.robotName || ''}`;
    const question = run.physical
      ? `CHẠY LẠI TRÊN ROBOT THẬT?\n\n${what}\n\nMột lượt chạy mới sẽ được tạo và robot chuyển động ngay. Bạn đang đứng tại robot, tay robot được đỡ, đã sẵn sàng cắt nguồn.`
      : `Chạy lại trên FOLLOWER GIẢ?\n\n${what}`;
    if (busy || !window.confirm(question)) return;
    busy = true; note = 'Đang tạo lượt chạy mới…'; renderList();
    try { state = await bridge.programRerun(run.id, true); note = ''; dismissed = null; }
    catch (error) { note = `Không chạy lại được: ${actionError(error)}`; }
    busy = false; await readiness.refresh(); await load(); if (note) renderList(); draw();
  };

  const card = (program) => {
    const c = program.context || {};
    const blocker = startBlocker(program, { running: state.running, commissioned: state.commissioned, readiness: readiness.value });
    const fact = (label, value) => [h('dt', {}, label), h('dd', {}, value)];
    const coding = sourceOf(program) === 'CODING_STUDIO';
    const gradeText = c.grade && c.grade.score !== null && c.grade.score !== undefined ? `${c.grade.score}${c.grade.released ? ' (đã công bố)' : ' (chưa công bố)'}` : 'Chưa chấm';
    const versionText = `${c.versionNumber ? `v${c.versionNumber}` : '—'}${c.attemptNumber ? ` · lần nộp ${c.attemptNumber}` : ''}${c.sourceSha256 ? ` · sha ${String(c.sourceSha256).slice(0, 10)}` : ''}`;
    return h('article', { class: `program-card state-pending ${program.physical ? 'physical' : ''}`, 'data-submission-id': program.submissionId || '', 'data-source': sourceOf(program), 'data-execution-id': program.id || '' },
      h('div', { class: 'program-card-head' }, h('h3', { title: titleOf(program) }, titleOf(program)), sourceBadge(h, program), modeBadge(h, program), h('span', { class: 'op-badge warn' }, 'CHỜ CHẠY')),
      h('div', { class: 'program-card-body' },
      h('dl', { class: 'program-summary' },
        ...fact('Học sinh', c.studentName ? `${c.studentName}${c.studentCode ? ` · ${c.studentCode}` : ''}` : '—'),
        ...fact('Lớp', c.classroomName || '—'),
        ...(coding
          ? [...fact('Mã yêu cầu', String(program.codingStudioRequestId || '—').slice(0, 8)), ...fact('Ngôn ngữ', c.language === 'blockly' ? 'Blockly' : c.language === 'python' ? 'Python' : '—'),
            ...fact('SHA-256', c.sourceSha256 ? String(c.sourceSha256).slice(0, 12) : '—'), ...fact('Instructor', reviewText(c.instructorReview))]
          : [...fact('Mã bài nộp', program.submissionId ? String(program.submissionId).slice(0, 8) : '—'), ...fact('Phiên bản', versionText), ...fact('Điểm', gradeText)]),
        ...fact('Robot', robotName(program)),
        ...fact('Mô phỏng', simulationText(c.simulation)),
        ...fact('Phê duyệt', c.approvedBy || '—'),
        ...fact('Hết hạn bắt đầu', when(program.startBefore))),
      h('details', {}, h('summary', {}, `Chi tiết và kế hoạch (${program.steps.length} bước)`),
        h('dl', { class: 'program-facts' }, ...programFacts(program).flatMap(([label, value]) => fact(label, value))),
        h('ol', { class: 'op-steps' }, ...program.steps.map((s) => h('li', {}, stepText(s)))))),
      h('div', { class: 'program-card-foot' },
        blocker ? h('div', { class: 'program-error', role: 'alert' }, blocker) : h('span', {}),
        h('button', { class: program.physical ? 'danger-action' : 'primary', disabled: Boolean(blocker) || busy, onclick: () => start(program) }, program.physical ? 'Start trên ROBOT THẬT' : 'Start Execution')));
  };

  // Search and filter act on the list already fetched (the whole approved queue); they never change what the server holds.
  let query = '', classroomFilter = '', sourceFilter = 'all';
  const searchBox = h('input', { type: 'search', class: 'op-search', placeholder: 'Tìm học sinh, mã, bài tập…', 'aria-label': 'Tìm chương trình đã duyệt', oninput: (e) => { query = e.target.value; paintPrograms(); } });
  const classroomSelect = h('select', { class: 'op-filter', 'aria-label': 'Lọc theo lớp', onchange: (e) => { classroomFilter = e.target.value; paintPrograms(); } });
  const sourceSelect = h('select', { class: 'op-filter', 'aria-label': 'Lọc theo nguồn chương trình', 'data-testid': 'source-filter', onchange: (e) => { sourceFilter = e.target.value; paintPrograms(); } },
    h('option', { value: 'all' }, 'Tất cả nguồn'), h('option', { value: 'assignment' }, 'Assignment'), h('option', { value: 'coding_studio' }, 'Coding Studio'));
  const programHost = h('div', {}), countLine = h('div', { class: 'faint', 'aria-live': 'polite', 'data-testid': 'program-count' });
  const matches = (p) => {
    const c = p.context || {};
    if (classroomFilter && c.classroomName !== classroomFilter) return false;
    if (!matchesSource(p, sourceFilter)) return false;
    const q = query.trim().toLowerCase();
    return !q || [c.studentName, c.studentCode, c.assignmentTitle, c.programTitle, c.courseTitle, c.classroomName].some((v) => String(v || '').toLowerCase().includes(q));
  };
  const ranCard = (run) => {
    const fact = (label, value) => [h('dt', {}, label), h('dd', {}, value)];
    const [label, tone] = runBadge(run), bucket = runBucket(run);
    const score = run.grade && run.grade.score !== null && run.grade.score !== undefined ? `${run.grade.score}${run.grade.released ? ' (đã công bố)' : ' (chưa công bố)'}` : 'Chưa chấm';
    return h('article', { class: `program-card state-${bucket === 'waiting' ? 'running' : bucket} ${run.physical ? 'physical' : ''}`, 'data-run-id': run.id || '', 'data-source': sourceOf(run) },
      h('div', { class: 'program-card-head' }, h('h3', { title: titleOf(run) }, titleOf(run)), sourceBadge(h, run), modeBadge(h, run), h('span', { class: `op-badge ${tone}` }, label)),
      h('div', { class: 'program-card-body' },
      h('dl', { class: 'program-summary' },
        ...fact('Học sinh', run.studentName ? `${run.studentName}${run.studentCode ? ` · ${run.studentCode}` : ''}` : '—'),
        ...fact('Lớp', run.className || '—'),
        ...fact('Điểm lúc chạy', score),
        ...fact('Robot', run.robotName || '—'),
        ...fact('Duyệt lúc', when(run.approvedAt)),
        ...fact('Kết thúc lúc', when(run.at)),
        ...fact('Kết quả', `${label}${run.stepsDone !== null && run.stepsDone !== undefined && run.steps ? ` · ${run.stepsDone}/${run.steps.length} bước` : ''}${run.code ? ` · ${resultText(run.code)}` : ''}`)),
      h('details', {}, h('summary', {}, run.steps ? `Xem code đã duyệt và kết quả (${run.steps.length} bước)` : 'Xem kết quả'),
        run.steps ? h('ol', { class: 'op-steps' }, ...run.steps.map((s) => h('li', {}, stepText(s)))) : h('p', { class: 'faint' }, 'Lượt chạy bằng phiên bản cũ không lưu kế hoạch.'),
        run.source ? [h('h4', {}, 'Mã Python đã nộp'), h('pre', { class: 'program-source' }, run.source)] : '',
        run.detail ? h('pre', {}, run.detail) : '')),
      bucket === 'completed' || bucket === 'failed' ? rerunFoot(run) : h('div', { class: 'program-card-foot' }, h('span', {})));
  };
  const rerunFoot = (run) => {
    const blocker = rerunBlocker(run, { running: state.running, commissioned: state.commissioned, readiness: readiness.value });
    const count = run.runCount ? `Đã chạy ${run.runCount} lần · gần nhất ${when(run.lastRunAt)}` : '';
    return h('div', { class: 'program-card-foot rerun-foot' },
      h('div', { class: 'faint' }, count, blocker ? h('div', { 'data-testid': 'rerun-reason' }, blocker) : ''),
      bridge.programRerun ? h('button', { class: run.physical ? 'danger-action' : 'primary', 'data-testid': 'rerun', disabled: Boolean(blocker) || busy, onclick: () => rerun(run) }, run.physical ? 'Chạy lại trên robot thật' : 'Chạy lại (follower giả)') : '');
  };
  const SERVER_PROBLEM = { server_not_updated: 'Máy chủ chưa có dữ liệu Lab Session (chưa cập nhật)', not_authorized: 'Máy chủ không cho phép đọc Lab Session', edge_identity_rejected: 'Máy chủ không chấp nhận Edge Device', edge_identity_missing: 'Trạm chưa có Edge Device', server_unreachable: 'Không liên lạc được máy chủ' };
  /** Everything that is not waiting to be started here: from the server, or else from this computer's log. */
  const otherRuns = (waitingIds) => mergeRuns({ session, local: runs }).filter((r) => !waitingIds.has(r.id));
  function sessionText() {
    if (!bridge.programSession || !session) return 'Đang đọc Lab Session…';
    if (!session.available) return `${SERVER_PROBLEM[session.reason] || session.reason}. Lịch sử đang lấy từ nhật ký của máy này.`;
    const open = session.sessions.map((s) => `${s.classroomName} (đến ${new Date(s.expiresAt).toLocaleTimeString('vi-VN')})`).join(', ');
    const stale = session.stale ? ` · chưa cập nhật được: ${SERVER_PROBLEM[session.stale] || session.stale}` : '';
    const scope = !session.history ? ' · chưa đọc được lịch sử các phiên đã kết thúc' : session.historyTruncated ? ' · lịch sử chỉ gồm 200 lượt mới nhất' : '';
    return `${open ? `Lab Session đang mở: ${open}${session.truncated ? ' · chỉ hiện 200 lượt mới nhất' : ''}` : 'Không có Lab Session đang mở'}${scope}${stale}`;
  }
  const TABS = [['waiting', 'Chờ chạy'], ['completed', 'Hoàn thành'], ['failed', 'Thất bại']];
  function paintPrograms() {
    if (disposed || execution) return;
    const others = otherRuns(new Set(programs.map((p) => p.id)));
    const classrooms = [...new Set([...programs.map((p) => p.context?.classroomName), ...others.map((r) => r.className)].filter(Boolean))].sort();
    if (classroomFilter && !classrooms.includes(classroomFilter)) classroomFilter = '';
    const shown = programs.filter(matches);
    const inBucket = { waiting: [], completed: [], failed: [], skipped: [] }, total = { waiting: 0, completed: 0, failed: 0, skipped: 0 };
    for (const run of others) {
      const bucket = runBucket(run);
      if (run.state === 'APPROVED') continue;   // only the queue decides what is waiting to be started
      total[bucket] += 1;
      if (matches({ sourceType: run.sourceType, context: { ...run, classroomName: run.className } })) inBucket[bucket].push(run);
    }
    // repaint only when something on screen changes, and keep what the Operator had opened
    const key = JSON.stringify([tab, query, classroomFilter, sourceFilter, classrooms, loading, problem?.code, statusKnown, state.enabled, state.commissioned, state.running, loadedAt, sessionText(), shown.map((p) => p.id), inBucket, readiness.value, busy]);
    if (key === paintedKey && programHost.childElementCount) return;
    paintedKey = key;
    classroomSelect.replaceChildren(h('option', { value: '' }, 'Tất cả lớp'), ...classrooms.map((c) => h('option', { value: c, selected: c === classroomFilter }, c)));
    // every count follows the same class / source / search filter as the cards under it
    const counts = { waiting: shown.length + inBucket.waiting.length, completed: inBucket.completed.length, failed: inBucket.failed.length };
    for (const b of tabs.children) {
      b.textContent = `${b.dataset.label} (${counts[b.dataset.tab]})`;
      b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    }
    runNote.textContent = sessionText();
    countLine.textContent = programs.length && tab === 'waiting' ? `${shown.length}/${programs.length} chương trình chờ chạy${inBucket.waiting.length ? ` · ${inBucket.waiting.length} đang chạy` : ''}` : '';
    const grid = (items) => h('div', { class: 'program-list' }, ...items.map(ranCard));
    const empty = (testid, text) => h('div', { class: 'op-empty', 'data-testid': `program-state-${testid}` }, text);
    let next;
    if (tab === 'waiting') {
      const waiting = listState(shown);
      // "nothing is waiting" is not said above a run that is in progress; loading and errors still are
      const quiet = inBucket.waiting.length && !shown.length && waiting !== spinner && waiting.getAttribute('data-testid') !== 'program-state-error';
      // one grid: a run in progress sits beside the cards still waiting
      if (inBucket.waiting.length && shown.length) waiting.prepend(...inBucket.waiting.map(ranCard));
      next = [inBucket.waiting.length && !shown.length ? grid(inBucket.waiting) : null, quiet ? null : waiting];
    } else {
      const items = inBucket[tab];
      const nothing = !session ? 'Đang đọc lịch sử…' : total[tab] ? 'Không có lượt chạy khớp bộ lọc.' : tab === 'completed' ? 'Chưa có lượt chạy hoàn thành.' : 'Chưa có lượt chạy thất bại.';
      next = [items.length ? grid(items) : empty(`none-${tab}`, nothing)];
      if (tab === 'failed' && inBucket.skipped.length) next.push(h('details', { class: 'program-skipped', 'data-testid': 'program-skipped', open: skippedOpen, ontoggle: (e) => { skippedOpen = e.target.open; } },
        h('summary', {}, `Không chạy: phê duyệt hết hạn hoặc bị hủy (${inBucket.skipped.length}) — không tính là thất bại`), grid(inBucket.skipped)));
    }
    next = next.filter(Boolean);
    if (next.length === 1 && next[0] === spinner && spinner.parentNode === programHost) return;
    const opened = new Set([...programHost.querySelectorAll('article details[open]')].map((d) => d.closest('article')?.dataset.runId || d.closest('article')?.dataset.executionId));
    programHost.replaceChildren(...next);
    for (const card of programHost.querySelectorAll('article')) if (opened.has(card.dataset.runId || card.dataset.executionId)) card.querySelector('details').open = true;
  }
  const tabs = h('div', { class: 'op-tabs', role: 'tablist' }, ...TABS.map(([key, label]) =>
    h('button', { type: 'button', role: 'tab', 'data-tab': key, 'data-label': label, onclick: () => { tab = key; paintPrograms(); } }, label)));
  const runNote = h('div', { class: 'faint', 'data-testid': 'lab-session-note' });
  function listState(shown) {
    const empty = (key, ...kids) => h('div', { class: 'op-empty', 'data-testid': `program-state-${key}` }, ...kids);
    if (shown.length) return h('div', { class: 'program-list' }, ...shown.map(card));
    if (programs.length) return empty('filtered', 'Không có chương trình khớp bộ lọc.');
    if (statusKnown && !state.enabled) return empty('not-configured', 'Máy này chưa được cấu hình để chạy chương trình đã duyệt. Mở Robot Setup để cấu hình.');
    if (problem) return h('div', { class: 'op-empty', role: 'alert', 'data-testid': 'program-state-error' }, h('strong', {}, problem.kind), h('p', {}, problem.text), h('p', { class: 'faint' }, `Mã: ${problem.code}`),
      h('button', { class: 'primary', disabled: loading || !state.enabled, onclick: load }, 'Thử lại'));
    if (loading || !loadedAt) return spinner;
    return empty('empty', `Chưa có chương trình nào chờ chạy (kiểm tra lúc ${new Date(loadedAt).toLocaleTimeString('vi-VN')}). Sau khi Instructor duyệt một bài nộp, bấm Tải lại danh sách.`);
  }
  function renderList() {
    if (disposed || execution) return;
    // re-attaching the list would restart its spinner: while loading keeps showing, only the list itself is repainted
    if (spinner.isConnected && loading) return paintPrograms();
    page.replaceChildren(
      title(h, 'Robot Programs', state.enabled ? (state.commissioned ? 'Máy có file commissioning robot thật.' : 'Máy này chỉ chạy follower giả.') : statusKnown ? 'Chạy chương trình đã duyệt chưa được cấu hình trên máy này.' : 'Đang đọc trạng thái trạm…',
        h('button', { class: 'ghost', disabled: loading || !state.enabled, onclick: load }, loading ? 'Đang tải…' : 'Tải lại danh sách')),
      h('div', { class: 'faint', 'aria-live': 'polite' }, note),
      state.commissioned && bridge.programReadiness ? readiness.el : '', tabs, h('div', { class: 'op-toolbar', style: 'display:flex;gap:8px;margin:8px 0;flex-wrap:wrap' }, searchBox, classroomSelect, sourceSelect), runNote, countLine, programHost);
    paintPrograms();
  }

  /** One persistent screen per run: the 3D canvas is mounted once and only the text around it is redrawn. */
  function openExecution(program, id) {
    const badge = h('span', { class: 'op-badge', role: 'status' }), source = h('div', { class: 'twin-source' }), progress = h('div', { class: 'twin-progress', 'aria-live': 'polite' });
    const outside = h('div', { class: 'twin-outside' }), result = h('div', {}), log = h('pre', {}), joints = h('tbody', {});
    const holder = h('div', { class: 'execution-twin', 'aria-label': 'SO-101 Digital Twin' }, 'Đang nạp mô hình SO-101…');
    const steps = h('ol', { class: 'op-steps' }, ...(program.steps || []).map((s) => h('li', {}, stepText(s))));
    const code = h('div', { class: 'code-view', 'data-testid': 'student-code', tabindex: '0' }), codeNote = h('div', { class: 'faint', 'data-testid': 'code-note' }, 'Đang đọc mã nguồn đã nộp…');
    const panes = { plan: h('div', { class: 'side-pane', role: 'tabpanel', 'data-pane': 'plan' }, steps), code: h('div', { class: 'side-pane', role: 'tabpanel', 'data-pane': 'code', hidden: true }, codeNote, code) };
    const showPane = (name) => { for (const [key, pane] of Object.entries(panes)) pane.hidden = key !== name; for (const b of sideTabs.children) b.setAttribute('aria-selected', String(b.dataset.tab === name)); scrolled = -1; mark(view.marks || { current: null, done: 0, failed: null }); };
    const sideTabs = h('div', { class: 'op-tabs side-tabs', role: 'tablist' }, ...[['plan', 'Chương trình đã duyệt'], ['code', 'Code học sinh đã nộp']].map(([key, label]) => h('button', { type: 'button', role: 'tab', 'data-tab': key, 'aria-selected': String(key === 'plan'), onclick: () => showPane(key) }, label)));
    let codeLines = [], sourceLines = null, scrolled = -1;
    /** Command marks on both tabs; the code tab only when each command's line is proven. */
    const mark = (marks) => {
      view.marks = marks;
      [...steps.children].forEach((li, i) => { li.classList.toggle('current', i === marks.current); li.classList.toggle('done', i < marks.done); li.classList.toggle('failed', i === marks.failed); });
      const lineOf = (i) => (sourceLines && i !== null ? sourceLines[i] - 1 : -1);
      const current = lineOf(marks.current), failed = lineOf(marks.failed);
      codeLines.forEach((row, i) => { row.classList.toggle('current', i === current); row.classList.toggle('failed', i === failed); });
      const focus = current >= 0 ? current : failed;
      if (focus >= 0 && focus !== scrolled && !panes.code.hidden && codeLines[focus]) { scrolled = focus; code.scrollTop = Math.max(0, codeLines[focus].offsetTop - code.offsetTop - code.clientHeight / 2); }
    };
    const loadSource = async () => {
      const found = await bridge.programSource?.(id).catch(() => null);
      if (view.closed) return;
      if (!found?.source) { codeNote.textContent = SOURCE_REASONS[found?.reason] || 'Chưa đọc được mã nguồn đã nộp.'; return; }
      sourceLines = found.lines;
      codeLines = found.source.replace(/\n$/, '').split('\n').map((text, i) => { const body = h('code', {}); body.innerHTML = highlightPython(text).slice(0, -1); return h('div', { class: 'code-line', 'data-line': String(i + 1) }, h('span', { class: 'code-number' }, String(i + 1)), body); });
      code.replaceChildren(...codeLines);
      codeNote.textContent = `${found.language === 'blockly' ? 'Python sinh từ Blockly đã nộp' : 'Python đã nộp'} · chỉ đọc${found.lines ? '' : ` · KHÔNG đánh dấu dòng: ${SOURCE_REASONS[found.reason] || 'không có ánh xạ dòng đáng tin cậy'}`}`;
      if (view.marks) mark(view.marks);
    };
    const stop = h('button', { class: 'danger-action execution-stop', onclick: async () => { await bridge.programStop(); } }, 'STOP');
    const back = h('button', { class: 'ghost', hidden: true, onclick: () => { dismissed = id; closeExecution(); draw(); load(); } }, 'Về danh sách');
    const camera = h('button', { class: 'ghost', onclick: () => view.viewer?.resetCamera() }, 'Đặt lại camera');
    const view = { id, viewer: null, closed: false, telemetry: {}, timer: null, replay: null, replayTimer: null };
    const replayButton = h('button', { class: 'ghost', hidden: true, onclick: () => (view.replay && !view.replay.done ? endReplay() : beginReplay()) }, 'Phát lại');
    page.replaceChildren(h('div', { class: 'execution-view' },
      title(h, titleOf(program) === 'Chương trình' ? 'Thực thi chương trình' : titleOf(program),
        `${program.context?.studentName || '—'} · ${robotName(program)} · lượt ${id.slice(0, 8)}`, modeBadge(h, program), badge),
      h('div', { class: 'execution-main' },
        h('section', { class: 'execution-stage' }, h('div', { class: 'execution-stage-bar' }, source, camera), holder, outside),
        h('section', { class: 'execution-side' },
          h('h3', {}, 'Khớp'), h('table', { class: 'joint-table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Khớp'), h('th', {}, 'Lệnh đích'), h('th', {}, 'Đo được'))), joints),
          sideTabs, panes.plan, panes.code)),
      h('footer', { class: 'execution-foot' }, progress, result, h('details', {}, h('summary', {}, 'Nhật ký lần chạy'), log), h('div', { class: 'execution-actions' }, replayButton, back, stop))));
    mountTwinViewer(holder, undefined, { hideUntilPose: true }).then((viewer) => { if (view.closed) viewer.dispose(); else { view.viewer = viewer; view.update(); } })
      .catch((error) => { holder.textContent = `Không hiển thị được mô hình 3D: ${error.message}. Stop và nhật ký vẫn hoạt động.`; });

    view.update = () => {
      const t = view.telemetry.sample ? view.telemetry : { ...view.telemetry, sample: null };
      const current = executionState({ running: state.running === id, stopping: state.stopping, last: state.running === id ? null : state.last }, t);
      const data = dataSource(current, t);
      badge.textContent = `${current.code} · ${current.label}`; badge.className = `op-badge ${current.tone}`;
      replayButton.hidden = state.running === id;
      if (view.replay && state.running === id) { clearInterval(view.replayTimer); view.replay = null; replayButton.textContent = 'Phát lại'; }   // a run starting ends any playback
      if (view.replay) return finishUpdate(current);      // a playback owns the pose, the table and the source line until it is stopped
      const known = !t.sample && program.physical ? view.telemetry.lastPose : null;
      source.textContent = known ? lastPoseLabel(known) : data.label; source.className = `twin-source ${data.live ? 'live' : ''}`;
      holder.classList.toggle('frozen', Boolean(t.sample) && !data.live);
      joints.replaceChildren(...jointRows(t.sample).map((row) => h('tr', {}, h('th', {}, row.label), h('td', {}, row.commanded), h('td', {}, row.measured))));
      const running = state.running === id;
      progress.textContent = running ? progressText(t.sample, program.steps) : '';
      mark(commandMarks({ running, sample: t.sample, last: running ? null : state.last, count: (program.steps || []).length }));
      const shown = t.sample || known;
      if (shown && view.viewer) {
        // The last reading is drawn once more after the run ends; nothing moves the model after that.
        const pose = poseFromReadings(shown.measured);
        view.viewer.setPose(pose.radians, { snap: Boolean(t.sample) && !view.live });
        view.live = Boolean(t.sample);
        outside.textContent = pose.outside.length ? `Ngoài dải của mô hình 3D (hình vẽ bị giữ ở giới hạn): ${pose.outside.map((n) => JOINT_LABELS[n]).join(', ')}` : '';
      }
      finishUpdate(current);
    };
    const finishUpdate = (current) => {
      const running = state.running === id;
      stop.disabled = !running; back.hidden = running;
      const last = !running ? state.last : null;
      result.replaceChildren(last ? h('div', { class: `execution-result ${current.tone}` },
        h('strong', {}, `Kết quả: ${last.state}`), last.code ? h('div', {}, `${last.code}: ${resultText(last.code)}`) : '', last.detail ? h('pre', {}, last.detail) : '') : '');
      log.textContent = (state.lines || []).join('\n') || 'Chưa có dòng nhật ký.';
    };
    /** Playback of a finished run: the recorded measurement when the agent reported one, otherwise the approved plan, labelled as such. */
    const drawFrame = (src, t) => {
      const frame = src.at(t);
      joints.replaceChildren(...jointRows({ commanded: frame.commanded, measured: frame.measured }).map((row) => h('tr', {}, h('th', {}, row.label), h('td', {}, row.commanded), h('td', {}, row.measured))));
      source.textContent = `${src.label} · ${t.toFixed(1)} / ${src.duration.toFixed(1)} s`; source.className = 'twin-source';
      progress.textContent = progressText({ phase: frame.phase, step: frame.step }, program.steps);
      // a playback marks the command list only: the code tab shows live execution, never a replay
      [...steps.children].forEach((li, i) => { li.classList.remove('done', 'failed'); li.classList.toggle('current', frame.phase === 'program' && i === frame.step); });
      codeLines.forEach((row) => row.classList.remove('current', 'failed'));
      if (view.viewer) {
        const pose = poseFromReadings(frame.measured || frame.commanded);
        view.viewer.setPose(pose.radians);
        outside.textContent = pose.outside.length ? `Ngoài dải của mô hình 3D (hình vẽ bị giữ ở giới hạn): ${pose.outside.map((n) => JOINT_LABELS[n]).join(', ')}` : '';
      }
    };
    const endReplay = () => { clearInterval(view.replayTimer); view.replay = null; replayButton.textContent = 'Phát lại'; view.update(); };
    const beginReplay = async () => {
      if (state.running === id) return;
      clearInterval(view.replayTimer);
      const recording = await bridge.programRecording?.().catch(() => null);
      const src = replaySource({ recording: recording?.id === id ? recording : null, steps: program.steps, state: state.last?.state });
      if (!src) { source.textContent = 'Không có dữ liệu hay chương trình để phát lại.'; return; }
      const started = performance.now();
      view.replay = { src, done: false }; replayButton.textContent = 'Dừng phát lại';
      const frame = () => {
        const t = Math.min((performance.now() - started) / 1000, src.duration);
        drawFrame(src, t);
        if (t >= src.duration) { clearInterval(view.replayTimer); view.replay.done = true; replayButton.textContent = 'Phát lại'; }
      };
      view.replayTimer = setInterval(frame, 50); frame();
    };
    const poll = async () => {
      if (view.closed || state.running !== id || !bridge.programTelemetry) return;
      const next = await bridge.programTelemetry().catch(() => null);   // a telemetry problem never affects Stop
      if (next?.running === id) view.telemetry = next;
      else if (next && view.telemetry.sample) view.telemetry = { ...view.telemetry, sample: next.sample || view.telemetry.sample };
      else if (next) view.telemetry = { ...view.telemetry, lastPose: next.lastPose };
      view.update();
    };
    view.timer = setInterval(poll, TELEMETRY_POLL_MS);
    if (bridge.programTelemetry) bridge.programTelemetry().then((last) => { if (last?.sample && state.running !== id || last?.lastPose && !view.telemetry.sample) { view.telemetry = last; view.update(); } }).catch(() => {});
    execution = view;
    view.update();
    void loadSource();
  }

  function closeExecution() {
    if (!execution) return;
    execution.closed = true; clearInterval(execution.timer); clearInterval(execution.replayTimer); execution.viewer?.dispose(); execution = null; listKey = '';
  }

  function draw() {
    if (disposed) return;
    const finishedId = state.last?.program?.id;
    const wanted = state.running ? { id: state.running, program: state.program } : finishedId && finishedId !== dismissed ? { id: finishedId, program: state.last.program } : null;
    if (wanted?.program) {
      if (execution?.id !== wanted.id) { closeExecution(); openExecution(wanted.program, wanted.id); }
      else execution.update();
      return;
    }
    closeExecution();
    const key = JSON.stringify([state.enabled, state.commissioned]);
    if (key !== listKey) { listKey = key; renderList(); }
  }

  const refresh = async () => {
    const next = await bridge.programStatus().catch(() => null);
    if (!disposed) await readiness.refresh();
    if (disposed) return;
    if (!next) return;       // the station did not answer: keep what is on screen, never invent a state
    const first = !state.enabled && next.enabled;
    const learned = !statusKnown; statusKnown = true; if (learned) listKey = '';
    if (state.running && !next.running) {
      programs = programs.filter((p) => p.id !== state.running);   // an execution is used once: never offer Start again
      if (execution) { const last = await bridge.programTelemetry?.().catch(() => null); if (execution && last?.sample) execution.telemetry = last; }
    }
    const ended = state.running && !next.running;
    state = next; draw();
    if (ended) loadRuns().then(paintPrograms);
    else if (!next.running && Date.now() - sessionAt > SESSION_POLL_MS) loadRuns().then(paintPrograms);
    if (first && !next.running) load();
  };

  onDispose(() => { disposed = true; closeExecution(); });
  renderList();
  loadRuns().then(paintPrograms);
  every(refresh, 500);
}
