# Hugging Face LeLab — attribution

VISTA Desktop's **Robot Control Station** is built on **Hugging Face LeLab** (https://github.com/huggingface/leLab) and **LeRobot** (https://github.com/huggingface/lerobot).

| | |
|---|---|
| Project | LeLab — "LeRobot but on your browser" |
| Copyright | Copyright 2025 The HuggingFace Inc. team. All rights reserved. |
| License | Apache License, Version 2.0 (`LICENSE` in this directory and in `../lelab-frontend/`, unmodified) |
| Version / commit used | v0.1.0 · commit `9b5afaee33baa1d773e499937564f3831d25de22` |

## What is unmodified
- The **LeLab backend** (Python, `lelab.server`) and **LeRobot 0.6.0** run unmodified from their own virtualenv (`uv tool install`). They are not redistributed here.

## What is modified (this repository)
- `third_party/lelab-frontend/` is a **fork of LeLab's `frontend/` at the commit above**, modified by VISTA. Every modified file carries a
  "MODIFIED BY VISTA" header; files authored by VISTA are marked as such. The full list of changes is in `third_party/lelab-frontend/VISTA_CHANGES.md`
  and is shown in the app under **About → Open-source licenses**.
- Branding was replaced with "VISTA Robotics" (permitted; trademark and copyright notices of Hugging Face are retained in this file, in the app's licenses page and in file headers).
- VISTA's own code (`lelab-service.js`, `lelab-gateway.js`, `lelab-policy.js`, `lelab-station.js`) is not part of LeLab.
- LeLab's URDF/mesh assets are served by the unmodified backend; the SO-101 model files in `renderer/assets/so101` keep their own LICENSE/NOTICE.
- Third-party packages bundled into the frontend (React, three.js, Radix UI, Tailwind CSS, urdf-loader, etc.) keep their own licenses.

The names and marks "Hugging Face", "LeRobot" and "LeLab" belong to their owners; VISTA does not claim authorship of LeLab or LeRobot.
