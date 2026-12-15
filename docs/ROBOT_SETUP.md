# Thiết lập robot một chạm (Desktop 0.3.11)

Màn **Thiết lập robot** nay là một wizard: người dùng chỉ nhập **email Instructor/School Admin**, **mật khẩu** và (khi có nhiều hơn một) chọn **Robot Resource**, rồi bấm **Connect & Configure Robot**. Không nhập org ID, Edge Device ID, serial, đường dẫn runtime hay API URL.

| Bước (thật, không giả lập %) | Việc làm | Dừng khi |
| --- | --- | --- |
| Phát hiện phần cứng | SO-101 Follower đúng serial của station đang cắm USB, calibration còn đúng mã đã ghim | `follower_not_detected`, `follower_serial_mismatch`, `calibration_*` |
| Kiểm tra runtime | Edge runtime có, không có lần chuyển dở, không biến môi trường ghi đè, station rảnh | `runtime_missing`, `interrupted`, `env_override`, `station_busy` |
| Xác thực trường | Tài khoản có quyền `robot.control` ở trường đích (đăng nhập server xác minh) | `school_not_authorized` |
| Tìm Robot Resource | Resource được cấp, `available`, không đang chạy. Đúng một Resource dùng được thì tự chọn; nhiều thì hiện danh sách, không đoán | `resource_not_authorized`, `resource_not_available`, `resource_busy` |
| Chuẩn bị Edge identity | Dùng lại identity ĐANG dùng hoặc đã đăng ký từ màn này **nếu server chấp nhận và nó đã thuộc đúng trường + đúng Resource**; không thì đăng ký identity mới. Identity của robot khác, identity Simulation: không đọc, không ghi | `enrollment_code_required`, `edge_identity_*` |
| Thiết lập binding | Cùng preflight, sao lưu `profiles/backup-…`, chuyển có nhật ký và tự khôi phục như bản thủ công. Đã đúng sẵn thì không đổi file nào | `preflight_failed:…`, `switch_failed_rolled_back` |
| Xác minh kết nối | Cùng `acceptance` như trước. Chỉ khi PASS mới hiện **ROBOT CONNECTED** | `verification_failed`, `verification_blocked` |

Hai việc vẫn cần người xác nhận rõ ràng (hiện màn "Cần bạn xác nhận", không tự làm): **Tạm ngưng (Suspend, không Revoke)** Edge Device đang dùng cho Resource cũ, và xác nhận không còn session cũ khi hệ thống không tự kiểm được.

Không có API mới: wizard gọi lại `setup:login`, `StationBinding.resources/enrollIdentity/preflight/apply/acceptance`. Kênh IPC thêm: `setup:auto-prepare|start|status|cancel|diagnostics`.

An toàn: mật khẩu xóa khỏi bộ nhớ renderer ngay khi gửi và không được ghi log; không mở cổng serial, không gửi lệnh motor, không đổi calibration/giới hạn khớp/REST pose/servo ID; chạy robot thật vẫn TẮT sau khi cấu hình; không Revoke/Delete. Hủy được an toàn tới khi bắt đầu ghi binding; từ đó bước chuyển tự hoàn tất hoặc tự khôi phục.

**Advanced Diagnostics** (thu gọn, chỉ đọc): USB serial, Edge Device ID, Organization ID, Robot Resource ID, station binding, runtime path, API endpoint, calibration, xác minh STOP, trạng thái chạy thật.

**Cấu hình thủ công (nâng cao)** là màn nhiều bước cũ (khôi phục, bật chạy thật, Resume), giữ nguyên bên dưới wizard.

Kiểm thử: `tests/robot-setup-auto.test.cjs` (17 ca: một/nhiều/không Resource, phần cứng thiếu hoặc sai, offline rồi thử lại, dùng lại identity, identity robot khác không bị dùng/đụng, chạy trùng, sai trường, ghi lỗi giữa chừng được khôi phục, xác minh không đạt không báo thành công, hủy, không lộ khóa/mật khẩu) và `scripts/robot-setup-oneclick-acceptance.cjs` (cửa sổ Electron thật, Follower giả, ảnh trong `docs/desktop/robot-setup-oneclick/`). **Chưa kiểm với SO-101 thật.**

