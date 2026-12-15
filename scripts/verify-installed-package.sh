#!/usr/bin/env bash
# A real `apt install` of the built .deb into a clean Ubuntu 24.04 container, then the installed program is started and driven from here.
# Nothing is installed on this machine; the fake follower and the in-memory API are used; no serial port exists in the container.
#   scripts/verify-installed-package.sh "dist/phase6-candidate/VISTA Lab Station-<version>-amd64.deb"
# Needs docker and the ubuntu:24.04 image. The container gets an unconfined seccomp/AppArmor profile so Chromium's own sandbox can start inside it.
set -euo pipefail
cd "$(dirname "$0")/.."
DEB=$(realpath "$1"); NAME=vista-install-check; WORK=$(mktemp -d /tmp/vista-install-check.XXXXXX)
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT
cp "$DEB" "$WORK/package.deb"; chmod 755 "$WORK"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --network host --security-opt seccomp=unconfined --security-opt apparmor=unconfined -v /tmp:/tmp ubuntu:24.04 sleep infinity >/dev/null
docker exec -e DEBIAN_FRONTEND=noninteractive "$NAME" bash -c "apt-get update -qq && apt-get install -y -qq xvfb xauth procps libasound2t64 libgbm1 >/dev/null && apt-get install -y -qq '$WORK/package.deb' >/dev/null"
docker exec "$NAME" dpkg-query -W -f='installed: ${Package} ${Version} ${Status}\n' vista-lab-station
docker cp "$NAME:/opt/VISTA Lab Station/resources/app.asar" "$WORK/app.asar"
node -e 'const a=require("@electron/asar"),f=process.argv[1];const l=a.listPackage(f);const n=l.filter((x)=>/so101.*\.(stl|urdf)$/i.test(x)).length;const b=JSON.parse(a.extractFile(f,"build-info.json"));console.log(`installed app.asar: commit ${b.commit ?? b.sourceCommit} dirty ${b.dirty}, ${n} SO-101 model files`);if(n<14)process.exit(1)' "$WORK/app.asar"
cat > "$WORK/run-installed.sh" <<'RUN'
#!/usr/bin/env bash
envs=(); while IFS='=' read -r -d '' k v; do case $k in VISTA_SMOKE_EXECUTABLE) ;; VISTA_*|NODE_ENV|HOME) envs+=(-e "$k=$v") ;; esac; done < <(env -0)
docker exec -i "${envs[@]}" --user "$(id -u)" vista-install-check xvfb-run -a "/opt/VISTA Lab Station/vista-lab-station" "$@" &
child=$!
trap 'docker exec vista-install-check pkill -TERM -f remote-debugging-port= >/dev/null 2>&1; wait $child' TERM INT
wait $child
RUN
chmod 755 "$WORK/run-installed.sh"
export VISTA_SMOKE_EXECUTABLE="$WORK/run-installed.sh"
node scripts/installed-startup-check.cjs "${VISTA_INSTALL_SHOT:-/tmp/vista-installed-login.png}"
node scripts/robot-setup-oneclick-acceptance.cjs "${VISTA_INSTALL_SHOTS:-/tmp/vista-installed-shots}"
