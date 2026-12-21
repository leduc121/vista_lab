# VISTA Lab Station 1.5.1

- Halogen rim grasp now pinches the bulb's wall (fixed jaw inside the rim, moving jaw outside), the way the arm really holds it. **Do not use the 1.5.0 rim mode on the robot: it closed the jaws across the whole bulb.**
- Placement: the bulb's centre (one radius from the fixed jaw), not the jaw, goes over the hole (always in rim mode; opt-in for the centre-of-box mode). Optional camera height and hole height remove perspective error. A rim-mode run is refused when the release height is more than 20 mm above the grasp height.
- Optional check at the pre-grasp: the bulb is detected again; hidden or moved means the arm goes back the way it came without descending.
- After the lift, the jaw read-back says whether something is held (reported, not a stop). A failed run keeps its trajectory and trace in `failed-run.json`; ARM_STALLED names the phase.
- No change to gripper force, joint limits, tracking guard, STOP or collision checks. ACT, SmolVLA and the detectors are unchanged.

# VISTA Lab Station 1.5.0

- AI Task, Vision + FK/IK, halogen bulb: a new choice **Vành bóng (từ trên xuống)**, off by default. The rim is traced as an ellipse inside the detector's box; the jaws are placed on both sides of it, the arm travels above the bulb's measured top and descends vertically, and the bulb's centre (not the jaw) is put over the hole. It plans nothing when the rim is not clear or its size does not match the ruler measurement. A real run additionally needs the calibration check point within 7.5 mm. No gripper force, joint limit, tracking guard or collision check changed. ACT and SmolVLA are unchanged.
- Halogen target hole: optional minimum opening; a hole with no plannable trajectory is passed over for the next free one.

# VISTA Lab Station 1.4.0

- AI Task, Vision + FK/IK: only the Head camera is shown, using the whole Camera Live View (the view-only Wrist picture is gone). ACT keeps Head and Wrist; SmolVLA shows what its model takes. The Head camera is never shown a second time as the Wrist camera.
- Exposure controls sit with the camera selectors: Auto / Manual, the value the camera reads back, Apply and Reset Auto, saved per camera. A camera whose driver has no exposure control says so.
- A build may carry the empty-hole segmentation model (`vla/weights/emptyholes.pt`, not in git). It is used instead of `<VISTA_VLA_HOME>/yolo/emptyholes.pt`, which is left untouched, so installing the previous package restores the old detector. The halogen detector, ACT/SmolVLA models, calibration and safety checks are unchanged.

# VISTA Lab Station 1.3.0

- Robot Programs: three tabs, **Chờ chạy / Hoàn thành / Thất bại**, whose counts follow the class, source and search filters. An approval that expired or was withdrawn before anything ran is listed apart and is not counted as a failure. Completed and failed runs stay readable after the Lab Session ends (needs the matching Web/API release; an older server still shows the open sessions). Cards are a responsive grid; colour shows the execution state, the badge shows real or fake robot.
- AI model download: a progress window with real byte counts, Cancel and Retry. Every file the runtime loads is checked against the pinned commit and re-hashed before use. A model downloaded by an earlier version must be prepared once more (cached files are reused).
- AI Task screen: compact layout, camera and Digital Twin side by side, Run/STOP always in reach, details under "Cài đặt nâng cao". Operators see only the models their school activated.
- Includes the 1.2.2 model integrity re-check and the station binding identity fix (an existing identity is kept on a repeated enrolment).
- Vision + FK/IK, ACT/SmolVLA inference, camera selection, calibration, motor control, execution backend and safety gates are unchanged.

# VISTA Lab Station 1.2.2

- AI models: before every plan and every physical Start the station hashes `model.safetensors` ON DISK again and compares it with the school's pinned SHA-256 (it no longer trusts the registry record or the file's existence). A file that was edited, replaced or damaged after the download is refused, its local record is removed, and the mismatch is reported through the existing verification API. A good verdict the server already has is not re-sent at every Start.
- Download, pinned-revision fetch, checksum verification, per-station report and "disabled model does not run" are unchanged from 1.2.1. No server change is required; works with servers that approve a model on its reference checksum.
- Vision + FK/IK, ACT/SmolVLA inference, camera, calibration and motion safety are unchanged.

# VISTA Lab Station 1.2.1

- Operator Queue and Execution History: every card has the same width and height, header/body/footer aligned, Start Execution pinned to the bottom, long content and "Chi tiết và kế hoạch" scroll inside the card (UI only; no change to execution, Vision, FK/IK, ACT, camera or Coding Studio logic).

# VISTA Lab Station 1.2.0

## Changes since 1.1.0
- Approved Programs shows two kinds of approved program: **Assignment** submissions and **Coding Studio** requests (programs a Student wrote on their own and an Instructor approved). A filter splits the queue (All / Assignments / Coding Studio) and the history; each item carries a source badge.
- A Coding Studio item shows its own fields: program title and description, language (Python / Blockly), student and classroom, the Instructor's review and score, the source SHA-256, the MuJoCo simulation result, the robot and who approved it. Assignment-only fields are not shown (no "undefined"/"null").
- The same gates apply to both kinds: preview, Digital Twin, pose preflight, Operator confirmation, claim, Start, STOP, telemetry, result, Return to Rest. The Operator cannot edit an approved program.
- Compatible both ways: the station asks the server for `sources=ASSIGNMENT,CODING_STUDIO`; a server or Edge client that does not know it sends Assignment programs only. An older Desktop never asks, so it never receives a Coding Studio program.
- New result text for an approval the Instructor withdrew after approving (`REVIEW_REVOKED`).
- Vision + FK/IK, ACT, SmolVLA, camera setup and calibration are unchanged from 1.1.0.

# VISTA Lab Station 1.1.0 (candidate)

## Changes since 1.0.0
- AI Task in AI Models / VLA: choose Vision + FK/IK, ACT or SmolVLA, type a prompt (English or Vietnamese), see the camera and the Digital Twin side by side, Preview the motion, then Start / STOP on the real follower.
- Vision + FK/IK is not a VLA model: colour (or the team's YOLO weights) -> table calibration -> IK -> pick-and-place. Live Object Detection with boxes, names and confidence while the camera is open (at most 4 frames a second, read only).
- ACT and SmolVLA run one predicted chunk per Start, checked against the commissioned limits first; they are not closed-loop and are not expected to complete a pick-and-place on this robot.
- Start needs a live camera frame, a pose read from the robot, a passing station check and the Operator's support confirmation. STOP is never gated. The station's limits, motor lock, tracking guard and telemetry are the same as for approved programs.
- Camera calibration (4 points) and a read-only preflight (`vla/ai_preflight.py`) for calibration, joint limits and model compatibility.
- Source and licence of `edge/checkik_kinematics` recorded (own code; Apache-2.0 URDF with its licence text).

## Scope and limits
- Physical acceptance of the AI Task is pending. AI runs need an Operator (Instructor or School Admin with robot.control); they do not need per-run approval and are logged on this computer only.
- Models and YOLO weights are not part of the package: models are imported on the machine, YOLO needs `ultralytics` (AGPL-3.0) and weights of the team.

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
