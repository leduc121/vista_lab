#!/usr/bin/env bash
# Creates the separate Python environment the Desktop "VLA Model Demo" runs in. Nothing else on the machine is modified.
#   bash vla/setup-vla.sh                       fresh environment (downloads several GB: torch + CUDA libraries)
#   bash vla/setup-vla.sh --from /path/python   reuse an existing LeRobot environment (only the missing packages are added to the new one)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
target="${VISTA_VLA_HOME:-$HOME/.local/share/vista-vla}/venv"
if [ "${1:-}" = "--from" ]; then
  "${2:?usage: setup-vla.sh --from /path/to/python}" -m venv --system-site-packages "$target"
  "$target/bin/pip" install -q "transformers==5.5.4" num2words av
else
  command -v python3.12 >/dev/null || { echo "Python 3.12 is required."; exit 1; }
  python3.12 -m venv "$target"
  "$target/bin/pip" install -q -r "$here/requirements.txt"
fi
"$target/bin/python" "$here/vla_demo.py" status | head -c 300; echo
echo "VLA environment: $target"
