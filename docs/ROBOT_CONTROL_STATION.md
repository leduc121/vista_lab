# Robot Control Station (embedded Hugging Face LeLab)

**Integration type: EMBEDDED_LOCAL_SERVICE (Option A).** VISTA Desktop owns the LeLab process and shows its UI in a sandboxed `WebContentsView`. It is not a rewrite and not an external browser tab.

## Architecture
```
Renderer (VISTA nav "Robot Control Station")  ──IPC lelab:*──►  main.js
                                                                  │ RobotControlStation (lelab-station.js)
   WebContentsView (partition vista-lelab-station, sandbox,       │   ├─ LeLabService  (lelab-service.js)   python -m uvicorn lelab.server:app, 127.0.0.1:<random>, minimal env, HF offline
   no preload, will-navigate/open/permissions denied,             │   ├─ LeLabGateway  (lelab-gateway.js)   127.0.0.1:<random>  token→HttpOnly cookie, Host/Origin pinned, CSP, CORS stripped
   onBeforeRequest allows only the gateway origin)  ◄─────────────┘   └─ policy + HardwareArbiter (lelab-policy.js)
```
- Electron sandbox, contextIsolation and webSecurity stay ON. The embedded view has no preload/IPC and cannot reach the network except the gateway.
- Opening the screen / starting the service never opens a serial port. Motors move only after the operator presses LeLab's own Start **and** the gateway accepts the request.

## Gateway policy (default deny)
- Allowed: static UI, status reads, port/camera/robot-record bookkeeping, stop/complete calls, `/ws/joint-data` live joints.
- **Gated** (`/move-arm` = LeLab "start teleoperation", `/start-calibration`): must match `<userData>/so101-pair.json` — each port's `/dev/serial/by-id/...<serial>` real path (so a changed plug order cannot swap the arms), calibration file name accepted, **SHA-256 of the calibration file equals the pinned working hash**, no other process holds either port (`/proc/*/fd` scan), Edge runtime has no connected/armed follower, and the hardware lease is free. Legacy `Teleop` / `Arm_Left` and any changed calibration are refused. Calibration refuses to overwrite the working IDs.
- Refused outright: `DELETE` (protects calibration), dataset recording, inference, training/jobs, uploads, Hugging Face login, self-update and extra installs (P2 / network).
- **Backend isolation (no reliance on CORS):** on POSIX the LeLab backend has **no TCP listener** — `uvicorn --uds` inside an owner-only `0700` directory (`$XDG_RUNTIME_DIR/vista-lelab-*`), removed on stop. Browsers, DNS-rebinding pages and other users cannot reach it; only the gateway (and processes of the same OS user, who can open `/dev/ttyACM*` directly anyway) can. Windows falls back to loopback TCP on a random port (documented residual: LeLab sends `CORS *`).
- **Direct-call backstop (`_guardOnce`, every 0.5 s):** LeLab teleoperation/calibration that is active without a lease, or that overlaps an Edge-held follower, is stopped immediately (`POST /stop-teleoperation|/stop-calibration`) and logged as `UNAUTHORIZED_BACKEND_ACTIVITY` (shown in the UI). This is detection + immediate stop, not prevention, for same-user callers.
- Not covered: an unmanaged LeLab/terminal process started outside Desktop (e.g. `lelab` from a shell) — software cannot stop it; the start gate refuses while any process holds the ports, and the operator must not run it during Desktop sessions.

## Exclusive hardware ownership
`HardwareArbiter` owners: `MANUAL_TELEOPERATION`, `CALIBRATION`, `PHYSICAL_LESSON_EXECUTION`, none. While LeLab holds the arms, `edge:connect`, `edge:calibration-start` and `edge:physical-arm` are refused; while the Edge has a connected/armed follower, LeLab's start is refused. The lease is released when LeLab reports the session inactive (1 s poll), on stop, or if the service exits.

## Operator rules (unchanged safety model)
Start puts torque on the Follower immediately and LeLab applies no motion clamp: place both arms in the same middle pose first; supervisor at the Follower motor power supply = emergency stop; stopping disables torque (the arm sags — support it). Not available: dataset recording/training/replay (P2), camera preview until a camera exists (shows NOT CONNECTED).

## Config
`<userData>/so101-pair.json` (schema `vista.so101.pair.v1`, owner-written; absent ⇒ station refuses to start), `VISTA_LELAB_PYTHON` (default `~/.local/share/uv/tools/lelab/bin/python`), logs `<userData>/logs/robot-control-station.jsonl`, `lelab-service.log`.

## Tests
`node --test tests/lelab-station.test.cjs` (12): route policy, pair config, swapped-port/legacy/changed-calibration/busy-port refusals, arbiter, fake-/proc holder scan, service lifecycle, gateway auth/CSP/CORS, lease + Edge lockout, stop sequence. Real-service smoke (no hardware): service + gateway against installed LeLab: UI, assets and read APIs 200, `/datasets` 403, clean stop.
Not covered: Electron-rendered embedded view (AppArmor blocks the Electron sandbox on this host), real teleoperation (needs owner approval at the robot).
