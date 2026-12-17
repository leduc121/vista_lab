# AI Task — nghiệm thu robot thật (VISTA Lab Station 1.1.0 candidate)

Người thực hiện: ______  Ngày: ______  Bản cài: `VISTA Lab Station-1.1.0-amd64.deb` (SHA-256 và commit: xem `build-info.json` trong gói và lời bàn giao)
Chỉ người đứng cạnh robot bấm Start. Một tay luôn đỡ hoặc ở gần công tắc nguồn. **STOP tắt torque: tay robot sẽ rơi tại chỗ**, nên đỡ tay khi thử lần đầu.
Dừng cả buổi nếu: Twin lệch robot thật ở bất kỳ khớp nào, robot chuyển động khác Preview, hoặc có tiếng/động lạ. Không nới giới hạn, không sửa calibration để "cho chạy được".

## 0. Chuẩn bị (không cắm robot cũng làm được)
- [ ] Cài bản 1.1.0 (cần quyền root, bạn tự chạy):
```bash
sudo dpkg -i "dist/phase6-candidate/VISTA Lab Station-1.1.0-amd64.deb"
```
- [ ] Preflight chỉ đọc, không mở cổng serial:
```bash
~/.local/share/vista-edge/venv-physical-mj317/bin/python "/opt/VISTA Lab Station/resources/app.asar.unpacked/vla/ai_preflight.py"
```
  Kỳ vọng: 0 FAIL. Hai WARN còn lại là chưa cắm robot và chưa có calibration camera; WARN `wrist_roll zero moved` xử lý ở mục A.
- [ ] Đăng nhập **tài khoản Instructor** (hoặc School Admin) có `robot.control` ở màn hình Operator. Student không dùng được màn hình này.
- [ ] Mục "AI Models / VLA": môi trường AI "sẵn sàng", GTX 1650; ba model hiện trong danh sách (xem mục E).

## 0b. FLOW 2 — quản lý model (làm được khi chưa cắm robot)
- [ ] School Admin (Web → AI Models → Import model): thêm ACT `lichtphyz` từ catalogue, hoặc "From Hugging Face" với 3 ô (tên, loại, `owner/name`); xem thông tin server đọc được; Validate bằng SHA-256 (`python3 scripts/vla_attest_artifact.py <model.safetensors>`); Activate.
- [ ] Instructor đăng nhập Desktop → AI Models / VLA → chọn ACT: model hiện `sẵn sàng` (hoặc `chưa tải` → bấm **Tải model về máy**).
- [ ] School Admin Disable model → Preview/Start trên Desktop bị từ chối `MODEL_NOT_ALLOWED`.
- [ ] Nhãn "Chưa nghiệm thu robot thật" còn trên mọi model.

## A. Cắm robot, chưa chuyển động
- [ ] Devices & Station: Follower đúng (`5B79016810`), Resource đúng, Binding hợp lệ. Cổng USB hiện khi chạy lại preflight.
- [ ] `commissioning.json` dùng file `vista_so101_leader_5B8E116773.json` trong `robots/so_follower` (tên do Desktop đặt; số liệu khớp tay follower). Không đổi tên, không ghi đè.
- [ ] **Chiều khớp:** "Đọc tư thế robot" ở 3 tư thế khác nhau (đỡ tay, torque tắt, không chuyển động). Digital Twin phải giống robot thật ở cả 5 khớp. Sai một khớp: dừng, không Start.
- [ ] **`wrist_roll`:** điểm 0 lệch khoảng 174° so với baseline 02/12. Đặt cổ tay ở giữa, đọc tư thế, hàm kẹp trên Twin phải cùng hướng robot thật. Lệch: dừng, chạy lại Robot Setup cùng người phụ trách.
- [ ] Teleoperation và Robot Programs vẫn mở được (kiểm nhanh trước khi thử AI).

## B. Camera và calibration (Vision + FK/IK)
- [ ] Camera trên gắn cố định, nhìn trọn vùng làm việc; "Camera đang cắm (live)" hiện ảnh; chọn đúng thiết bị.
- [ ] Mở "Calibration camera": 4 góc (dấu X trên ảnh), đỡ tay robot (torque tắt), chạm đầu gắp xuống bàn rồi bấm đúng đầu gắp trên ảnh. Ghi thêm vị trí khay, Lưu. Sai số ≤ 15 mm: ______ mm.
- [ ] Đặt một khối đỏ: khung nhận diện live hiện, tên và % đúng, tốc độ 1–4 FPS (giới hạn trên 4): ______ FPS. Bỏ khối ra thì khung biến mất.

## C. Vision + FK/IK — thứ tự từ ít rủi ro đến nhiều
Cảnh: một khối đỏ khoảng 4 cm, một khay xanh dương, bàn trống, khối trong vùng đã calibration. Mỗi lần: đọc tư thế, đặt cảnh, Preview, xem Twin, tick đỡ tay, Start.

