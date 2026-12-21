'use strict';
/**
 * The Operator's manual station check ("arm supported, torque off, pose read") held for ONE Lab Session, instead of once per run.
 * It only replaces the repeated manual confirmation. Every run still re-reads the pose with torque off and passes the Edge executor's own checks.
 * Memory only: restarting the app or the station forgets it. Bound to Operator, session, station robot, follower adapter, USB node and calibration.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const REASONS = {
  app_start: 'Chưa kiểm tra kể từ khi mở ứng dụng.',
  operator_logout: 'Operator đã đăng xuất.',
  operator_changed: 'Operator khác đã đăng nhập.',
  session_closed: 'Lab Session đã đóng hoặc đổi phiên.',
  session_expired: 'Lab Session đã hết hạn.',
  usb_changed: 'Cổng USB của robot đã ngắt hoặc cắm lại.',
  calibration_changed: 'Robot hoặc file calibration đã thay đổi.',
  run_not_completed: 'Lượt chạy trước không hoàn thành. Xử lý nguyên nhân rồi kiểm tra lại.',
  stop_pressed: 'Đã bấm STOP.',
  preflight_failed: 'Kiểm tra tư thế tự động không đạt.',
  torque_unexpected: 'Motor đang giữ torque ngoài lượt chạy. Đỡ tay robot, tìm nguyên nhân rồi kiểm tra lại.',
  torque_unreadable: 'Không đọc được trạng thái torque của motor. Kiểm tra cáp và nguồn rồi kiểm tra lại.',
  connection_lost: 'Mất kết nối máy chủ, không xác minh được phiên.',
  motor_owner_changed: 'Tiến trình khác đã giữ motor (teleoperation, calibration hoặc AI).',
};

/** What identifies the physical setup right now. null = the robot is not there or the station is not commissioned. Opens no port. */
function stationFingerprint(executionFile, { byId = '/dev/serial/by-id', read = fs.readFileSync, readdir = fs.readdirSync, stat = fs.statSync, lstat = fs.lstatSync } = {}) {
  try {
    const commissioningFile = JSON.parse(read(executionFile, 'utf8')).commissioning;
    const commissioningText = read(commissioningFile, 'utf8');
    const { followerSerial, calibrationFile, robotId } = JSON.parse(commissioningText);
    const link = readdir(byId).find((name) => followerSerial && name.includes(followerSerial));
    if (!link) return { usb: null };
    const usb = `${link}:${lstat(path.join(byId, link)).ino}:${stat(path.join(byId, link)).ino}`;   // a replug creates a new device node
    const calibration = crypto.createHash('sha256').update(commissioningText).update(read(calibrationFile)).digest('hex');
    return { usb, calibration, followerSerial, robotId: robotId || null };
  } catch { return null; }
}

class StationReadiness {
  constructor({ fingerprint, now = Date.now, log = () => {} }) {
    this.fingerprint = fingerprint; this.now = now; this.log = log;
    this.record = null; this.lost = 'app_start';
  }

  establish({ sessionId, expiresAt, operator }) {
    const facts = this.fingerprint();
    if (!facts?.usb) throw new Error('readiness_robot_not_found');
    if (!sessionId || !(Date.parse(expiresAt) > this.now()) || !operator) throw new Error('readiness_session_required');
    this.record = { sessionId, expiresAt: Date.parse(expiresAt), operator, usb: facts.usb, calibration: facts.calibration, checkedAt: this.now() };
    this.lost = null;
    this.log({ event: 'station_readiness', state: 'ready', sessionId });
    return this.status(operator);
  }

  invalidate(reason) {
    if (!this.record) { if (this.lost === 'app_start') return; this.lost = reason; return; }
    this.record = null; this.lost = reason;
    this.log({ event: 'station_readiness', state: 'invalidated', reason });
  }

  /** Re-evaluated on every read: expiry, Operator, USB node and calibration. */
  status(operator) {
    const r = this.record;
    if (r) {
      const facts = this.fingerprint();
      if (r.expiresAt <= this.now()) this.invalidate('session_expired');
      else if (operator !== r.operator) this.invalidate(operator ? 'operator_changed' : 'operator_logout');
      else if (facts?.usb !== r.usb) this.invalidate('usb_changed');
      else if (facts.calibration !== r.calibration) this.invalidate('calibration_changed');
    }
    if (this.record) return { state: 'ready', sessionId: this.record.sessionId, expiresAt: this.record.expiresAt, checkedAt: this.record.checkedAt };
    const state = this.lost === 'app_start' ? 'none' : this.lost === 'session_expired' ? 'expired' : 'recheck';
    return { state, reason: this.lost, text: REASONS[this.lost] || this.lost };
  }

  /** The server's view of the Lab Session(s) of this robot. Anything that cannot be confirmed ends the readiness. */
  observeSessions(server) {
    if (!this.record) return;
    if (!server?.available) { this.invalidate('connection_lost'); return; }
    const session = server.sessions.length === 1 ? server.sessions[0] : null;
    if (!session || session.id !== this.record.sessionId) { this.invalidate('session_closed'); return; }
    this.record.expiresAt = Date.parse(session.expiresAt);       // an extended session keeps its readiness
  }
}

module.exports = { StationReadiness, stationFingerprint, REASONS };
