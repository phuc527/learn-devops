-- BepOrder schema (từ ERD docs/architecture.md)
-- Trạng thái dùng text + CHECK thay vì ENUM: thêm trạng thái mới chỉ cần sửa CHECK, không phải ALTER TYPE.

CREATE TABLE stations (
  id   smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL UNIQUE CHECK (code IN ('hot', 'cold', 'bar')),
  name text NOT NULL
);

CREATE TABLE menu_items (
  id           int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  station_id   smallint NOT NULL REFERENCES stations(id),
  name         text NOT NULL,
  price        int NOT NULL CHECK (price >= 0),          -- VND
  is_available boolean NOT NULL DEFAULT true             -- false = hết món
);

CREATE TABLE tables (
  id    int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code  text NOT NULL UNIQUE,                            -- B05
  seats smallint NOT NULL CHECK (seats > 0)
);

CREATE TABLE table_sessions (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  table_id  int NOT NULL REFERENCES tables(id),
  qr_token  text NOT NULL UNIQUE,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);
-- Mỗi bàn chỉ 1 lượt khách đang mở
CREATE UNIQUE INDEX one_open_session_per_table ON table_sessions(table_id) WHERE closed_at IS NULL;

CREATE TABLE orders (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL UNIQUE REFERENCES table_sessions(id),   -- 1 order / session
  status     text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'PAID', 'VOID')),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at  timestamptz
);

CREATE TABLE tickets (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   uuid NOT NULL REFERENCES orders(id),
  station_id smallint NOT NULL REFERENCES stations(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  done_at    timestamptz
);
-- KDS chỉ hỏi "ticket chưa xong của trạm X"
CREATE INDEX tickets_open_by_station ON tickets(station_id, created_at) WHERE done_at IS NULL;

CREATE TABLE order_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id      uuid NOT NULL REFERENCES orders(id),
  menu_item_id  int NOT NULL REFERENCES menu_items(id),
  ticket_id     uuid REFERENCES tickets(id),             -- NULL khi còn NEW
  name_snapshot text NOT NULL,
  unit_price    int NOT NULL CHECK (unit_price >= 0),    -- giá lúc đặt
  qty           smallint NOT NULL CHECK (qty > 0),
  note          text,
  status        text NOT NULL DEFAULT 'NEW'
                CHECK (status IN ('NEW', 'SENT', 'COOKING', 'READY', 'SERVED', 'CANCELLED')),
  cancel_reason text,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'CANCELLED' OR cancel_reason IS NOT NULL)
);
CREATE INDEX order_items_order ON order_items(order_id);

CREATE TABLE payments (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  amount   int NOT NULL CHECK (amount > 0),
  method   text NOT NULL CHECK (method IN ('CASH', 'CARD', 'QR')),
  paid_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE idempotency_keys (
  key        text PRIMARY KEY,
  response   jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outbox (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_type   text NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
-- Relay chỉ quét event chưa gửi
CREATE INDEX outbox_unpublished ON outbox(id) WHERE published_at IS NULL;
