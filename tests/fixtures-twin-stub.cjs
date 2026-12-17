'use strict';
// Test stand-in for renderer/twin-viewer.js (WebGL is not available in jsdom).
module.exports = { mountTwinViewer: async () => ({ setPose() {}, dispose() {} }), poseFromReadings: () => ({ radians: [] }) };