---

# Thiết lập robot (Robot Setup), Desktop 0.3.2

Đổi Robot Resource mà SO-101 Follower của máy này phục vụ, ngay trong VISTA Lab Station. Không cần terminal hay F12.
Máy chủ không lưu serial USB: liên kết cánh tay ↔ Resource chỉ là cấu hình trên máy này.

Điều kiện: station đã được cài và commissioning một lần (có `execution.json`, `so101-pair.json`, Edge runtime).

Màn hình này không mở cổng motor, không gửi lệnh chuyển động, không sửa calibration hay giới hạn khớp, không thay runtime, không Revoke hay xóa gì trên máy chủ.

## Mở màn hình

Màn đăng nhập → **Thiết lập robot (Robot Setup)**. Trong chế độ Operator: menu **Thiết lập robot**.

Đăng nhập **Setup** bằng tài khoản instructor hoặc School Admin có `robot.control` ở trường liên quan. Phiên này chỉ để cấu hình, tách khỏi phiên Operator.

| Việc | School Admin | Instructor |
| --- | --- | --- |
| Xem trường, Resource được cấp | Có | Có (qua lớp mình dạy) |
| Đăng ký Edge Device mới | Tự tạo ngay trên màn hình | Dán mã do School Admin tạo ở Web (School → Devices) |
| Suspend / Resume Edge Device | Có | Không: nhờ School Admin (đừng bấm Revoke) |

Chuẩn bị trên Web như trước: trường, Robot Resource, cấp robot cho lớp, người dùng, lớp.

## Chuyển sang Resource mới

1. **A. Kết nối hiện tại**: kiểm tra serial Follower, Resource, trường, Edge Device, calibration, runtime.
2. **B. Resource đích**: chọn trường → chọn Resource → **Đăng ký Edge Device**.
3. Trên Web của trường đang gắn: kết thúc Lab Session, không còn lệnh robot đang chờ.
4. **C, bước 6**: **Kiểm tra lệnh và phiên đang mở**, sau đó tích ô và **Tạm ngưng Edge Device cũ**. Phải kiểm tra trước khi suspend. Nếu tài khoản không tự kiểm được, tích ô xác nhận thủ công.
5. **Bước 1**: **Chạy preflight**. Mọi dòng phải PASS (dòng xác nhận chỉ kiểm khi áp dụng).
6. **Bước 7, 8**: nhập serial Follower, tên người phê duyệt, tích xác nhận → **Áp dụng**.
7. **Bước 9** và **D**: **Station binding: PASS** nghĩa là việc chuyển đã xong. Không cần chạy Follower giả hay bấm STOP. Bấm **Bật mô phỏng (MuJoCo)** để Python Practical của trường mới chạy được. Đóng màn hình, đăng nhập **Operator** bằng tài khoản trường mới.

Sau khi áp dụng:

- **Chạy thật đang TẮT**. Approved Programs chỉ chạy Follower giả.
- Chương trình của Resource khác bị khóa.
- Bản sao cấu hình cũ nằm ở `profiles/backup-…` (hoặc profile đã có sẵn khớp từng byte).

## Ba trạng thái tách riêng

| Trạng thái | Ý nghĩa |
| --- | --- |
| **Station binding** | 9 mục ở D: USB, Follower, calibration, giới hạn khớp, xác thực Station, Resource, quyền trường, Edge Device, khả năng chạy Approved Programs. Mục School authorization cần đăng nhập Setup, nên chưa đăng nhập thì là BLOCKED. |
| **Xác minh STOP** | PASS hoặc CHƯA XÁC MINH. Không làm đổi trạng thái binding. |
| **Chạy thật** | Bật/tắt trên máy, kèm danh sách còn thiếu và các điều kiện kiểm ở mỗi lần chạy. Không bao giờ tự bật khi đổi Resource. |

## Bật chạy thật (do chủ sở hữu quyết định)

