# Hugging Face LeLab — attribution

VISTA Desktop's **Robot Control Station** runs **Hugging Face LeLab** (https://github.com/huggingface/leLab) as a managed local service and embeds its web UI.

| | |
|---|---|
| Project | LeLab — "LeRobot but on your browser" |
| Copyright | Copyright 2025 The HuggingFace Inc. team. All rights reserved. |
| License | Apache License, Version 2.0 (`LICENSE` in this directory, copied unmodified from the installed package) |
| Version / commit used | v0.1.0 · commit `9b5afaee33baa1d773e499937564f3831d25de22` |
| NOTICE file upstream | none shipped in the installed package (checked `dist-info/licenses`: LICENSE only) |

## What VISTA does with it
- **No LeLab source is copied or modified in this repository.** LeLab is installed separately (`uv tool install`, its own virtualenv with LeRobot 0.6.0) and started unmodified (`python -m uvicorn lelab.server:app`).
- VISTA code added here (`lelab-service.js`, `lelab-gateway.js`, `lelab-policy.js`, `lelab-station.js`) is VISTA's own: lifecycle management, a loopback gateway that filters requests, and exclusive hardware ownership. It is not part of LeLab.
- If a future release **bundles or patches** LeLab files, each modified file must carry a prominent change notice, this attribution must ship with the package, and the files must be listed here.
- LeLab's own dependencies (LeRobot — Apache-2.0, React, three.js, etc.) keep their own licenses; they are not redistributed by this repository. Review them when bundling.
- The name and marks "Hugging Face", "LeRobot" and "LeLab" belong to their owners; VISTA does not claim authorship of LeLab.
