# BepOrder — Kiến trúc & Domain

## 1. Luồng một bữa ăn

```mermaid
sequenceDiagram
  actor K as Khách
  participant W as web
  participant API as order-api
  participant DB as Postgres
  participant MQ as RabbitMQ
  participant KW as kitchen-worker
  participant RT as realtime-gw
  actor B as Bếp
  actor P as Phục vụ

  P->>API: POST /tables/B05/sessions (mở bàn)
  API-->>P: qrToken (in/hiện QR cho khách)
  K->>W: quét QR bàn B05
  W->>API: GET /menu
  API->>DB: menu_items WHERE is_available
  API-->>W: menu

  K->>W: 2 phở (ít hành), 1 trà đá, Gửi
  W->>API: POST /orders {qrToken, items} (Idempotency-Key từ D19)
  API->>DB: 1 transaction: order_items SENT + tickets theo trạm + outbox
  API->>MQ: outbox relay publish station.hot, station.bar
  API->>RT: Redis pub order.updated
  RT-->>P: Bàn B05 có order mới

  MQ->>KW: ticket station.hot
  KW->>RT: Redis pub kds.hot
  RT-->>B: ticket hiện trên KDS bếp nóng
  B->>API: Bắt đầu nấu (SENT → COOKING)
  B->>API: Bump (COOKING → READY)
  API->>RT: Redis pub item.ready
  RT-->>P: Phở B05 xong
  P->>API: Đã bưng (READY → SERVED)

  opt Gọi thêm món
    K->>W: thêm 1 nem, Gửi
    W->>API: POST /orders (cùng qrToken), vào order đang OPEN
  end

  opt Hết món
    B->>API: PATCH /menu-items/id is_available=false
    API->>RT: Redis pub menu.updated
    RT-->>W: ẩn món trên menu khách
  end

  K->>W: Xin thanh toán
  RT-->>P: B05 xin thanh toán
  P->>API: GET /orders/id/bill (VAT, phí phục vụ)
  P->>API: POST /payments (nhiều lần = tách bill)
  API->>DB: đủ tiền: order PAID, đóng table_session
```

## 2. State machine

### OrderItem

```mermaid
stateDiagram-v2
  [*] --> NEW : khách chọn (trong giỏ)
  NEW --> SENT : gửi bếp
  SENT --> COOKING : bếp bắt đầu
  COOKING --> READY : bếp bump
  READY --> SERVED : phục vụ bưng
  SERVED --> [*]

  NEW --> CANCELLED : khách bỏ
  SENT --> CANCELLED : huỷ (vd hết món)
  COOKING --> CANCELLED : manager PIN
  CANCELLED --> [*]
```

### Order

```mermaid
stateDiagram-v2
  [*] --> OPEN : món đầu tiên được gửi
  OPEN --> PAID : tổng payments đủ bill
  OPEN --> VOID : manager huỷ cả order
  PAID --> [*]
  VOID --> [*]
```

Luật: chuyển trạng thái không có trong sơ đồ thì API trả `409 Conflict`.

## 3. ERD

```mermaid
erDiagram
  stations ||--o{ menu_items : "nau tai"
  stations ||--o{ tickets : "nhan"
  tables ||--o{ table_sessions : "nhieu luot khach"
  table_sessions ||--o| orders : "co 1 order"
  orders ||--o{ order_items : "gom"
  orders ||--o{ tickets : "chia theo tram"
  orders ||--o{ payments : "tach bill"
  menu_items ||--o{ order_items : "duoc dat"
  tickets ||--o{ order_items : "chua"

  stations {
    smallint id PK
    text code UK "hot, cold, bar"
    text name
  }
  menu_items {
    int id PK
    smallint station_id FK
    text name
    int price "VND"
    bool is_available "false = het mon"
  }
  tables {
    int id PK
    text code UK "B05"
    smallint seats
  }
  table_sessions {
    uuid id PK
    int table_id FK
    text qr_token UK "doi moi luot khach"
    timestamptz opened_at
    timestamptz closed_at "NULL = dang mo"
  }
  orders {
    uuid id PK
    uuid session_id FK
    text status "OPEN, PAID, VOID"
    timestamptz created_at
    timestamptz closed_at
  }
  order_items {
    uuid id PK
    uuid order_id FK
    int menu_item_id FK
    uuid ticket_id FK "NULL khi NEW"
    text name_snapshot
    int unit_price "gia luc dat"
    smallint qty
    text note "it cay, khong hanh"
    text status
    text cancel_reason
    timestamptz updated_at
  }
  tickets {
    uuid id PK
    uuid order_id FK
    smallint station_id FK
    timestamptz created_at
    timestamptz done_at
  }
  payments {
    uuid id PK
    uuid order_id FK
    int amount
    text method "CASH, CARD, QR"
    timestamptz paid_at
  }
  idempotency_keys {
    text key PK
    jsonb response
    timestamptz created_at
  }
  outbox {
    bigint id PK
    text event_type
    jsonb payload
    timestamptz created_at
    timestamptz published_at "NULL = chua gui MQ"
  }
```

Ràng buộc quan trọng (thành SQL ở D2):

- Mỗi bàn chỉ có **1 session đang mở**: `CREATE UNIQUE INDEX ... ON table_sessions(table_id) WHERE closed_at IS NULL`.
- Mỗi session có **1 order**: `orders.session_id UNIQUE`.
- Tiền lưu `int` (VND không có số lẻ), không dùng float.

## 4. Ánh xạ Docker

| Service        | Image gốc                      | Stateful?              | Public port?             | Volume?   | Scale > 1?               |
| -------------- | ------------------------------ | ---------------------- | ------------------------ | --------- | ------------------------ |
| nginx          | `nginx:alpine`                 | Không                  | **Có** 80/443            | cert (W6) | 1 (cổng vào)             |
| web            | build → `nginx:alpine`         | Không                  | Không                    | Không     | Có                       |
| order-api      | `node:22-alpine`               | Không                  | Không                    | Không     | Có                       |
| kitchen-worker | `node:22-alpine`               | Không                  | Không                    | Không     | **Có** (chia ticket)     |
| realtime-gw    | `node:22-alpine`               | Không (kết nối WS tạm) | Không                    | Không     | Có, nhờ Redis pub/sub    |
| postgres       | `postgres:16-alpine`           | **Có**                 | Không                    | `pgdata`  | Không                    |
| redis          | `redis:7-alpine`               | Không (chỉ pub/sub)    | Không                    | Không     | Không                    |
| rabbitmq       | `rabbitmq:3-management-alpine` | **Có** (queue durable) | Không (UI 15672 chỉ dev) | `mqdata`  | Không (cluster: sau Tết) |

Chỉ **nginx** public port. Các service khác nói chuyện qua network nội bộ của Docker.

## 5. Render sơ đồ bằng Docker

```bash
# Git Bash trên Windows: MSYS_NO_PATHCONV + pwd -W để Docker nhận đúng đường dẫn
mkdir -p docs/diagrams
MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W)/docs:/data" minlag/mermaid-cli \
  -i architecture.md -o diagrams/architecture.md
```

Lệnh trên kiểm tra cú pháp Mermaid và xuất ra SVG trong `docs/diagrams/`. Sơ đồ sai cú pháp thì lệnh báo lỗi.
