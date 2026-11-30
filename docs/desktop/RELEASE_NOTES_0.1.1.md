# VISTA Lab Station v0.1.1 — ghi chú phát hành dự kiến

**Trạng thái:** ứng viên chưa được owner phê duyệt hoặc công bố. Chưa có URL tải công khai. Không bật nút Download trên Web.

## Nguồn và bộ cài

Binary được tạo từ merge commit `23e48708fd8b9f9916d1c98e12743f8294c86a3d` trên `main`, trong [CI run 46327273326](https://github.com/leduc121/vista_lab/actions/runs/46327273326). Cả ba job Ubuntu, Windows, macOS Apple Silicon đều PASS. Archive Robotics được đóng gói từ cùng source commit. Commit cập nhật metadata là commit khác, không phải commit tạo binary. Tên, số byte, SHA-256 và mức nghiệm thu từng file có trong [`releases/v0.1.1/INVENTORY.md`](../../releases/v0.1.1/INVENTORY.md).

Bộ asset dự kiến gồm Linux x64 AppImage, Linux amd64 DEB, Windows x64 NSIS, macOS Apple Silicon DMG và archive Robotics. Không có macOS Intel hoặc Windows ARM64.

## Nghiệm thu đã thực hiện

- AppImage đã được cài trong thư mục disposable `/tmp` trên Ubuntu 26.04.1 x86_64. Bản đóng gói mở Demo, lưu chương trình mẫu, tạo version, chạy MuJoCo Simulation hai bước với joint telemetry đo từ physics engine, và thoát với exit code 0 sau khi đóng cửa sổ. Xvfb phải tắt Electron sandbox do giới hạn của môi trường kiểm thử; đây chưa phải cài đặt trên desktop Ubuntu sạch.
- DEB đã được `apt` cài trong container Ubuntu 24.04 sạch; dependency resolution, executable và desktop launcher đều PASS. Mở GUI, Demo và Simulation của bản DEB trong máy Ubuntu native vẫn NOT RUN.
- Robotics archive đã tạo Python 3.12.14 cô lập theo `uv.lock`; `uv pip check`, version pins của LeRobot, PyTorch CPU, MuJoCo và MuJoCo step đều PASS. Chạy lại installer giữ nguyên AppImage, cấu hình và release cũ.
- Installer kiểm tra lỗi dung lượng thiếu, network failure, checksum sai, lựa chọn/chấp thuận tương tác, tải HTTPS localhost, launcher và idempotent rerun. Không cài package lên máy host.
- Windows/macOS mới có bằng chứng CI build và automated tests. Native install, mở ứng dụng, Demo, Simulation và shutdown đều NOT RUN.

## Giới hạn đã biết

- Windows MQTT private-key ACL vẫn fail-closed. Kết nối MQTT cần key ACL verification không khả dụng trên Windows; 11 bài test MQTT liên quan cố ý skip, cùng một bài POSIX `O_NOFOLLOW`. Không hạ kiểm tra bảo mật để mở kết nối.
- NSIS và DMG chưa ký số; macOS chưa notarize. Cần ghi nhận cảnh báo hệ điều hành khi nghiệm thu native.
- Chưa xác lập Ubuntu/macOS/Windows version tối thiểu hoặc ngưỡng RAM/disk tối thiểu bằng clean-machine tests. Ubuntu 24.04 container chỉ chứng minh cài DEB, không chứng minh GUI. Robotics dùng CPU, không cài CUDA hoặc AI model lớn.
- Robotics profile trong Desktop giữ `ACTION REQUIRED` khi chưa có follower và calibration; Simulation profile mới được nghiệm thu không có robot. Không có nghiệm thu robot thật, Production MQTT, AWS hoặc Production Web trong đợt này.
- Python project bên trong archive khai báo version 0.1.0; tên archive v0.1.1 là version bộ phát hành Desktop, còn dependency profile được khóa bằng `uv.lock`.
