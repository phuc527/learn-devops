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

## D3 · 20/12/2026 — Volume & dữ liệu
- Làm: `db/init/02_seed.sql` (3 trạm, 20 món, 10 bàn). Chạy DB với named volume + bind mount init:
  ```bash
  export MSYS_NO_PATHCONV=1
  docker run -d --name bep-db \
    -e POSTGRES_USER=bep -e POSTGRES_PASSWORD=bep_dev -e POSTGRES_DB=beporder \
    -v bep-pgdata:/var/lib/postgresql/data \
    -v "$(pwd -W)/db/init:/docker-entrypoint-initdb.d:ro" \
    postgres:16-alpine
  ```
- Kết quả: lần 1 chạy `01_schema.sql`, `02_seed.sql` → 20 món. `docker rm -f` + run lại → log "Skipping initialization", vẫn 20 món, "Phở gà hết món" vẫn còn.
- Backup/restore volume bằng container tạm:
  ```bash
  docker stop bep-db
  docker run --rm -v bep-pgdata:/data:ro -v "$(pwd -W)/backups:/backup" alpine tar czf /backup/pgdata-d3.tgz -C /data .
  docker start bep-db
  docker volume create bep-pgdata-restore
  docker run --rm -v bep-pgdata-restore:/data -v "$(pwd -W)/backups:/backup:ro" alpine tar xzf /backup/pgdata-d3.tgz -C /data
  ```
  → DB thứ 2 từ bản restore: 20 món, Phở gà vẫn hết.
- Bài học:
  - Init scripts **chỉ chạy khi data dir trống**. Sửa `02_seed.sql` sau đó không có tác dụng → phải xoá volume hoặc dùng migration (D12).
  - Named volume cho data DB; bind mount cho file mình viết (init SQL, config), thêm `:ro`.
  - Backup kiểu tar volume phải **dừng DB** trước (file đang ghi dở = backup hỏng). Chạy không dừng → dùng `pg_dump` (D26).

## D4 · 21/12/2026 — order-api v0
- Làm: `services/order-api` (Fastify + pg + TypeScript): `GET /healthz`, `GET /menu`, `POST /tables/:code/sessions`, `POST /orders`. Node chạy trong container, không cài lên máy:
  ```bash
  export MSYS_NO_PATHCONV=1
  # cài deps bằng container tạm
  docker run --rm -v "$(pwd -W)/services/order-api:/app" -w /app node:22-alpine npm install
  # network chung để gọi nhau bằng tên
  docker network create bep-net && docker network connect bep-net bep-db
  docker run -d --name order-api --network bep-net -p 3000:3000 \
    -e PGHOST=bep-db -e PGUSER=bep -e PGPASSWORD=bep_dev -e PGDATABASE=beporder \
    -v "$(pwd -W)/services/order-api:/app" -w /app node:22-alpine npm run dev
  # test từ trong network
  docker run --rm --network bep-net curlimages/curl -s http://order-api:3000/menu
  ```
- Kết quả: mở bàn 201 / mở lại 409; đặt món 201, gọi thêm → cùng orderId; hết món 409 (rollback, không sinh ticket); qty=0 → 400; QR giả → 404. DB: hot 2 ticket, cold 1, bar 1.
- Bug bắt được:
  - Seed `INSERT ... SELECT ... JOIN` không giữ thứ tự → id món xáo. Sửa: thêm cột `ord` + `ORDER BY`. Phải xoá volume để seed chạy lại (đúng bài D3).
  - `curl.exe` trên Git Bash gửi tiếng Việt sai mã (ANSI) → "ít hành" thành "�t h�nh". Sửa: chạy curl trong container `curlimages/curl`.
- Ghi nhớ: app trong container phải listen `0.0.0.0`; `localhost` chỉ là loopback của riêng container đó.
- Code review sửa: ROLLBACK lỗi không che lỗi gốc + `release(err)` huỷ client hỏng; `pool.on("error")` chống crash khi DB restart; `menuItemId` giới hạn int4 (trước: 3 tỷ → 500, nay 400); 5xx trả `{"error":"Internal Server Error"}` không lộ text pg; `@types/node` ^22 khớp runtime. Test: tắt DB → 500 sạch, API vẫn sống, DB lên lại → 200.