| # | Prompt | Việc cần làm | Kỳ vọng |
|---|---|---|---|
| C1 | `Pick up the red block.` | **Nhấc khối ra khỏi bàn** trước khi Start | Đầu gắp đi đúng chỗ khối vừa nằm, không chạm bàn. Lệch: ____ mm |
| C2 | `Pick up the red block.` | Đặt khối lại | Gắp, nhấc, giữ 2 s, đặt lại chỗ cũ, thả, về vị trí đầu |
| C3 | (bất kỳ) | Bấm STOP giữa lúc đang đi (đỡ tay) | Dừng, trạng thái STOPPED, torque tắt |
| C4 | `Move the red block into the tray.` | Khối + khay | Gắp, di chuyển, thả vào khay. Lặp 10 lần: ___/10 |
| C5 | `Gắp khối đỏ bỏ vào khay` | Như C4 | Hiểu tiếng Việt, cùng kết quả |
| C6 | `Move the blue object into the tray.` | Chỉ có khối đỏ | Bị từ chối (không thấy vật xanh), robot không chạy |
| C7 | `throw the block` | — | Bị từ chối: chỉ hỗ trợ gắp và gắp-đặt |
| C8 | `Pick up the object and place it on the right.` | Đúng một vật trên bàn | Đặt sang phải; hai vật thì bị từ chối vì mơ hồ |

- [ ] Vật ngoài vùng calibration bị từ chối. Khối ở 4 góc và giữa vùng làm việc: ___/5.

## D. ACT và SmolVLA — chỉ thử chuyển động, không kỳ vọng gắp được
Các model do người khác huấn luyện trên robot và camera khác; mỗi Start chạy đúng một chunk (3–5 s) rồi quay về. Mục tiêu: xem kế hoạch có qua kiểm tra không và chuyển động có an toàn không.

| # | Model | Phương án | Prompt | Camera cần đặt | Kỳ vọng |
|---|---|---|---|---|---|
| D1 | `lichtphyz/act_v3_aug_desktop` | ACT | `Pick up the block and put it in the bin.` | front + wrist (giống dataset) | Preview; nếu `elbow_flex` vượt ±90° thì bị từ chối: ghi lại, **không nới giới hạn** |
| D2 | `jenyao/so101_act_policy` | ACT | `Pick up the block and put it in the bin.` | front + handeye (cổ tay) | Chỉ để thử kỹ thuật (30 episode) |
| D3 | `Elbarbary/so101_smolvla` | SmolVLA | `Pick up the cube and place it in the box.` | top + wrist | Suy luận 1–2 s, kế hoạch có/không qua kiểm tra |

- [ ] Mỗi lần: Preview, xem Twin kỹ, rồi mới Start một chunk. Ghi nhận chuyển động: ______
- [ ] Prompt khác tác vụ đã huấn luyện bị từ chối (ví dụ `Pick up the red block.` với ACT).
- [ ] Nạp một model tại một thời điểm; GPU không hết bộ nhớ khi đổi qua lại.

## E. Trạng thái model (kiểm tra ngày 2026-12-17)
| Model | Đã kiểm tra | Kết quả |
|---|---|---|
| ACT `lichtphyz/act_v3_aug_desktop` @ `4a34c2c774` | hash, state/action 6 chiều, thứ tự khớp theo dataset, suy luận GPU | sẵn sàng |
| ACT `jenyao/so101_act_policy` @ `8d534f741b` | như trên | sẵn sàng |
| SmolVLA `Elbarbary/so101_smolvla` @ `3df582afb9` | như trên (dataset là SO-100: tên khớp `main_*`, cùng thứ tự) | sẵn sàng |
| YOLO (`ultralytics` 8.4.231) | thư viện cài, GPU thấy; **chưa có file weights** trên máy này | **chưa sẵn sàng**: cần file `.pt` của nhóm, đặt `VISTA_YOLO_WEIGHTS=/đường/dẫn/file.pt` trước khi mở Desktop. Không bắt buộc: bộ phát hiện màu dùng cho khối màu |

## F. Ghi nhận và kết thúc
- [ ] Telemetry và Digital Twin cập nhật khi chạy; kết quả hiện trong Execution History.
- [ ] Lưu video, ảnh màn hình và `logs/robot-control-station.jsonl` (`ai_plan`, `ai_run_started`, `ai_run_finished`).
- [ ] COMPLETED chỉ nghĩa là đi hết quỹ đạo: ghi riêng kết quả gắp quan sát bằng mắt.
- [ ] Teleoperation và Robot Programs vẫn chạy sau khi thử AI.
- [ ] Tổng kết: PASS / PARTIAL / FAIL: ______ · Việc còn lại: ______
