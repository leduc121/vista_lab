# Hướng dẫn Linux Smart Installer v0.1.1

`install.sh` trong repository là bản candidate với pin SHA-256 của bộ canonical từ source `23e48708fd8b9f9916d1c98e12743f8294c86a3d`, CI run `46327273326`. Nó cho phép preflight chỉ đọc và cài thử trong `/tmp`; cài thật vẫn bị khóa tới khi owner phê duyệt. Chưa có URL GitHub Release công khai.

```sh
bash install.sh --preflight-only
bash install.sh --test-mode --source-dir dist/phase6-candidate --install-root /tmp/vista-v011-check --appimage --yes
```

Chế độ tương tác hỏi chọn AppImage/DEB, có thêm Robotics Python cô lập hay không, có yêu cầu quyền USB serial hay không, rồi hỏi xác nhận cuối. AppImage cài theo XDG của user; DEB dùng `apt` sau xác nhận. `--test-mode` chỉ cho phép `/tmp`, giải nén DEB thay vì cài vào host và không thay đổi nhóm USB. `--yes` phải đi kèm lựa chọn gói rõ ràng. `--source-dir` hoặc `--base-url` HTTPS là nguồn bắt buộc. Mỗi file được kiểm size và SHA-256 trước khi ghi. Chạy lại cùng hash giữ nguyên file và cấu hình; release cũ vẫn ở thư mục version riêng.

Robotics là tùy chọn: Python 3.12.14, LeRobot 0.6.1, PyTorch CPU 2.7.1, MuJoCo 3.17.0 và các package từ `edge/robot-runtime/uv.lock`. Không dùng system Python, không cài CUDA/model weights. Installer kiểm dependency đã có, thiếu hoặc sai version. Trong môi trường disposable, archive đã PASS `uv sync --locked`, `uv pip check`, import và MuJoCo step. Robotics profile trong Desktop chưa thể READY nếu chưa có follower được xác minh/calibrate; giữ nguyên safety gate.

Bằng chứng hiện tại: AppImage Demo/MuJoCo/shutdown trên Ubuntu 26.04.1 dưới Xvfb, DEB `apt` install trong container Ubuntu 24.04 sạch. Chưa chứng minh GUI của DEB trên desktop Ubuntu sạch hoặc mức OS/RAM/disk tối thiểu. Không hiển thị Quick Install công khai trước khi URL script và asset thực tế được phát hành, tải lại và kiểm checksum.
