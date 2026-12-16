Base: Hugging Face LeLab v0.1.0, commit 9b5afaee33baa1d773e499937564f3831d25de22 (frontend/), Apache-2.0.
Modified files carry a "MODIFIED BY VISTA" header; VISTA-authored files are marked as such.

- Removed (out of scope for VISTA): recording, datasets, training, inference, upload, cloud jobs, Hugging Face login, onboarding tour, update check, single-tab guard, LeLab footer/links.
- Branding: LeLab logo/title replaced by "VISTA Robotics"; new top bar and footer; About / Open-source licenses page.
- Safety UX: robot delete hidden; legacy records (Teleop, Arm_Left) never auto-selected and not usable for production; Teleoperation start and Start Calibration
  are disabled until the Desktop operator grants one-time permission, and Start Calibration needs an explicit checklist confirmation. The Desktop gateway re-validates every request.
- Find Port: kept (LeLab PortDetectionModal workflow); added USB-serial cross-check against the configured Leader/Follower serials.
- Teleoperation page: 70/30 layout (3D viewer / status+camera), explicit Stop, "Live Robot Data" shown only while joint messages are actually arriving.
- Build: lovable-tagger dev plugin removed.

## 0.3.16 — recalibration
Start Calibration starts at once: the confirmation dialog and the one-time permission step are gone (a signed-in VISTA operator is still required).
VISTA backs up the files first and points the station profile at the new calibration after it succeeds.
