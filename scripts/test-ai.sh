#!/usr/bin/env bash
# Python tests of the AI task (language, vision, motion, execution adapter). No model download, no serial port, no robot.
set -euo pipefail
python="${VISTA_VLA_PYTHON:-${VISTA_VLA_HOME:-$HOME/.local/share/vista-vla}/venv/bin/python}"
if [ ! -x "$python" ]; then echo "SKIP test:ai — no AI environment at $python (run vla/setup-vla.sh)"; exit 0; fi
cd "$(dirname "$0")/.."
PYTHONDONTWRITEBYTECODE=1 "$python" -m unittest discover -s tests/ai -v