Không phải làm lại các bước chuyển Resource, và không cần chạy thử Follower giả rồi bấm STOP.

1. Mở **Thiết lập robot**, đăng nhập Setup bằng tài khoản của trường đang gắn.
2. Bước 9: nhập serial Follower, tích ô xác nhận chủ sở hữu → **Bật chạy thật**. Follower phải đang cắm USB và station đang rảnh.
3. Đăng nhập **Operator** lại. Mỗi lần chạy thật vẫn bắt buộc **Kiểm tra tư thế (torque tắt)**, đỡ tay máy và xác nhận. Nút **STOP** có trong suốt lúc chạy. HOME 0° không được coi là tư thế nghỉ đã hiệu chỉnh.

Mục **Xác minh STOP** chỉ để thông tin. STOP quan sát được với Follower giả **không** chứng minh STOP trên phần cứng. Thử STOP trên robot thật là bước riêng, có người giám sát.

## Khôi phục cấu hình trước

1. Kết thúc Lab Session của trường đang gắn.
2. Bước 6: **Tạm ngưng** Edge Device đang dùng.
3. Bước 10: chọn bản sao → nhập serial → tích xác nhận → **Khôi phục**.
4. **Resume Edge Device đang gắn** (thiết bị cũ).
5. **Station binding** phải trở lại PASS. Xác minh STOP phụ thuộc việc đã quan sát trên binding đó.

Khôi phục trả lại đúng từng byte `execution.json` và `so101-pair.json`. Khi mất mạng, tích ô "Khôi phục cả khi không kiểm được".

## Khi có lỗi

- Ghi file lỗi giữa chừng: app tự trả lại cấu hình trước.
- Mất điện hoặc app tắt giữa lúc chuyển: lần mở sau tự quay về cấu hình trước (`profile-switch.json`).
- App không mở được: đóng app, trong `~/.config/vista-lab-station/` chép `profiles/<bản sao>/execution.json` và `so101-pair.json` đè lên bản đang dùng, xóa `profile-switch.json` nếu có.
- Quay về Desktop 0.2.2: khôi phục cấu hình trước, rồi cài lại gói 0.2.2. (0.2.2 không khóa chương trình theo Resource.)

## File trên máy (`~/.config/vista-lab-station/`)

| Đường dẫn | Nội dung |
| --- | --- |
| `profiles/<tên>/` | Bản sao cấu hình, cùng bố cục với `station_profile.py` |
| `edge-identities/<deviceId>.json` | Khóa Edge Device đăng ký từ màn hình này (quyền 0600) |
| `stop-evidence.json` | Thời điểm quan sát STOP theo binding |
| `profile-switch.json` | Chỉ tồn tại khi chuyển dở |
| `logs/robot-control-station.jsonl` | Sự kiện `setup_*` |

Profile do 0.3.0 tạo cho binding mới (chạy thật tắt) không kích hoạt được bằng `station_profile.py`; dùng màn hình này.

## Giới hạn

- Không cài đặt lần đầu và không calibration; chỉ đổi binding của station đã có.
- Quy tắc "một robot, một Resource" chỉ được thực thi trên máy này (Suspend thiết bị cũ và khóa chương trình theo Resource). Máy chủ không biết serial USB nên không chặn được máy khác.
- Phát hiện "đang bận" chỉ gồm tiến trình của app này (chương trình, teleoperation, calibration, kết nối Edge). Lệnh chạy từ terminal không được phát hiện.
- Mô phỏng cần agent đã cài ở `~/.local/share/vista-edge`; không tự bật lại sau khi mở lại app.
- Dịch vụ `vista-edge-production` dùng chung danh tính với station gốc: khi danh tính đó bị Suspend, dịch vụ cũng không xác thực được cho đến khi Resume.

## Kiểm thử

```bash
npm test
```

```bash
npm run typecheck
```

```bash
npm run build:renderer && xvfb-run -a node scripts/robot-setup-acceptance.cjs
```

Lệnh cuối chạy trọn luồng trong cửa sổ app thật với cấu hình tạm, Follower giả và máy chủ giả trên loopback.
