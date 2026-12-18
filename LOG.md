# LOG

## D1 · 18/12/2026 — Domain & thiết kế
- Học: luồng 1 bữa ăn, state machine món/order, ERD 11 bảng, service nào stateful. Render Mermaid bằng container `minlag/mermaid-cli`.
- Còn mơ hồ: outbox relay chạy ở đâu (trong order-api hay process riêng) → làm ở D21.
- Challenge:
  1. 2 điện thoại cùng bàn → **1 order** (1 order/session), mỗi lần gửi thêm order_items. Bill gộp 1 chỗ; tách bill bằng nhiều payments.
  2. Hết món khi đã gửi → món vẫn vào bếp; bếp huỷ `SENT → CANCELLED` lý do "hết món", phục vụ được báo. Kiểm tra `is_available` ngay trong transaction lúc gửi để thu hẹp khe hở.
  3. Bỏ RabbitMQ: worker chết = lỗi/mất order; không đệm giờ cao điểm; không retry/DLQ; không chia tải nhiều worker; order-api phải biết địa chỉ từng worker (coupling).

## D2 · 19/12/2026 — Image, container, layer, namespace, cgroup
- Làm: `db/init/01_schema.sql` (10 bảng từ ERD), chạy `postgres:16-alpine` với `--memory 256m --cpus 0.5`, nạp schema bằng `docker exec -i ... psql < file`.
- Lệnh:
  ```bash
  docker run -d --name bep-db --memory 256m --cpus 0.5 \
    -e POSTGRES_USER=bep -e POSTGRES_PASSWORD=bep_dev -e POSTGRES_DB=beporder postgres:16-alpine
  until docker exec bep-db pg_isready -U bep -d beporder -q; do sleep 1; done; sleep 2
  docker exec -i bep-db psql -U bep -d beporder -v ON_ERROR_STOP=1 < db/init/01_schema.sql
  docker history postgres:16-alpine | docker diff bep-db | docker stats --no-stream
  docker rm -f -v bep-db   # -v xoá luôn volume ẩn danh
  ```
- Kết quả: image 10 layer, 1 layer = 304MB (build Postgres); container chỉ thêm 20.5kB. Trong container `postgres` là PID 1, trên VM là PID 816. `memory.max` = 256MB, `cpu.max` = 50000/100000.
- Bài học: Postgres image khai báo `VOLUME /var/lib/postgresql/data` → data nằm ở volume ẩn danh, không ở layer container. `docker rm` + `run` lại = DB trống, volume cũ mồ côi. → D3 dùng named volume.
- Bẫy: `pg_isready` báo sẵn sàng sớm trong lần khởi tạo đầu (server tạm để chạy init rồi restart) → thêm `sleep 2` hoặc healthcheck đúng.
