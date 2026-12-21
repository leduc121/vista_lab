'use strict';
// Test stand-in for renderer/twin-viewer.js (WebGL is not available in jsdom). It records every pose the panel sends, so a test can check what the Twin was shown.
module.exports = {
  mountTwinViewer: async () => ({ setPose(radians) { (globalThis.__twinPoses ||= []).push(radians); }, dispose() {} }),
  poseFromReadings: (readings) => ({ radians: Object.values(readings), outside: [] }),
};
