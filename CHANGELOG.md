# VISTA Lab Station 1.0.0

## Changes since 0.3.16
- Calibration: pressing Start Calibration may replace the working calibration. The old files are backed up and the station profile follows the new one.
- Robot Setup: email, password and enrollment code are visible; nothing runs until "Thiết lập". The same robot can be re-enrolled after its Edge Device was withdrawn.
- One sign-in, on the Operator screen. A valid binding opens the dashboard; an unbound or refused station opens Robot Setup, which has no sign-in of its own (school, role and robot.control are checked again). Changing school or robot is under Devices & Station. Tokens stay in the main process.
- "Duy trì đăng nhập": with an OS keyring, only the encrypted refresh token and email are kept; start-up repeats the permission and Binding checks. Đăng xuất deletes it; Thoát (close) does not.
- Digital Twin: no invented pose. Before live data it shows the last encoder pose of the same robot and calibration, labelled as not live, or no robot at all.
- "Về HOME" is named as the middle pose; a completed run returns to the pose it started from.
- Loading indicator no longer restarts; dark theme for search, filters and scrollbars; physical execution ON/OFF and the enable button on the success screen.
- Restoring a session shows a centred waiting screen with a retry when the server cannot be reached; the permission answer and the school's robots are asked once instead of twice; timings are written to the station log.
- Robot Programs: tabs All / Waiting / Already run. The list is the open Lab Session as the server has it (needs the Education API with `devices/me/robot-executions/lab-session`), refreshed by itself; if the server cannot answer, "Already run" falls back to this computer's log. A rerun needs a new approval.
- The Binding check at start-up asks less and at once: an Instructor is no longer sent to the School Administrator robot list first, classrooms are read together, and the busy check runs alongside.

## Upgrade
Install over 0.3.x. Configuration, calibration files, binding, enrolled identities and downloaded models are in the user's home and are not part of the package.

## Scope and limits
- VLA is inference only on recorded samples. It does not control a robot.
- Packages are unsigned. Ubuntu x64 .deb is the accepted target; Windows and macOS are built by CI and not tested on hardware.
- There is no control to switch physical execution off again from Robot Setup.
- Digital Twin poses still need to be compared with the real Follower by the Owner.
