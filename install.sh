#!/usr/bin/env bash
# VISTA Linux installer: safe, user-scoped installation with a pinned candidate manifest.
set -Eeuo pipefail
umask 077
APP_VERSION='0.1.1'
RELEASE_STATUS='release-candidate-not-publicly-approved'
# Set to 1 only when the pinned release binary contains the vista-lab handler.
APP_PROTOCOL_ENABLED=0
APPIMAGE_NAME='VISTA-Lab-Station-0.1.1-x86_64.AppImage'
APPIMAGE_SHA256='9a83dca09df7bdece0e6d91f036a782e11690b03ff554a46df511b917a4e91d1'
APPIMAGE_SIZE=188535322
DEB_NAME='vista-lab-station_0.1.1_amd64.deb'
DEB_LOCAL_NAME='VISTA Lab Station-0.1.1-amd64.deb'
DEB_SHA256='7d1b910575bc8663061426e4d22f167fceb50da99dace98a26905646bb16b452'
DEB_SIZE=131403906
ROBOTICS_NAME='vista-lab-station-robotics-runtime-0.1.1.tar.gz'
ROBOTICS_SHA256='dfc2542e403674a8b5b6d6fb992942fdc6dab685f079c9760394b95d886ac1f5'
ROBOTICS_SIZE=7886984
UV_VERSION='0.12.5'
UV_X86_64_SHA256='68a509da24b06b4223a1c0175fb5eb5bc79342b76cbeff0cfe51ac3f5b17b6b2'

say(){ printf '%s\n' "$*"; }
fail(){ say "Lỗi: $*" >&2; exit 1; }
usage(){ cat <<'HELP'
VISTA Lab Station — Trình cài đặt Linux

Cách dùng: bash install.sh [tùy chọn]
  --appimage | --deb       Chọn gói ứng dụng; khi chạy tương tác có thể chọn trong menu.
  --robotics               Thêm môi trường Robotics Python cô lập (tùy chọn).
  --usb-serial              Yêu cầu quyền truy cập cổng nối tiếp (Ubuntu/Debian).
  --source-dir DIR          Đọc artifact đã xác minh tại máy, không cần URL công khai.
  --base-url HTTPS_URL      Tải artifact từ thư mục HTTPS đã được cấu hình.
  --install-root DIR        Chỉ dùng với --test-mode; thư mục phải nằm dưới /tmp.
  --yes                     Xác nhận lựa chọn đã nêu bằng cờ; không được dùng để chọn thay người dùng.
  --non-interactive         Cấm mọi câu hỏi; yêu cầu --yes và lựa chọn gói explicit.
  --preflight-only          Chỉ kiểm tra môi trường.
  --test-mode               Chế độ kiểm thử disposable; không được cài vào hệ thống.
  --offline                 Không tải uv; dùng uv đã có sẵn.
  --skip-demo-smoke         Bỏ qua chạy thử GUI trong bài kiểm thử.
  --help                    Hiển thị trợ giúp.

Bản v0.1.1 hiện là release candidate nội bộ, chưa được duyệt công khai.
HELP
}
source_dir='' base_url='' install_root='' test_os='' test_arch='' appimage=0 deb=0 robotics=0 usb_serial=0
preflight=0 non_interactive=0 yes=0 test_mode=0 offline=0 skip_smoke=0
while (($#)); do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --source-dir|--base-url|--install-root|--test-os|--test-arch) (($# >= 2)) || fail "Thiếu giá trị cho $1"; key=$1; val=$2; shift 2; case $key in --source-dir) source_dir=$val;; --base-url) base_url=$val;; --install-root) install_root=$val;; --test-os) test_os=$val;; --test-arch) test_arch=$val;; esac; continue ;;
    --appimage) appimage=1;; --deb) deb=1;; --robotics) robotics=1;; --usb-serial) usb_serial=1;;
    --preflight-only) preflight=1;; --non-interactive) non_interactive=1;; --yes) yes=1;; --test-mode) test_mode=1;; --offline) offline=1;; --skip-demo-smoke) skip_smoke=1;;
    *) fail "Tùy chọn không hợp lệ: $1";;
  esac
  shift
