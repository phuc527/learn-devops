# BepOrder — Kiến trúc & Domain

## 1. Luồng một bữa ăn

![diagram](./architecture-1.svg)

## 2. State machine

### OrderItem

![diagram](./architecture-2.svg)

### Order

![diagram](./architecture-3.svg)

Luật: chuyển trạng thái không có trong sơ đồ thì API trả `409 Conflict`.

## 3. ERD

![diagram](./architecture-4.svg)

Ràng buộc quan trọng (thành SQL ở D2):
- Mỗi bàn chỉ có **1 session đang mở**: `CREATE UNIQUE INDEX ... ON table_sessions(table_id) WHERE closed_at IS NULL`.
- Mỗi session có **1 order**: `orders.session_id UNIQUE`.
- Tiền lưu `int` (VND không có số lẻ), không dùng float.

## 4. Ánh xạ Docker

| Service | Image gốc | Stateful? | Public port? | Volume? | Scale > 1? |
|---|---|---|---|---|---|
| nginx | `nginx:alpine` | Không | **Có** 80/443 | cert (W6) | 1 (cổng vào) |
| web | build → `nginx:alpine` | Không | Không | Không | Có |
| order-api | `node:22-alpine` | Không | Không | Không | Có |
| kitchen-worker | `node:22-alpine` | Không | Không | Không | **Có** (chia ticket) |
| realtime-gw | `node:22-alpine` | Không (kết nối WS tạm) | Không | Không | Có, nhờ Redis pub/sub |
| postgres | `postgres:16-alpine` | **Có** | Không | `pgdata` | Không |
| redis | `redis:7-alpine` | Không (chỉ pub/sub) | Không | Không | Không |
| rabbitmq | `rabbitmq:3-management-alpine` | **Có** (queue durable) | Không (UI 15672 chỉ dev) | `mqdata` | Không (cluster: sau Tết) |

Chỉ **nginx** public port. Các service khác nói chuyện qua network nội bộ của Docker.

## 5. Render sơ đồ bằng Docker

```bash
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD/docs:/data" minlag/mermaid-cli \
  -i architecture.md -o diagrams/architecture.md
```

Lệnh trên kiểm tra cú pháp Mermaid và xuất ra SVG trong `docs/diagrams/`. Sơ đồ sai cú pháp thì lệnh báo lỗi.
