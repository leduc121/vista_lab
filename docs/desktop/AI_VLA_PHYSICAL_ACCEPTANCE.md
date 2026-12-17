# AI Task — checklist nghiệm thu robot thật

Người thực hiện: ______  Ngày: ______  Commit: ______
Chỉ người đứng cạnh robot bấm Start. Để tay gần công tắc nguồn. STOP tắt torque: tay robot sẽ rơi tại chỗ.

## A. Trước khi Start lần đầu
- [ ] Robot Setup đã xong; Devices & Station báo đúng Follower và Resource.
- [ ] Mở `commissioning.json`: follower `5B79016810` dùng file tên `vista_so101_leader_5B8E116773.json` trong thư mục `robots/so_follower` (tên do Desktop đặt; số liệu khớp tay follower, xem `AI_VLA.md` mục 8). Không đổi tên, không ghi đè.
- [ ] **`wrist_roll`:** điểm 0 lệch khoảng 167° so với baseline 02/12. Đặt cổ tay ở giữa, đọc tư thế, kiểm tra hướng hàm kẹp trên Twin giống robot thật. Lệch → dừng, chạy lại Robot Setup cùng người phụ trách, không Start.
- [ ] **Chiều khớp:** bấm "Đọc tư thế robot" ở 3 tư thế khác nhau (đỡ tay, torque tắt). Digital Twin phải giống robot thật ở cả 5 khớp. Sai một khớp → dừng, không Start.
- [ ] Camera trên gắn cố định, nhìn trọn vùng làm việc; ảnh live đúng camera.
- [ ] Calibration camera: 4–6 điểm ở các góc; sai số ≤ 15 mm: ______ mm. Ghi vị trí khay.

## B. Vision + FK/IK
- [ ] Chạy không vật: đặt khối, "Xem trước", **nhấc khối ra**, tick đỡ tay, Start. Đầu gắp đi đúng chỗ khối vừa nằm, không chạm bàn. Lệch: ______ mm.
- [ ] STOP giữa đường (đỡ tay): robot ngừng, trạng thái STOPPED.
- [ ] "Pick up the red block": gắp, nhấc, đặt lại.
- [ ] "Move the red block into the tray": 10 lần, ghi số lần thành công: ___/10.
- [ ] Prompt không hỗ trợ và vật ngoài vùng calibration bị từ chối.
- [ ] Teleoperation và Robot Programs vẫn chạy sau đó.

## C. ACT / SmolVLA (chỉ thử chuyển động, chưa kỳ vọng gắp được)
- [ ] Đặt camera giống dataset (ACT: front + wrist; SmolVLA: top + wrist).
- [ ] Đọc tư thế, "Xem trước"; kế hoạch bị từ chối do giới hạn khớp thì ghi lại, không nới giới hạn.
- [ ] Xem Twin kỹ rồi mới Start một chunk. Ghi nhận chuyển động: ______

## D. Ghi nhận
- [ ] Telemetry và Digital Twin cập nhật khi chạy; kết quả hiện trong Execution History.
- [ ] Lưu video, ảnh màn hình và `logs/robot-control-station.jsonl` (`ai_plan`, `ai_run_started`, `ai_run_finished`).
- [ ] COMPLETED chỉ nghĩa là đi hết quỹ đạo: ghi riêng kết quả gắp quan sát bằng mắt.
