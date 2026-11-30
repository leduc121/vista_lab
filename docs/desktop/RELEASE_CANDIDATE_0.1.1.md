# v0.1.1 — checklist phê duyệt và phát hành

Bộ canonical duy nhất: source `23e48708fd8b9f9916d1c98e12743f8294c86a3d`, [CI run 46327273326](https://github.com/leduc121/vista_lab/actions/runs/46327273326), năm asset và checksum trong [`INVENTORY.md`](../../releases/v0.1.1/INVENTORY.md). Không dùng binary local hoặc artifact của PR #10 trước merge để thay thế. Commit metadata chỉ ghi lại checksum; không kích hoạt vòng lặp build binary.

## Trước khi owner duyệt phát hành

1. Review và merge PR metadata v0.1.1. Kiểm `manifest.json`, `SHA256SUMS`, `install.sh`, `INVENTORY.md` cùng source SHA/run ID. Các asset đã staging ở `dist/v0.1.1-main-23e4870-canonical/` trên máy chuẩn bị; đối chiếu lại bằng `sha256sum -c SHA256SUMS`. Không commit binary vào Git.
2. Nghiệm thu Ubuntu x64 trên VM hoặc máy sạch: kiểm SHA-256, cài DEB bằng `apt`, mở từ menu, chạy Demo, MuJoCo Simulation, đóng ứng dụng; kiểm AppImage bằng tài khoản thường với Electron sandbox bình thường. Thử cài lại và xác nhận cấu hình còn nguyên.
3. Nghiệm thu Windows x64 trên máy/VM sạch: `Get-FileHash -Algorithm SHA256`, chạy NSIS, mở ứng dụng, Demo, Simulation, shutdown, chạy lại. Ghi nhận unsigned warning. MQTT dùng private key phải tiếp tục fail-closed.
4. Nghiệm thu macOS Apple Silicon trên máy/VM sạch: `shasum -a 256`, mở DMG và chép app, chạy Demo, Simulation, shutdown, chạy lại. Ghi nhận Gatekeeper/notarization warning. Không suy ra hỗ trợ Intel.
5. Ghi PASS/FAIL/NOT RUN riêng cho cài đặt, launch, Demo, Simulation và shutdown. Nền tảng chưa PASS native vẫn unavailable trên Web; chỉ preview nếu owner phê duyệt rõ ràng.

## Publish gate

Chỉ sau khi owner duyệt: xác nhận tag `v0.1.1` trỏ đến commit metadata đã merge; tạo GitHub Release trong repo **public** `leduc121/vista_lab`; upload đúng năm asset, `SHA256SUMS`, `manifest.json`, ba `BUILD_PROVENANCE_*.txt`, ghi chú phát hành, và `install.sh` đã chuẩn bị cho sau phê duyệt. `install.sh` staged có SHA-256 `46b752cf47589b76131b60ec74baf0049f7f8cbb6bb03d35cc327bc8a2081522`; bản trong Git vẫn candidate-gated. Không upload bản script candidate-gated làm Quick Install. Kiểm tra owner đã phê duyệt chính script staged trước khi upload. Không tạo tag, draft hoặc publish tự động trong bước chuẩn bị này.

Sau publish, tải lại **từng** asset bằng URL thực tế không cần đăng nhập, so kích thước và SHA-256 với manifest. Chỉ sau đó tạo PR Web nhỏ tới `develop`: bật đúng kiến trúc/nền tảng đã nghiệm thu, thêm URL thực tế, và bật một lệnh Linux Quick Install khi cả URL script và artifact tải được. Owner review/merge PR Web và phê duyệt deploy Production riêng. Cuối cùng nghiệm thu `/download` trên `skynex.best`, tải/cài/mở và chạy Demo/Simulation trên nền tảng đã duyệt.

## Rollback

Nếu checksum, native acceptance hoặc public URL sai, giữ nút Web của nền tảng đó ở unavailable hoặc tắt nút trước. Không thay asset dưới cùng tên mà không tạo checksum/manifest mới và được owner duyệt. Giữ nguyên release/version trước và dữ liệu XDG/NSIS user data; quay lại asset đã xác minh trước đó. Không tự xóa cấu hình hoặc chạy migration.
