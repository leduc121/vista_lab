#!/usr/bin/env bash
set -Eeuo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT=$ROOT/install.sh
RELEASE=$ROOT/dist/phase6-candidate
TMP=$(mktemp -d /tmp/vista-installer-acceptance.XXXXXX)
trap 'rm -rf "$TMP"' EXIT
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
run_fail() { local output status=0; output=$("$@" 2>&1) || status=$?; [[ $status -ne 0 ]] || fail "Expected failure: $*"; printf '%s' "$output"; }

bash "$SCRIPT" --help | grep -q -- '--source-dir'
bash -n "$SCRIPT"
node "$ROOT/scripts/validate-download-release.cjs" --artifact-dir "$RELEASE" || fail 'candidate manifest validation failed'

run_fail bash "$SCRIPT" --preflight-only --test-mode --test-os ubuntu --test-arch riscv64 | grep -qi 'architecture'
run_fail bash "$SCRIPT" --preflight-only --test-mode --test-os fedora --test-arch x86_64 | grep -qi 'Ubuntu/Debian'
run_fail bash "$SCRIPT" --non-interactive | grep -qi 'explicit'
run_fail bash "$SCRIPT" --test-mode --source-dir "$RELEASE" --install-root "$TMP/../../../outside-installer-root" --appimage --yes | grep -qi '/tmp'

mkdir -p "$TMP/bad-source"
printf 'not an AppImage' > "$TMP/bad-source/VISTA Lab Station-0.1.1-x86_64.AppImage"
mkdir -p "$TMP/low-space-bin"
cat > "$TMP/low-space-bin/df" <<'DF'
#!/usr/bin/env bash
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
printf 'testfs 1000000 999999 1 100%% /tmp\n'
DF
chmod +x "$TMP/low-space-bin/df"
run_fail env PATH="$TMP/low-space-bin:$PATH" bash "$SCRIPT" --test-mode --source-dir "$TMP/bad-source" --install-root "$TMP/low-space-root" --appimage --yes --skip-demo-smoke | grep -qi 'dung lượng trống'
[[ ! -e $TMP/low-space-root ]] || fail 'insufficient disk space created an install root'
mkdir -p "$TMP/network-bin"
cat > "$TMP/network-bin/curl" <<'CURL'
#!/usr/bin/env bash
exit 7
CURL
chmod +x "$TMP/network-bin/curl"
run_fail env PATH="$TMP/network-bin:$PATH" bash "$SCRIPT" --test-mode --base-url https://artifact.invalid --install-root "$TMP/network-root" --appimage --yes --skip-demo-smoke | grep -qi 'Không tải được'
[[ ! -e $TMP/network-root ]] || fail 'network failure created an install root'
run_fail bash "$SCRIPT" --test-mode --source-dir "$TMP/bad-source" --install-root "$TMP/bad-install" --appimage --yes | grep -Eqi 'không khớp manifest|SHA-256 mismatch'
[[ ! -e $TMP/bad-install ]] || fail 'checksum mismatch created an install root'

mkdir -p "$TMP/appimage-root/.config/vista-lab-station" "$TMP/appimage-root/.local/share/vista-lab-station/releases/v0.1.0"
printf 'older-release-kept\n' > "$TMP/appimage-root/.local/share/vista-lab-station/releases/v0.1.0/previous.txt"
printf '{"rememberedUsername":"keep-me"}\n' > "$TMP/appimage-root/.config/vista-lab-station/config.json"
bash "$SCRIPT" --test-mode --source-dir "$RELEASE" --install-root "$TMP/appimage-root" --appimage --yes --skip-demo-smoke
APPIMAGE=$(find "$TMP/appimage-root" -type f -name 'VISTA-Lab-Station-0.1.1-x86_64.AppImage' -print -quit)
[[ -x $APPIMAGE ]] || fail 'AppImage install is missing or not executable'
APPIMAGE_SHA=$(node -e "const m=require(process.argv[1]); process.stdout.write(m.artifacts.find((a) => a.id === 'linux-appimage-x86_64').sha256)" "$ROOT/releases/v0.1.1/manifest.json")
printf '%s  %s\n' "$APPIMAGE_SHA" "$APPIMAGE" | sha256sum -c - >/dev/null || fail 'installed AppImage hash differs'
grep -q 'Exec=' "$TMP/appimage-root/.local/share/applications/vista-lab-station.desktop" || fail 'AppImage launcher is missing'
grep -q 'keep-me' "$TMP/appimage-root/.config/vista-lab-station/config.json" || fail 'existing user configuration changed'
grep -q 'older-release-kept' "$TMP/appimage-root/.local/share/vista-lab-station/releases/v0.1.0/previous.txt" || fail 'previous release data was removed during upgrade'
RERUN=$(bash "$SCRIPT" --test-mode --source-dir "$RELEASE" --install-root "$TMP/appimage-root" --appimage --yes --skip-demo-smoke)
grep -qi 'already installed' <<<"$RERUN"

bash "$SCRIPT" --test-mode --source-dir "$RELEASE" --install-root "$TMP/deb-root" --deb --yes --skip-demo-smoke
DEB_APP="$TMP/deb-root/opt/VISTA Lab Station/vista-lab-station"
[[ -x $DEB_APP ]] || fail 'DEB payload was not extracted into the disposable root'
grep -q 'Exec=' "$TMP/deb-root/usr/share/applications/vista-lab-station.desktop" || fail 'DEB launcher is missing'
RERUN=$(bash "$SCRIPT" --test-mode --source-dir "$RELEASE" --install-root "$TMP/deb-root" --deb --yes --skip-demo-smoke)
grep -qi 'already installed' <<<"$RERUN"

printf 'PASS: unsupported targets, low disk, network and checksum failures, AppImage/DEB disposable installs, launcher, config preservation, and idempotent reruns.\n'
