# AI Task (ACT · SmolVLA · Vision + FK/IK) — báo cáo ngày 2026-12-17

Nhánh `feat/ai-vla-pick-place`, tách từ `fix/smooth-loading` (PR vista_lab#27, commit `6b9d0c1`, chưa merge).

## 1. Audit

| Thành phần | Kết quả |
|---|---|
| Máy | GTX 1650 4 GB, RAM 14 GB, 12 luồng, đĩa trống 89 GB. Chưa cắm robot, không có `/dev/ttyACM*`. |
| Desktop 1.0.0 | Đã có demo SmolVLA chỉ hiển thị. Robot thật chạy qua agent `vista_edge` (giới hạn commissioning, TrackedFollower, khoá motor, STOP, telemetry). |
| Repo của bạn (`web-UI-lerobot` @ `7629e20`) | Vision + IK: YOLO đèn halogen (`yolov8s` 44 MB, `yolo26s` 20 MB), phân đoạn lỗ thả 54 MB, FK/IK, calibration camera. **Không có ACT, không có SmolVLA, không có checkpoint policy.** Không có file LICENSE. `camera_planner_worker.py` gọi `recover_small_range.py` nên không coi preview của họ là chỉ đọc. |
| Model/dataset của nhóm | Không tìm thấy policy nào do nhóm huấn luyện; không có dataset pick-and-place của robot VISTA. |

VISTA không sao chép code hay weights của repo bạn. FK/IK dùng `edge/checkik_kinematics` đã có trong repo.

## 2. Checkpoint

| Model | Kiến trúc | Camera | License | Ghi chú |
|---|---|---|---|---|
| `lichtphyz/act_v3_aug_desktop` @ `4a34c2c` | ACT, 207 MB | front, wrist | Apache-2.0 | 125 episode SO-101; tác giả báo 9/10 **trên robot của họ**. |
| `jenyao/so101_act_policy` @ `8d534f7` | ACT, 207 MB | front, handeye | Apache-2.0 | 30 episode, 800 bước: chỉ để thử kỹ thuật. |
| `Elbarbary/so101_smolvla` @ `3df582a` | SmolVLA, 1,2 GB | top, wrist | Apache-2.0 | Một tác vụ ("cube vào box"). |

Không model nào được huấn luyện trên bàn, camera và robot của VISTA, nên không được giả định là gắp được.

Cần xin bạn (nếu thật sự có ACT/SmolVLA): Hugging Face model ID hoặc thư mục gồm `config.json`, `model.safetensors`, `policy_preprocessor*`, `policy_postprocessor*`, `train_config.json`; dataset ID; tên và ảnh vị trí từng camera; câu task; phiên bản LeRobot.

## 3. Cách hoạt động

```
prompt -> language.py (luật, Anh/Việt) -> phương án do Operator chọn
  Vision + FK/IK: camera -> màu (OpenCV) hoặc YOLO -> homography bàn -> IK -> quỹ đạo gắp-đặt
  ACT/SmolVLA:    camera + tư thế robot -> 1 chunk action thật -> kiểm tra -> quỹ đạo
-> Digital Twin -> kiểm tra giới hạn trạm + MuJoCo (không mở cổng) -> Start -> ai_execute.py (dùng vista_edge) -> telemetry, STOP
```

Live Object Detection (chỉ Vision + FK/IK khi đang mở camera): `ai:detect` là IPC chỉ đọc (cần Operator), gửi một khung hình JPEG và nhận về các hộp; `ai_worker.py detect-stream` là một tiến trình riêng chỉ làm nhận diện (không model, không cổng serial, không `vista_edge`, không arbiter phần cứng). Tối đa 4 khung/giây, mỗi lần một khung, hộp thuộc về chính khung vừa gửi và biến mất sau 1,5 s nếu không có kết quả mới. Preview luôn chụp khung mới để lập kế hoạch. Dừng khi chuyển sang ACT/SmolVLA, rời trang, ẩn cửa sổ, hoặc sau 15 s không có khung (`ai:detect-stop`).

Vision + FK/IK không phải VLA. ACT không đọc câu chữ: prompt chỉ chọn tác vụ, tác vụ khác bị từ chối.

Start chỉ mở khi: ảnh từ camera đang chạy, tư thế đọc từ robot, kế hoạch dưới 5 phút, qua kiểm tra trạm, đúng Robot Resource, Operator hợp lệ, đã tick "tay robot đã được đỡ". Renderer không gửi được quỹ đạo.

## 4. Giới hạn đã biết

- **ACT/SmolVLA chưa thể hoàn thành gắp-đặt trên robot thật.** Mỗi Start chạy đúng một chunk (khoảng 3–5 s) rồi quay về tư thế bắt đầu; chưa có vòng lặp kín quan sát–hành động.
- `lichtphyz` dự đoán `elbow_flex` vượt ±90° ở 2/3 frame mẫu: VISTA từ chối, không cắt giá trị.
- Vision + FK/IK không xoay cổ tay theo góc của khối.
- Calibration camera giả định camera và bàn đứng yên; chiều và điểm 0 của khớp so với URDF **chưa được kiểm chứng trên robot**.
- Lượt chạy AI **không cần Instructor duyệt** (khác chương trình WF-03); chỉ ghi ở log trạm và Execution History trên máy, không gửi lên server.
- STOP = tắt torque tại chỗ, tay có thể rơi.

## 5. Bằng chứng

| Loại | Nội dung |
|---|---|
| VERIFIED_REAL_MODEL_INFERENCE | ACT ×2 và SmolVLA trên GTX 1650. Bước đầu của `lichtphyz` lệch 0–3° so với action đã ghi của chính tác giả (kiểm tra nối dây, không phải độ tốt trên robot VISTA). YOLO của bạn nhận ra đèn halogen trên frame video demo; bộ màu nhận đúng khối đỏ trên ảnh thật (0,97). |
| VERIFIED_SIMULATION | `docs/acceptance/ai-vla/execution-fake-driver.json`: chạy hết và STOP bằng FakeDriver, agent thật, giới hạn thật, MuJoCo kiểm tra tự va chạm. Không mô phỏng tiếp xúc hay lực gắp. |
| VERIFIED_DESKTOP_UI | `scripts/ai-task-e2e.cjs` trên source và trên bản đóng gói `--dir` (6/6 bước, sau mọi thay đổi code); `scripts/vla-demo-e2e.cjs` trên bản đóng gói. Ảnh và `ai-e2e.json` trong `docs/acceptance/ai-vla/` lấy từ bản đóng gói. Đăng nhập là stub, camera là thiết bị giả của Chromium. Chưa phải AppImage/deb đã cài. |
| VERIFIED_INTEGRATION (Live Detection) | `tests/ai-task.test.cjs` (một khung tại một thời điểm, không chạm arbiter hay Python của trạm, dừng đúng lúc), `tests/ai/test_ai.py` (khung nào ra hộp nấy, lỗi một khung không ngắt luồng), e2e: 4 FPS, tiến trình nhận diện biến mất khi đổi phương án và khi rời trang; khung hình giao diện trung bình 14 ms, không long task. |
| VERIFIED_INTEGRATION | `npm test` chạy tuần tự: 27 + 265 test Desktop (gồm cổng Start, STOP, phân quyền IPC) và 16 test Python `tests/ai/`, không lỗi; `npm run typecheck` qua. |
| PENDING_PHYSICAL_ACCEPTANCE | Camera thật, calibration, đọc tư thế, mọi chuyển động. Xem `AI_VLA_PHYSICAL_ACCEPTANCE.md`. |

## 6. Benchmark (một model mỗi tiến trình)

| | Nạp | Suy luận lần đầu / ấm | VRAM | RAM |
|---|---|---|---|---|
| ACT, GPU | 0,8 s | 0,32 / 0,05 s | 284 MB | 1,4 GB |
| ACT, CPU | 0,6 s | 0,44 / 0,34 s | 0 | 1,1 GB |
| SmolVLA, GPU | 16 s | 0,96 / 0,72 s | 1,28 GB | 3,7 GB |
| SmolVLA, CPU | 15 s | 8,7 / 8,6 s | 0 | 3,1 GB |
| Vision + IK | — | nhận diện 25 ms, cả kế hoạch khoảng 2,5 s | 0 | — |

## 7. Cài đặt, provenance và license

`bash vla/setup-vla.sh`, sau đó import model ở mục "Import model". YOLO là tuỳ chọn: cài `ultralytics` và đặt `VISTA_YOLO_WEIGHTS`; file `.pt` chạy pickle nên chỉ nạp file tin cậy.

License dưới đây theo model/dataset card trên Hugging Face ngày 2026-12-17; chưa rà soát pháp lý.

| Thành phần | Nguồn | License | Trong repo / bộ cài |
|---|---|---|---|
| Code AI Task | Viết mới trong nhánh này; không sao chép repo của bạn | Theo dự án | Có |
| `edge/checkik_kinematics` | Code do chủ dự án viết (`leduc121/checkIkForVR`, commit `1170f68`; 3 file giống hệt byte); URDF từ TheRobotStudio/SO-ARM100 (Apache-2.0, kèm bản license) | Dự án / Apache-2.0 | Có, kèm `NOTICE.md` và `LICENSE-SO-ARM100-APACHE-2.0.txt` |
| Ảnh mẫu `vla/samples*` | 2 dataset, xem `vla/samples_ai/NOTICE.md` | Apache-2.0 | Có |
| 3 checkpoint ở mục 2 và 5 dataset huấn luyện/ghi của chúng | Hugging Face | Apache-2.0 | Không |
| `lerobot/smolvla_base`, `SmolVLM2-500M-Video-Instruct` | Hugging Face | Apache-2.0 | Không |
| LeRobot, torch, transformers | Môi trường AI trên máy | Theo từng gói | Không |
| `ultralytics` (YOLO) | Cài tay, tuỳ chọn | **AGPL-3.0** | Không |
| Weights YOLO của bạn | Repo không có LICENSE | **Chưa rõ** | Không |

**Đã giải quyết 2026-12-17:** nguồn và quyền dùng `edge/checkik_kinematics` được ghi trong `NOTICE.md` cùng thư mục. Chủ dự án xác nhận bằng cách chấp nhận commit đó.

## 8. Rà soát calibration (chỉ đọc, không sửa gì)

- `commissioning.json` đang hoạt động trỏ tới `robots/so_follower/vista_so101_leader_5B8E116773.json` (SHA-256 `d883743a…`, ghi 2026-12-16 20:41) cho follower `5B79016810`. Tên có chữ "leader" vì luồng calibration của Desktop ghi follower theo `newConfig` này (xem `calibration-backups/*/manifest.json`).
- Nội dung khớp với tay follower: ở `shoulder_pan`, `shoulder_lift`, `elbow_flex`, `wrist_flex` và gripper, tâm vị trí tuyệt đối (`(range_min+range_max)/2 + homing_offset`) lệch không quá 31 bước encoder (dưới 3°) so với file follower 02/12 (`ba9ceb3d…`), và khác xa file leader. Kết luận này từ số liệu file, chưa phải thử trên robot.
- **`wrist_roll` đổi điểm 0:** `homing_offset` là -1194, baseline follower 02/12 là 708, lệch khoảng 167°. Phải so trên Digital Twin trước khi Start.
- `~/Code/vista/so101_calibration_mapping.json` vẫn ghi baseline 02/12 (`ba9ceb3d…`), đã cũ so với file đang dùng.

## 9. Trạng thái release 1.1.0 candidate (2026-12-17)

- PR #27 (Desktop 1.0.0) đã merge vào `main` (`5bdab2e`). Nhánh `feat/ai-vla-pick-place` đã merge `main`; chưa push.
- SHA-256 của `.deb` và `.AppImage` được ghi trong lời bàn giao cùng ngày, vì không thể nằm trong chính commit được build.
- Kiểm tra: `npm test` (27 + 268 + 18 Python), `typecheck`, e2e AI và e2e VLA trên bản đóng gói, `test:package` (xem lời bàn giao).
- Preflight chỉ đọc: `vla/ai_preflight.py`.
- Instructor và School Admin có `robot.control` dùng được các model đã tích hợp trên Desktop; Web chưa có phần quản lý/import model (ngoài phạm vi).

## 10. Đồng bộ model của trường (Web → Desktop)

- Danh sách model lấy từ server (`GET /education-admin/organizations/:org/ai-models/sync`, cần quyền `education.ai_model.view`, độc lập với `robot.control`). Chỉ model **active + READY** của trường; server là nơi quyết định model nào được dùng và ghim commit đầy đủ + SHA-256 checkpoint.
- Màn hình AI Models / VLA chỉ liệt kê model của trường, kèm trạng thái trên máy: `sẵn sàng`, `chưa tải`, `đang tải`, `không tương thích` (cùng commit nhưng khác byte), `lỗi`. Một nút **Tải model về máy** cho model chưa tải; mỗi lần một model; không tự tải hàng loạt.
- Tải bằng bộ import sẵn có (`vla_demo.py import`) tại commit đã ghim (và backbone SmolVLA đã ghim): chỉ safetensors/JSON, không `trust_remote_code`. SHA-256 sau khi tải phải bằng ghim của server, nếu không thì gỡ khỏi registry và báo `INTEGRITY_MISMATCH`. Checkpoint đã có đúng commit + hash thì không tải lại.
- Trước khi lập kế hoạch và **trước mỗi lần Start vật lý**, Desktop đọc lại server: model bị School Admin tắt, tài khoản mất quyền hoặc server không trả lời thì không bắt đầu mới (`MODEL_NOT_ALLOWED` / `MODEL_SYNC_UNAVAILABLE`). STOP không bị chặn.
- Inference vẫn chạy trên máy trạm. Nhãn `Chưa nghiệm thu robot thật` hiển thị cho mọi model cho tới khi Owner ghi nhận một lần chạy robot thật.
- YOLO: chưa có weights được phép dùng; vẫn dùng bộ phát hiện màu và giao diện chỉ hiện YOLO khi `VISTA_YOLO_WEIGHTS` trỏ tới file có thật. YOLO không nhập qua Web vì `.pt` là pickle có thể chạy mã.
- Bằng chứng: `tests/ai-model-sync.test.cjs` (6), `tests/operator-auth.test.cjs` (sync), e2e `scripts/ai-task-e2e.cjs` (model bị tắt → `MODEL_NOT_ALLOWED`).
