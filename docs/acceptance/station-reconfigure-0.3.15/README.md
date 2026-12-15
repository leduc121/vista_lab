# Desktop 0.3.15: Robot Setup (final UI) and station hand-over

Evidence is isolated: real Electron window, temporary station, FAKE follower serials, in-memory school API on loopback. No serial port, no motor, nothing outside loopback. No real SO-101 was used (BLOCKED_BY_HARDWARE).

UI: no illustration, no Advanced section on the normal screen (technician link at the bottom), at most the school/robot picker and the enrollment code after sign-in, one **Thiết lập** button, real step list with spinner, Done, plain errors with Retry.

Commands: `xvfb-run -a node scripts/robot-setup-oneclick-acceptance.cjs <dir>` (5 checks), `xvfb-run -a node scripts/robot-setup-reconfigure-acceptance.cjs <dir>` (7 checks), `node --test` (27 + 251), by hand: `node scripts/robot-setup-sandbox.cjs`.

## Hand-over from machine A to machine B (tests/robot-setup-auto.test.cjs)
1. A: School Admin presses "Gỡ liên kết trạm này" -> A's Edge Device is **suspended** (reversible), files and calibration byte-identical.
2. Web: the School Admin withdraws A's device (Change robot / revoke; Desktop never revokes).
3. B (another computer, its own Follower and calibration): one run enrolls a new device for the same robot; the station card shows the school and robot names read from the school (not guessed) and Binding valid.
4. A stays withdrawn; the school has exactly one active device for the robot.

Known behaviour, stated plainly: if A is only **suspended**, the backend still lets B take the robot, so a suspended A and an active B coexist and A could be resumed. For a final hand-over withdraw A on the Web first.
Ownership of the robot is never changed by any of this.
