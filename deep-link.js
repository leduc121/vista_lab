const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const ASSIGNMENT_URI = new RegExp(`^vista-lab://assignment/(${UUID})$`);

function parseDeepLink(uri) {
  if (typeof uri !== 'string' || uri.length > 128) return null;
  const match = ASSIGNMENT_URI.exec(uri);
  return match ? { assignmentId: match[1] } : null;
}

function createPendingNavigation() {
  let target = null;
  return {
    offer(uri) {
      const parsed = parseDeepLink(uri);
      if (!parsed || target?.assignmentId === parsed.assignmentId) return false;
      target = parsed;
      return true;
    },
    peek() { return target ? { ...target } : null; },
    consume(assignmentId) {
      if (target?.assignmentId !== assignmentId) return false;
      target = null;
      return true;
    }
  };
}

function isDeepLinkBusy({ simulation = false, recording = false, teleoperation = {} } = {}) {
  return Boolean(simulation || recording || Object.values(teleoperation || {}).some((pair) => pair?.enabled || pair?.deadmanHeld));
}

module.exports = { parseDeepLink, createPendingNavigation, isDeepLinkBusy };
