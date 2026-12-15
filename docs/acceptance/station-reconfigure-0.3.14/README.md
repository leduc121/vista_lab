# Desktop 0.3.14: station reconfiguration (acceptance, fake follower, isolated)

`xvfb-run -a node scripts/robot-setup-reconfigure-acceptance.cjs <dir>` — real Electron window, temporary copy-style station, FAKE follower serials, in-memory Education API on loopback. No serial port, no motor, nothing outside loopback.

Covered: current station card (school, robot, Follower, Edge Device, server verdict); Unbind (= Suspend the station's Edge Device, confirmation, locked button + loading, Done, configuration and calibration byte identical, nothing revoked); Resume; robot changed on the Web (withdrawn device) reconfigured in one click; enrollment code for an account that cannot register devices (missing, wrong-robot, right code); a teacher is told to use Change robot on the Web when the current device is still active.

Ownership is never changed here: switching a station is configuration only; the backend forbids transferring robot ownership.
Not run: a real SO-101 (BLOCKED_BY_HARDWARE).
