const ASSIGNMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DUPLICATE_WINDOW_MS = 1500;

function parseAssignmentDeepLink(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const raw = /^vista-lab:\/\/assignment\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.exec(value);
  if (!raw) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'vista-lab:' || url.hostname !== 'assignment' || url.username || url.password || url.port || url.search || url.hash) return null;
  const assignmentId = raw[1];
  if (!ASSIGNMENT_ID.test(assignmentId) || url.pathname !== `/${assignmentId}`) return null;
  return { assignmentId };
}

function findAssignedClassroomAssignment(assignmentId, response) {
  if (!ASSIGNMENT_ID.test(String(assignmentId || ''))) return null;
  const rows = Array.isArray(response) ? response : Array.isArray(response?.labs) ? response.labs : [];
  return rows.find((row) => [row?.classroom_assignment_id, row?.classroomAssignmentId, row?.id].includes(assignmentId)) || null;
}

function createAssignmentDeepLinkQueue(deliver, { now = Date.now, duplicateWindowMs = DUPLICATE_WINDOW_MS } = {}) {
  let ready = false;
  const pending = new Set();
  const deliveredAt = new Map();
  const flush = () => {
    if (!ready) return;
    const ids = [...pending];
    pending.clear();
    for (const id of ids) {
      deliveredAt.set(id, now());
      deliver(id);
    }
  };
  return {
    enqueue(value) {
      const parsed = parseAssignmentDeepLink(value);
      if (!parsed) return false;
      const { assignmentId } = parsed;
      const last = deliveredAt.get(assignmentId);
      if (pending.has(assignmentId) || (last !== undefined && now() - last < duplicateWindowMs)) return false;
      pending.add(assignmentId);
      flush();
      return true;
    },
    setReady() { ready = true; flush(); },
  };
}

module.exports = { parseAssignmentDeepLink, findAssignedClassroomAssignment, createAssignmentDeepLinkQueue };