done
if [[ -n $base_url && ! $base_url =~ ^https://[^[:space:]]+$ ]]; then fail '--base-url phải là URL HTTPS.'; fi
if ((test_mode)); then
  if ((!preflight)); then
    [[ -n $install_root && $install_root == /* ]] || fail '--test-mode yêu cầu --install-root là đường dẫn tuyệt đối dưới /tmp.'
    install_root=$(realpath -m -- "$install_root")
    [[ $install_root == /tmp/* && $install_root != /tmp ]] || fail '--test-mode chỉ cho phép thư mục con thực sự nằm dưới /tmp.'
    [[ -n $source_dir || -n $base_url ]] || fail '--test-mode yêu cầu --source-dir hoặc --base-url.'
  fi
else
  [[ -z $install_root ]] || fail '--install-root chỉ dùng trong --test-mode.'
fi
if [[ -n $source_dir && -n $base_url ]]; then fail 'Chỉ chọn một nguồn artifact.'; fi
if ((appimage && deb)); then fail 'Chỉ chọn một loại gói Desktop cho mỗi lần chạy.'; fi
if ((yes)) && ((!appimage && !deb)); then fail '--yes cần lựa chọn tường minh --appimage hoặc --deb.'; fi
if ((preflight)); then :; elif ((non_interactive && !yes)); then fail 'Chế độ không tương tác cần --yes và lựa chọn gói explicit.'; fi
if ((preflight == 0 && test_mode == 0)) && [[ $RELEASE_STATUS != approved ]]; then fail 'v0.1.1 chưa được duyệt phát hành; chỉ cho phép cài thử trong thư mục disposable /tmp.'; fi

if [[ -n $install_root ]]; then DATA_ROOT="$install_root/.local/share"; CONFIG_ROOT="$install_root/.config"; APPS_ROOT="$install_root/.local/share/applications"; else
  DATA_ROOT="${XDG_DATA_HOME:-${HOME:?}/.local/share}"; CONFIG_ROOT="${XDG_CONFIG_HOME:-${HOME:?}/.config}"; APPS_ROOT="${XDG_DATA_HOME:-${HOME:?}/.local/share}/applications"
fi
APP_ROOT="$DATA_ROOT/vista-lab-station"
if [[ -r /etc/os-release ]]; then . /etc/os-release; else ID=unknown; PRETTY_NAME='Unknown Linux'; VERSION_ID=unknown; fi
os_id=${test_os:-${ID:-unknown}}; arch=$(uname -m 2>/dev/null || printf unknown); arch=${test_arch:-$arch}
if [[ -n $test_os || -n $test_arch ]] && ((test_mode == 0)); then fail 'Tùy chọn --test-os/--test-arch chỉ dùng với --test-mode.'; fi
if [[ $os_id != ubuntu && $os_id != debian ]]; then fail 'Chỉ Ubuntu/Debian được hỗ trợ.'; fi
if [[ $arch != x86_64 && $arch != amd64 ]]; then fail 'Kiến trúc không được hỗ trợ (unsupported architecture); artifact Linux chỉ hỗ trợ x86_64.'; fi
ram_kib=$(awk '/MemTotal:/ {print $2; exit}' /proc/meminfo 2>/dev/null || true)
ram='không xác định'; [[ ${ram_kib:-} =~ ^[0-9]+$ ]] && ram=$(awk -v n="$ram_kib" 'BEGIN {printf "%.1f GiB",n/1048576}')
disk=$(df -Pk "${install_root:-$HOME}" 2>/dev/null | awk 'NR==2 {printf "%.1f GiB",$4/1048576}' || true); [[ -n $disk ]] || disk='không xác định'
space=''; command -v lspci >/dev/null && space=$(lspci 2>/dev/null | awk 'tolower($0) ~ /vga|3d controller|display controller/ {print; exit}') || true
printf '\nVISTA Lab Station %s — Kiểm tra trước cài đặt\n  Hệ điều hành: %s (%s %s)\n  Kiến trúc: %s\n  RAM / dung lượng trống: %s / %s\n  Desktop: %s\n  GPU: %s\n' "$APP_VERSION" "${PRETTY_NAME:-Linux}" "$os_id" "${VERSION_ID:-unknown}" "$arch" "$ram" "$disk" "${XDG_CURRENT_DESKTOP:-${DESKTOP_SESSION:-không phát hiện}}" "${space:-không phát hiện; dùng cấu hình CPU mặc định}"
if [[ -n $base_url ]] && ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then fail 'Cần curl hoặc wget để tải HTTPS; preflight chỉ phát hiện, không tự cài package.'; fi
command -v sha256sum >/dev/null 2>&1 || fail 'Thiếu sha256sum từ coreutils; chưa có thao tác cài đặt.'
if ((robotics)) && ! command -v tar >/dev/null 2>&1; then fail 'Thiếu tar để giải nén Robotics source; chưa có thao tác cài đặt.'; fi
if ((preflight)); then
  installed_app=$(dpkg-query -W -f='${Version}' vista-lab-station 2>/dev/null || true)
  if [[ -n $installed_app ]]; then say "Desktop DEB: đã cài version $installed_app."; elif [[ -x "$APP_ROOT/releases/v$APP_VERSION/$APPIMAGE_NAME" ]]; then say "Desktop AppImage: đã cài version $APP_VERSION."; else say 'Desktop: chưa cài trong thư mục VISTA hoặc qua DEB.'; fi
  printf 'Package version checks (read-only):\n'
  if command -v dpkg-query >/dev/null 2>&1; then
    for package in libgtk-3-0 libnotify4 libnss3 libxss1 libxtst6 xdg-utils libatspi2.0-0 libuuid1 libsecret-1-0; do
      installed=$(dpkg-query -W -f='${Version}' "$package" 2>/dev/null || true)
      if [[ -n $installed ]]; then say "  $package $installed — installed"; else say "  $package — missing; DEB/apt installs only unsatisfied dependencies after confirmation"; fi
    done
  else say '  dpkg-query unavailable; installed system package versions cannot be checked.'; fi
  robot_python="$APP_ROOT/robotics/releases/v$APP_VERSION/source/edge/robot-runtime/.venv/bin/python"
  if [[ -x $robot_python ]]; then
    py_version=$($robot_python -c 'import sys; print(".".join(map(str,sys.version_info[:3])))' 2>/dev/null || printf unknown)
    if [[ $py_version == 3.12.14 ]]; then say "Robotics Python: $py_version — compatible"; else say "Robotics Python: $py_version — incompatible; lock requires 3.12.14"; fi
    while IFS='=' read -r package wanted; do
      installed=$($robot_python -c 'import importlib.metadata as m,sys; print(m.version(sys.argv[1]))' "$package" 2>/dev/null || true)
      if [[ $installed == "$wanted" ]]; then say "  $package $installed — compatible"; elif [[ -n $installed ]]; then say "  $package $installed — incompatible; lock requires $wanted"; else say "  $package $wanted — missing"; fi
    done <<'PACKAGES'
lerobot=0.6.1
feetech-servo-sdk=1.0.0
torch=2.7.1+cpu
torchvision=0.22.1+cpu
numpy=2.2.6
mujoco=3.17.0
paho-mqtt=2.2.0
pyserial=3.5
pyinstaller=6.19.0
cmake=3.31.6
PACKAGES
  else say 'Robotics: chưa có Python environment do VISTA quản lý; không thay bằng system Python/Conda.'; fi
  if id -nG "$USER" 2>/dev/null | tr ' ' '\n' | grep -qx dialout; then say 'USB serial: user đã thuộc nhóm dialout.'; else say 'USB serial: user chưa thuộc nhóm dialout.'; fi
  [[ -r /etc/udev/rules.d/99-vista-so101.rules ]] && say 'USB serial: VISTA udev rule present.' || say 'USB serial: VISTA udev rule missing.'
  say 'Preflight hoàn tất; không thay đổi tệp hoặc package.'; exit 0
fi
if ((!appimage && !deb)); then
  [[ -r /dev/tty && -w /dev/tty ]] || fail 'Cần terminal tương tác để chọn gói.'
  printf 'Chọn gói Desktop: [1] AppImage (khuyên dùng, user-scoped) [2] DEB (cần xác nhận sudo): ' >/dev/tty
  read -r choice </dev/tty; case $choice in 1) appimage=1;; 2) deb=1;; *) fail 'Lựa chọn không hợp lệ.';; esac
fi
if ((!yes)); then
  [[ -r /dev/tty && -w /dev/tty ]] || fail 'Cần terminal để xác nhận cài đặt.'
  say 'Thành phần: Desktop đã chọn; Robotics và quyền USB nối tiếp là tùy chọn.'
  printf 'Cài thêm môi trường Robotics Python cô lập? [y/N] ' >/dev/tty; read -r yn </dev/tty; [[ $yn =~ ^[Yy]$ ]] && robotics=1 || true
  printf 'Cấu hình quyền truy cập USB serial (thêm người dùng vào dialout)? [y/N] ' >/dev/tty; read -r yn </dev/tty; [[ $yn =~ ^[Yy]$ ]] && usb_serial=1 || true
  printf 'Tiếp tục? Điều này sẽ ghi dữ liệu ứng dụng vào %s' "$APP_ROOT" >/dev/tty
  ((deb)) && printf ' và dùng apt để cài gói hệ thống' >/dev/tty
  ((usb_serial)) && printf ' và thay đổi nhóm dialout của người dùng' >/dev/tty
  printf '. [y/N] ' >/dev/tty; read -r yn </dev/tty; [[ $yn =~ ^[Yy]$ ]] || fail 'Đã hủy theo lựa chọn người dùng.'
else
  say 'Đã xác nhận các thành phần qua cờ --yes.'
  if ((usb_serial)); then fail 'Không cho phép thay đổi nhóm người dùng trong chế độ --yes; chạy tương tác để xác nhận riêng.'; fi
fi
((test_mode)) && ((usb_serial)) && fail 'USB serial không được thay đổi trong chế độ disposable.'
# Reserve room for the downloaded package, the installed copy, and a small
# working margin. Robotics sync needs additional room for its isolated venv.
package_bytes=$APPIMAGE_SIZE
((deb)) && package_bytes=$DEB_SIZE
required_kib=$(( (package_bytes * 2 + 1023) / 1024 + 262144 ))
((robotics)) && required_kib=$(( required_kib + (ROBOTICS_SIZE + 1023) / 1024 + 1048576 ))
available_kib=$(df -Pk "$([[ -n $install_root ]] && printf /tmp || printf '%s' "$HOME")" 2>/dev/null | awk 'NR==2 {print $4}')
[[ $available_kib =~ ^[0-9]+$ ]] || fail 'Không xác định được dung lượng trống; dừng trước khi cài đặt.'
((available_kib >= required_kib)) || fail "Không đủ dung lượng trống: cần ít nhất ${required_kib} KiB, hiện có ${available_kib} KiB."
if ((deb && test_mode == 0)); then say 'DEB sẽ dùng apt và có thể yêu cầu sudo sau xác nhận người dùng.'; fi
if ((deb && !test_mode && !yes)); then sudo -v; fi
work=$(mktemp -d "${TMPDIR:-/tmp}/vista-install.XXXXXX"); trap 'rm -rf "$work"' EXIT
fetch_verified(){ local name=$1 local_name=$2 sum=$3 size=$4 dest=$5 src='';
  if [[ -n $source_dir ]]; then
    src="$source_dir/$local_name"; [[ -f $src ]] || src="$source_dir/$name"; [[ -f $src ]] || fail "Không tìm thấy artifact $name trong --source-dir."
    cp -- "$src" "$dest"
  elif [[ -n $base_url ]]; then curl --fail --location --proto '=https' --proto-redir '=https' --tlsv1.2 --output "$dest" "${base_url%/}/$name" || fail "Không tải được $name."
  else fail 'Chưa cấu hình nguồn artifact. Dùng --source-dir hoặc URL HTTPS đã được duyệt.'; fi
  [[ $(stat -c %s "$dest") == "$size" ]] || fail "Kích thước không khớp manifest: $name"
  printf '%s  %s\n' "$sum" "$dest" | sha256sum --check --status || fail "SHA-256 mismatch: $name"
  say "Đã xác minh SHA-256: $name"
}
if ((appimage)); then
  fetch_verified "$APPIMAGE_NAME" "VISTA Lab Station-0.1.1-x86_64.AppImage" "$APPIMAGE_SHA256" "$APPIMAGE_SIZE" "$work/$APPIMAGE_NAME"
  target="$APP_ROOT/releases/v$APP_VERSION/$APPIMAGE_NAME"; mkdir -p "$(dirname "$target")"
  if [[ -e $target ]]; then
    current=$(sha256sum "$target" | awk '{print $1}'); [[ $current == "$APPIMAGE_SHA256" ]] || fail 'Bản cùng version đã tồn tại nhưng hash khác; giữ nguyên dữ liệu để tránh ghi đè.'
    say 'AppImage cùng hash đã cài (already installed); bỏ qua ghi lại, idempotent.'
  else install -m 0755 "$work/$APPIMAGE_NAME" "$target"; fi
  mkdir -p "$APPS_ROOT"
  cat > "$APPS_ROOT/vista-lab-station.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=VISTA Lab Station
Comment=VISTA robotics education desktop
Exec="$target" %U
Terminal=false
Categories=Education;Science;
$(if ((APP_PROTOCOL_ENABLED)); then printf 'MimeType=x-scheme-handler/vista-lab;'; fi)
DESKTOP
  chmod 0644 "$APPS_ROOT/vista-lab-station.desktop"
  if ((APP_PROTOCOL_ENABLED && !test_mode)); then
    command -v xdg-mime >/dev/null || fail 'Cần xdg-mime để đăng ký vista-lab protocol.'
    xdg-mime default vista-lab-station.desktop x-scheme-handler/vista-lab || fail 'Không đăng ký được vista-lab protocol.'
  fi
  app_exec=$target
fi
if ((deb)); then
  fetch_verified "$DEB_NAME" "$DEB_LOCAL_NAME" "$DEB_SHA256" "$DEB_SIZE" "$work/$DEB_NAME"
  deb_version=$(dpkg-deb -f "$work/$DEB_NAME" Version)
  deb_arch=$(dpkg-deb -f "$work/$DEB_NAME" Architecture)
  [[ $deb_version == "$APP_VERSION" && $deb_arch == amd64 ]] || fail "Metadata DEB không khớp manifest: $deb_version $deb_arch."
  if ((test_mode)); then
    marker="$APP_ROOT/releases/v$APP_VERSION/deb-sha256"
    if [[ -r $marker ]]; then
      [[ $(cat "$marker") == "$DEB_SHA256" ]] || fail 'Bản DEB cùng version có hash khác; giữ nguyên để tránh ghi đè.'
      say 'DEB cùng hash đã cài (already installed); giữ nguyên, idempotent.'
    else
      mkdir -p "$install_root" "$APP_ROOT/releases/v$APP_VERSION"
      dpkg-deb --extract "$work/$DEB_NAME" "$install_root"
      printf '%s\n' "$DEB_SHA256" > "$marker"
      app_exec="$install_root/opt/VISTA Lab Station/vista-lab-station"
      mkdir -p "$install_root/usr/share/applications"
      sed "s|^Exec=.*|Exec="$app_exec" %U|" "$install_root/usr/share/applications/vista-lab-station.desktop" > "$work/desktop-entry" 2>/dev/null || true
      if [[ -s $work/desktop-entry ]]; then install -m 0644 "$work/desktop-entry" "$install_root/usr/share/applications/vista-lab-station.desktop"; fi
      chmod +x "$app_exec"
    fi
    app_exec="$install_root/opt/VISTA Lab Station/vista-lab-station"
  else sudo apt-get install -y "$work/$DEB_NAME"; app_exec='/opt/VISTA Lab Station/vista-lab-station'; fi
fi
if ((robotics)); then
  [[ -n $ROBOTICS_SHA256 && $ROBOTICS_SIZE -gt 0 ]] || fail 'Manifest robotics-source checksum not configured.'
  fetch_verified "$ROBOTICS_NAME" "$ROBOTICS_NAME" "$ROBOTICS_SHA256" "$ROBOTICS_SIZE" "$work/$ROBOTICS_NAME"
  robot_root="$APP_ROOT/robotics/releases/v$APP_VERSION"; mkdir -p "$robot_root/source"; tar -xzf "$work/$ROBOTICS_NAME" -C "$robot_root/source"
  uv_bin=$(command -v uv || true)
  if [[ -z $uv_bin ]]; then
    ((offline == 0)) || fail 'uv chưa có; --offline không thể bootstrap.'
    uv_archive="$work/uv.tar.gz"
    curl --fail --location --proto '=https' --proto-redir '=https' --tlsv1.2 --output "$uv_archive" "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-x86_64-unknown-linux-gnu.tar.gz"
    printf '%s  %s\n' "$UV_X86_64_SHA256" "$uv_archive" | sha256sum --check --status || fail 'Checksum uv không khớp.'
    mkdir -p "$APP_ROOT/tools/uv-$UV_VERSION"; tar -xzf "$uv_archive" -C "$APP_ROOT/tools/uv-$UV_VERSION" --strip-components=1
    uv_bin="$APP_ROOT/tools/uv-$UV_VERSION/uv"; chmod 0755 "$uv_bin"
  fi
  export UV_PYTHON_INSTALL_DIR="$APP_ROOT/python"
  project="$robot_root/source/edge/robot-runtime"
  "$uv_bin" sync --locked --project "$project" --python 3.12.14
  robot_python="$project/.venv/bin/python"
  "$uv_bin" pip check --python "$robot_python"
  "$robot_python" -c 'import importlib.metadata as m,sys; expected={"lerobot":"0.6.1","feetech-servo-sdk":"1.0.0","torch":"2.7.1+cpu","torchvision":"0.22.1+cpu","numpy":"2.2.6","mujoco":"3.17.0","paho-mqtt":"2.2.0","pyserial":"3.5"}; assert tuple(sys.version_info[:3])==(3,12,14),sys.version; mismatches={k:(m.version(k),v) for k,v in expected.items() if m.version(k)!=v}; assert not mismatches,mismatches; print("PASS: locked Python/package versions")'
  "$robot_python" -c 'import mujoco, lerobot, torch, torchvision, numpy, serial; m=mujoco.MjModel.from_xml_string("<mujoco><worldbody><body><freejoint/><geom type=\"sphere\" size=\".1\"/></body></worldbody></mujoco>"); d=mujoco.MjData(m); mujoco.mj_step(m,d); print("PASS: robotics imports and MuJoCo simulation")'
fi
if ((usb_serial)); then
  groups=$(id -nG "$USER" 2>/dev/null || true)
  if [[ " $groups " != *' dialout '* ]]; then sudo usermod -aG dialout "$USER"; say 'Đã thêm người dùng vào dialout; đăng xuất/đăng nhập lại để có hiệu lực.'; else say 'Người dùng đã thuộc dialout; không thay đổi.'; fi
fi
if [[ -n ${app_exec:-} ]]; then
  [[ -x $app_exec ]] || fail 'Kiểm tra sau cài đặt thất bại: executable không tồn tại.'
  say 'PASS: executable ứng dụng tồn tại và có quyền chạy.'
  if ((appimage)); then launcher="$APPS_ROOT/vista-lab-station.desktop"; elif ((test_mode)); then launcher="$install_root/usr/share/applications/vista-lab-station.desktop"; else launcher='/usr/share/applications/vista-lab-station.desktop'; fi
  [[ -r $launcher ]] && grep -Fq 'Exec=' "$launcher" || fail 'Kiểm tra launcher sau cài đặt thất bại.'
  say 'PASS: desktop launcher tồn tại.'
fi
if ((skip_smoke)); then say 'NOT RUN: Demo/Simulation smoke test được bỏ qua theo cờ.'
elif [[ -n ${app_exec:-} ]] && command -v xvfb-run >/dev/null 2>&1; then
  smoke_exec=$app_exec
  smoke_args=(--disable-gpu)
  if ((test_mode)) && [[ ${VISTA_TEST_DISABLE_SANDBOX:-0} == 1 ]]; then
    smoke_args+=(--no-sandbox)
    if ((appimage)); then
      (cd "$work" && "$app_exec" --appimage-extract >"$work/extract.log" 2>&1) || fail 'Không extract được AppImage trong test-mode.'
      smoke_exec="$work/squashfs-root/AppRun"
      export APPDIR="$work/squashfs-root"
    fi
  fi
  VISTA_DESKTOP_DEMO=1 VISTA_DEMO_MODE=1 VISTA_ELECTRON_DISABLE_GPU=1 NODE_ENV=test VISTA_DESKTOP_TEST_USER_DATA="$work/profile" VISTA_DEMO_LOG="$work/demo.log" VISTA_TEST_MODE=1 timeout 20s xvfb-run -a bash -c '
    set -Eeuo pipefail
    unset ELECTRON_RUN_AS_NODE DEBUG VISTA_EDUCATION_API VISTA_SUPABASE_URL VISTA_SUPABASE_ANON_KEY VISTA_TWIN_WS_URL
    "$@" >"$VISTA_DEMO_LOG" 2>&1 &
    app_pid=$!
    trap "kill \"\$app_pid\" 2>/dev/null || true; wait \"\$app_pid\" 2>/dev/null || true" EXIT
    for _ in $(seq 1 80); do
      if xwininfo -root -tree 2>/dev/null | grep -q "VISTA Lab Station"; then exit 0; fi
      kill -0 "$app_pid" 2>/dev/null || break
      sleep 0.25
    done
    cat "$VISTA_DEMO_LOG" >&2
    exit 1
  ' bash "$smoke_exec" "${smoke_args[@]}" || fail 'Demo smoke test không thành công; cửa sổ không mở hoặc tiến trình thoát sớm.'
  if ((test_mode)) && [[ ${VISTA_TEST_DISABLE_SANDBOX:-0} == 1 ]]; then say 'PASS: Desktop Demo smoke test đã mở trong Xvfb với sandbox tắt theo giới hạn container.'; else say 'PASS: Desktop Demo smoke test đã mở trong Xvfb.'; fi
else say 'NOT RUN: Demo smoke test cần xvfb-run, xwininfo và display ảo; chưa chạy.'; fi
say 'Cài đặt hoàn tất. Dữ liệu người dùng hiện có không bị xóa; release cũ được giữ riêng theo version.'
