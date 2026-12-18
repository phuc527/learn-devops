# LOG

## D1 · 18/12/2026 — Domain & thiết kế
- Học: luồng 1 bữa ăn, state machine món/order, ERD 11 bảng, service nào stateful. Render Mermaid bằng container `minlag/mermaid-cli`.
- Còn mơ hồ: outbox relay chạy ở đâu (trong order-api hay process riêng) → làm ở D21.
- Challenge:
  1. 2 điện thoại cùng bàn → **1 order** (1 order/session), mỗi lần gửi thêm order_items. Bill gộp 1 chỗ; tách bill bằng nhiều payments.
  2. Hết món khi đã gửi → món vẫn vào bếp; bếp huỷ `SENT → CANCELLED` lý do "hết món", phục vụ được báo. Kiểm tra `is_available` ngay trong transaction lúc gửi để thu hẹp khe hở.
  3. Bỏ RabbitMQ: worker chết = lỗi/mất order; không đệm giờ cao điểm; không retry/DLQ; không chia tải nhiều worker; order-api phải biết địa chỉ từng worker (coupling).
