import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import pg from "pg";
import amqp from "amqplib";
import { createClient } from "redis";
import promClient from "prom-client";

const STATIONS = ["hot", "cold", "bar"];
const KITCHEN_EXCHANGE = "kitchen";
// Không có giá trị mặc định trong code: thiếu PIN thì không khởi động (compose chỉ đặt 1234 cho dev)
const MANAGER_PIN = process.env.MANAGER_PIN;
if (!MANAGER_PIN || MANAGER_PIN.length < 4)
  throw new Error("MANAGER_PIN env is required (>= 4 chars)");
const UUID = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

// ---------- Hạ tầng: mọi địa chỉ đến từ env (12-factor) ----------
// pg tự đọc PGHOST, PGUSER, PGPASSWORD, PGDATABASE
const pool = new pg.Pool();
const app = Fastify({ logger: true });
let closing = false;

// Kết nối rảnh bị DB cắt (restart DB) → pg phát "error"; không có listener là process chết
pool.on("error", (err) => app.log.error(err, "pg idle client error"));

// RabbitMQ mất kết nối → thoát để Docker restart (crash-only), thay vì chạy tiếp mà không gửi được bếp
const mq = await amqp.connect(
  process.env.AMQP_URL ?? "amqp://bep:bep_dev@rabbitmq",
);
mq.on("error", (err) => app.log.error(err, "rabbitmq error"));
mq.on("close", () => {
  if (closing) return;
  app.log.fatal("rabbitmq connection closed");
  process.exit(1);
});
const channel = await mq.createConfirmChannel();
await channel.assertExchange(KITCHEN_EXCHANGE, "topic", { durable: true });
// Khai báo queue ngay ở API: worker chưa chạy thì ticket vẫn nằm chờ trong queue, không bị rơi
for (const station of STATIONS) {
  const queue = `station.${station}`;
  await channel.assertQueue(queue, { durable: true });
  await channel.bindQueue(queue, KITCHEN_EXCHANGE, queue);
}

const redis = createClient({
  url: process.env.REDIS_URL ?? "redis://redis:6379",
});
redis.on("error", (err) => app.log.error(err, "redis error"));
await redis.connect();

// Event realtime: Redis lỗi không được làm hỏng request (DB đã commit rồi)
const emit = (type: string, data: Record<string, unknown>) =>
  redis
    .publish("events", JSON.stringify({ type, ...data }))
    .catch((err) => app.log.error(err, "redis publish failed"));

// ---------- Metrics cho Prometheus ----------
const metrics = new promClient.Registry();
promClient.collectDefaultMetrics({ register: metrics });
const ordersSubmitted = new promClient.Counter({
  name: "beporder_orders_submitted_total",
  help: "Số lần khách gửi món",
  registers: [metrics],
});
const itemTransitions = new promClient.Counter({
  name: "beporder_item_transitions_total",
  help: "Số lần chuyển trạng thái món theo action",
  labelNames: ["action"] as const,
  registers: [metrics],
});
const ticketReady = new promClient.Histogram({
  name: "beporder_ticket_ready_seconds",
  help: "Thời gian từ lúc gửi bếp tới lúc món xong",
  buckets: [5, 30, 60, 180, 300, 600, 900, 1800],
  registers: [metrics],
});

// ---------- Lỗi & transaction ----------
// 5xx: log đầy đủ, nhưng không trả text lỗi pg (tên bảng/constraint) ra client
app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
  const status = err.statusCode ?? 500;
  if (status >= 500) {
    req.log.error(err);
    return reply.code(status).send({ error: "Internal Server Error" });
  }
  return reply.code(status).send({ error: err.message });
});

const httpError = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });

async function withTx<T>(fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let releaseErr: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    // Kết nối đứt thì ROLLBACK cũng lỗi: giữ lỗi gốc, release(err) để pool huỷ client hỏng
    await client.query("ROLLBACK").catch((rbErr: Error) => {
      releaseErr = rbErr;
    });
    throw e;
  } finally {
    client.release(releaseErr);
  }
}

// Một câu SELECT dùng chung cho mọi màn xem món (khách, bếp, phục vụ)
const ITEM_SELECT = `
  SELECT oi.id, oi.name_snapshot AS name, oi.qty, oi.note, oi.status,
         oi.unit_price AS "unitPrice", st.code AS station, tb.code AS "table",
         t.id AS "ticketId", t.created_at AS "sentAt"
    FROM order_items oi
    JOIN tickets t ON t.id = oi.ticket_id
    JOIN stations st ON st.id = t.station_id
    JOIN orders o ON o.id = oi.order_id
    JOIN table_sessions s ON s.id = o.session_id
    JOIN tables tb ON tb.id = s.table_id`;

// ---------- Vận hành ----------
app.get("/healthz", async () => ({ status: "ok" }));

app.get("/readyz", async () => {
  await pool.query("SELECT 1");
  return { status: "ready" };
});

app.get("/metrics", async (_req, reply) =>
  reply.type(metrics.contentType).send(await metrics.metrics()),
);

// ---------- Menu ----------
app.get<{ Querystring: { all?: boolean } }>(
  "/menu",
  {
    schema: {
      querystring: {
        type: "object",
        properties: { all: { type: "boolean" } },
      },
    },
  },
  async (req) => {
    const { rows } = await pool.query(
      `SELECT m.id, m.name, m.price, m.is_available AS available, s.code AS station
         FROM menu_items m JOIN stations s ON s.id = m.station_id
        WHERE $1 OR m.is_available
        ORDER BY s.id, m.id`,
      [req.query.all === true],
    );
    return rows;
  },
);

// Bếp báo hết món / bán lại
app.patch<{ Params: { id: number }; Body: { isAvailable: boolean } }>(
  "/menu-items/:id",
  {
    schema: {
      params: {
        type: "object",
        properties: {
          id: { type: "integer", minimum: 1, maximum: 2147483647 },
        },
      },
      body: {
        type: "object",
        required: ["isAvailable"],
        additionalProperties: false,
        properties: { isAvailable: { type: "boolean" } },
      },
    },
  },
  async (req) => {
    const { rows } = await pool.query(
      `UPDATE menu_items SET is_available = $2 WHERE id = $1
       RETURNING id, name, is_available AS available`,
      [req.params.id, req.body.isAvailable],
    );
    if (!rows[0]) throw httpError(404, "Không có món này");
    emit("menu.updated", rows[0]);
    return rows[0];
  },
);

// ---------- Bàn & lượt khách ----------
// ponytail: chưa có đăng nhập nên ai gọi API cũng thấy qrToken; thêm auth theo vai trò là bước tiếp theo
app.get("/tables", async () => {
  const { rows } = await pool.query(
    `SELECT t.code, t.seats, s.qr_token AS "qrToken", o.status AS "orderStatus"
       FROM tables t
       LEFT JOIN table_sessions s ON s.table_id = t.id AND s.closed_at IS NULL
       LEFT JOIN orders o ON o.session_id = s.id
      ORDER BY t.id`,
  );
  return rows;
});

// Phục vụ mở bàn cho lượt khách mới → trả QR token
app.post<{ Params: { code: string } }>(
  "/tables/:code/sessions",
  async (req, reply) => {
    try {
      const { rows } = await pool.query(
        `INSERT INTO table_sessions (table_id, qr_token)
         SELECT id, $2 FROM tables WHERE code = $1
         RETURNING id, qr_token`,
        [req.params.code, randomUUID()],
      );
      if (!rows[0]) throw httpError(404, "Không có bàn này");
      emit("table.opened", { table: req.params.code });
      return reply
        .code(201)
        .send({ sessionId: rows[0].id, qrToken: rows[0].qr_token });
    } catch (e) {
      // 23505 = unique_violation → index one_open_session_per_table
      if ((e as { code?: string }).code === "23505")
        throw httpError(409, "Bàn đang có khách");
      throw e;
    }
  },
);

// Trang khách: bàn nào + món đã gọi kèm trạng thái
app.get<{ Params: { qrToken: string } }>(
  "/sessions/:qrToken/items",
  async (req) => {
    const session = await pool.query(
      `SELECT tb.code FROM table_sessions s JOIN tables tb ON tb.id = s.table_id
        WHERE s.qr_token = $1 AND s.closed_at IS NULL`,
      [req.params.qrToken],
    );
    if (!session.rows[0])
      throw httpError(404, "QR không hợp lệ hoặc bàn đã thanh toán");
    const { rows } = await pool.query(
      `${ITEM_SELECT} WHERE s.qr_token = $1 ORDER BY t.created_at, oi.id`,
      [req.params.qrToken],
    );
    return { table: session.rows[0].code, items: rows };
  },
);

// ---------- Gửi món ----------
type OrderBody = {
  qrToken: string;
  items: { menuItemId: number; qty: number; note?: string }[];
};

// Validate ở cửa vào: body sai → 400, không bao giờ chạm DB
const orderSchema = {
  body: {
    type: "object",
    required: ["qrToken", "items"],
    additionalProperties: false,
    properties: {
      qrToken: { type: "string", minLength: 1, maxLength: 100 },
      items: {
        type: "array",
        minItems: 1,
        maxItems: 50,
        items: {
          type: "object",
          required: ["menuItemId", "qty"],
          additionalProperties: false,
          properties: {
            menuItemId: { type: "integer", minimum: 1, maximum: 2147483647 },
            qty: { type: "integer", minimum: 1, maximum: 50 },
            note: { type: "string", maxLength: 200 },
          },
        },
      },
    },
  },
};

// 1 transaction: order (tạo hoặc dùng lại) + ticket theo trạm + order_items SENT. Sau COMMIT mới gửi bếp.
app.post<{ Body: OrderBody }>(
  "/orders",
  { schema: orderSchema },
  async (req, reply) => {
    const { qrToken, items } = req.body;
    // Mất wifi lúc phản hồi đang về → khách bấm gửi lại với CÙNG key → trả kết quả cũ, bếp không nấu 2 lần
    const rawKey = req.headers["idempotency-key"];
    const idemKey =
      typeof rawKey === "string" && rawKey.length <= 100
        ? `${qrToken}:${rawKey}`
        : null;

    const result = await withTx(async (db) => {
      if (idemKey) {
        // Request trùng đang chạy song song thì INSERT này chờ nó COMMIT rồi mới báo trùng
        const fresh = await db.query(
          `INSERT INTO idempotency_keys (key, response) VALUES ($1, '{}')
           ON CONFLICT (key) DO NOTHING RETURNING key`,
          [idemKey],
        );
        if (!fresh.rows[0]) {
          const saved = await db.query(
            `SELECT response FROM idempotency_keys WHERE key = $1`,
            [idemKey],
          );
          return { replay: saved.rows[0].response };
        }
      }
      const session = await db.query(
        `SELECT s.id, tb.code FROM table_sessions s JOIN tables tb ON tb.id = s.table_id
          WHERE s.qr_token = $1 AND s.closed_at IS NULL FOR SHARE OF s`,
        [qrToken],
      );
      // FOR SHARE chặn /pay (FOR UPDATE) chạy song song: thu ngân không đóng bàn giữa lúc khách đang gửi món
      if (!session.rows[0])
        throw httpError(404, "QR không hợp lệ hoặc bàn đã thanh toán");

      // 1 order / lượt khách: 2 điện thoại cùng bàn → cùng 1 order (ON CONFLICT khoá dòng tới COMMIT)
      const order = await db.query(
        `INSERT INTO orders (session_id) VALUES ($1)
         ON CONFLICT (session_id) DO UPDATE SET session_id = EXCLUDED.session_id
         RETURNING id, status`,
        [session.rows[0].id],
      );
      const { id: orderId, status } = order.rows[0];
      if (status !== "OPEN") throw httpError(409, "Order đã đóng");

      // FOR SHARE: bếp không đổi is_available của món này giữa chừng transaction
      const ids = [...new Set(items.map((i) => i.menuItemId))];
      const menu = await db.query(
        `SELECT m.id, m.name, m.price, m.station_id, s.code AS station, m.is_available
           FROM menu_items m JOIN stations s ON s.id = m.station_id
          WHERE m.id = ANY($1::int[]) FOR SHARE OF m`,
        [ids],
      );
      const menuById = new Map(menu.rows.map((m) => [m.id, m]));
      const missing = ids.filter((id) => !menuById.has(id));
      if (missing.length)
        throw httpError(400, `Món không tồn tại: ${missing.join(", ")}`);
      const soldOut = menu.rows.filter((m) => !m.is_available);
      if (soldOut.length)
        throw httpError(
          409,
          `Hết món: ${soldOut.map((m) => m.name).join(", ")}`,
        );

      // 1 ticket cho mỗi trạm có món trong lần gửi này
      const stationCode = new Map(
        menu.rows.map((m) => [m.station_id, m.station]),
      );
      const ticketRows = await db.query(
        `INSERT INTO tickets (order_id, station_id)
         SELECT $1, unnest($2::smallint[])
         RETURNING id, station_id, created_at`,
        [orderId, [...stationCode.keys()]],
      );
      const ticketByStation = new Map(
        ticketRows.rows.map((t) => [t.station_id, t.id]),
      );

      const created = [];
      for (const item of items) {
        const menuItem = menuById.get(item.menuItemId);
        const { rows } = await db.query(
          `INSERT INTO order_items
             (order_id, menu_item_id, ticket_id, name_snapshot, unit_price, qty, note, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'SENT')
           RETURNING id, name_snapshot AS name, unit_price AS "unitPrice", qty, note, status,
                     ticket_id AS "ticketId"`,
          [
            orderId,
            menuItem.id,
            ticketByStation.get(menuItem.station_id),
            menuItem.name,
            menuItem.price,
            item.qty,
            item.note ?? null,
          ],
        );
        created.push(rows[0]);
      }

      const tickets = ticketRows.rows.map((t) => ({
        ticketId: t.id,
        station: stationCode.get(t.station_id),
        sentAt: t.created_at,
      }));
      const table = session.rows[0].code;
      if (idemKey)
        await db.query(
          `UPDATE idempotency_keys SET response = $2 WHERE key = $1`,
          [idemKey, { orderId, table, items: created }],
        );
      return { orderId, table, tickets, created };
    });

    if ("replay" in result) return reply.code(201).send(result.replay);
    const { orderId, table, tickets, created } = result;
    ordersSubmitted.inc();
    // Gửi bếp: mỗi ticket 1 message vào queue của trạm (persistent = sống qua restart RabbitMQ)
    // ponytail: publish sau COMMIT — RabbitMQ chết đúng khoảnh khắc này thì đơn đã lưu mà bếp không nhận;
    // nâng cấp bằng outbox pattern (ghi event vào bảng outbox trong cùng transaction)
    for (const t of tickets) {
      const payload = {
        ...t,
        orderId,
        table,
        items: created
          .filter((i) => i.ticketId === t.ticketId)
          .map(({ id, name, qty, note }) => ({ id, name, qty, note })),
      };
      channel.publish(
        KITCHEN_EXCHANGE,
        `station.${t.station}`,
        Buffer.from(JSON.stringify(payload)),
        { persistent: true, contentType: "application/json" },
      );
    }
    await channel
      .waitForConfirms()
      .catch((err) => req.log.error(err, "kitchen publish not confirmed"));
    emit("order.created", { table, orderId });

    return reply.code(201).send({ orderId, table, items: created });
  },
);

// ---------- Bếp & phục vụ: state machine của món ----------
// Chỉ những bước có trong sơ đồ (docs/architecture.md); còn lại → 409
const TRANSITIONS: Record<string, { from: string[]; to: string }> = {
  start: { from: ["SENT"], to: "COOKING" },
  bump: { from: ["COOKING"], to: "READY" },
  serve: { from: ["READY"], to: "SERVED" },
  cancel: { from: ["NEW", "SENT"], to: "CANCELLED" },
};

type ItemPatch = { action: string; reason?: string; pin?: string };

app.patch<{ Params: { id: string }; Body: ItemPatch }>(
  "/items/:id",
  {
    schema: {
      params: {
        type: "object",
        properties: { id: { type: "string", pattern: UUID } },
      },
      body: {
        type: "object",
        required: ["action"],
        additionalProperties: false,
        properties: {
          action: { enum: Object.keys(TRANSITIONS) },
          reason: { type: "string", minLength: 1, maxLength: 200 },
          pin: { type: "string", maxLength: 20 },
        },
      },
    },
  },
  async (req) => {
    const { action, reason, pin } = req.body;
    if (action === "cancel" && !reason)
      throw httpError(400, "Huỷ món cần ghi lý do");
    const step = TRANSITIONS[action];
    // Món đang nấu chỉ huỷ được khi có PIN quản lý
    const from =
      action === "cancel" && pin === MANAGER_PIN
        ? [...step.from, "COOKING"]
        : step.from;

    // 1 câu UPDATE có điều kiện trạng thái: 2 người bấm cùng lúc thì chỉ 1 người thắng
    const { rows } = await pool.query(
      `UPDATE order_items oi
          SET status = $2, cancel_reason = COALESCE($3, oi.cancel_reason), updated_at = now()
         FROM tickets t, stations st, orders o, table_sessions s, tables tb
        WHERE oi.id = $1 AND oi.status = ANY($4::text[])
          AND t.id = oi.ticket_id AND st.id = t.station_id AND o.id = oi.order_id
          AND s.id = o.session_id AND tb.id = s.table_id AND o.status = 'OPEN'
    RETURNING oi.id, oi.name_snapshot AS name, oi.qty, oi.status, st.code AS station,
              tb.code AS "table", extract(epoch FROM now() - t.created_at)::float AS "sinceSent"`,
      [req.params.id, step.to, action === "cancel" ? reason : null, from],
    );
    if (!rows[0]) {
      const current = await pool.query(
        `SELECT status FROM order_items WHERE id = $1`,
        [req.params.id],
      );
      if (!current.rows[0]) throw httpError(404, "Không có món này");
      const status = current.rows[0].status;
      throw httpError(
        409,
        action === "cancel" && status === "COOKING"
          ? "Món đang nấu: cần PIN quản lý để huỷ"
          : `Không thể "${action}" món đang ở trạng thái ${status}`,
      );
    }

    const { sinceSent, ...item } = rows[0];
    itemTransitions.inc({ action });
    if (action === "bump") ticketReady.observe(sinceSent);
    emit("item.updated", item);
    return item;
  },
);

// Bếp: món đang chờ/đang nấu của 1 trạm
app.get<{ Params: { code: string } }>(
  "/stations/:code/items",
  {
    schema: {
      params: {
        type: "object",
        properties: { code: { enum: STATIONS } },
      },
    },
  },
  async (req) => {
    const { rows } = await pool.query(
      `${ITEM_SELECT} WHERE st.code = $1 AND oi.status IN ('SENT', 'COOKING')
        ORDER BY t.created_at, oi.id`,
      [req.params.code],
    );
    return rows;
  },
);

// Phục vụ: món theo trạng thái (vd READY = chờ bưng)
app.get<{ Querystring: { status: string } }>(
  "/items",
  {
    schema: {
      querystring: {
        type: "object",
        required: ["status"],
        properties: {
          status: { enum: ["SENT", "COOKING", "READY", "SERVED", "CANCELLED"] },
        },
      },
    },
  },
  async (req) => {
    const { rows } = await pool.query(
      `${ITEM_SELECT} WHERE oi.status = $1 AND s.closed_at IS NULL
        ORDER BY oi.updated_at`,
      [req.query.status],
    );
    return rows;
  },
);

// ---------- Thu ngân ----------
// Tiền là số nguyên VND: phí phục vụ 5%, VAT 8% trên (tạm tính + phí), làm tròn từng khoản
async function getBill(db: pg.Pool | pg.PoolClient, table: string) {
  const session = await db.query(
    `SELECT s.id AS "sessionId", o.id AS "orderId"
       FROM tables tb
       JOIN table_sessions s ON s.table_id = tb.id AND s.closed_at IS NULL
       LEFT JOIN orders o ON o.session_id = s.id
      WHERE tb.code = $1`,
    [table],
  );
  if (!session.rows[0]) throw httpError(404, "Bàn không có khách");
  const { sessionId, orderId } = session.rows[0];
  const { rows: lines } = await db.query(
    `SELECT name_snapshot AS name, unit_price AS "unitPrice", sum(qty)::int AS qty,
            bool_or(status IN ('SENT', 'COOKING', 'READY')) AS pending
       FROM order_items
      WHERE order_id = $1 AND status <> 'CANCELLED'
      GROUP BY name_snapshot, unit_price
      ORDER BY name_snapshot`,
    [orderId],
  );
  const subtotal = lines.reduce((sum, l) => sum + l.unitPrice * l.qty, 0);
  const serviceCharge = Math.round(subtotal * 0.05);
  const vat = Math.round((subtotal + serviceCharge) * 0.08);
  return {
    table,
    sessionId,
    orderId,
    lines,
    subtotal,
    serviceCharge,
    vat,
    total: subtotal + serviceCharge + vat,
    pending: lines.some((l) => l.pending),
  };
}

app.get<{ Params: { code: string } }>("/tables/:code/bill", async (req) =>
  getBill(pool, req.params.code),
);

app.post<{ Params: { code: string }; Body: { method: string } }>(
  "/tables/:code/pay",
  {
    schema: {
      body: {
        type: "object",
        required: ["method"],
        additionalProperties: false,
        properties: { method: { enum: ["CASH", "CARD", "QR"] } },
      },
    },
  },
  async (req) => {
    const { code } = req.params;
    const bill = await withTx(async (db) => {
      // Khoá lượt khách: 2 thu ngân bấm cùng lúc → người sau chờ, rồi thấy bàn đã đóng (404)
      await db.query(
        `SELECT s.id FROM table_sessions s JOIN tables tb ON tb.id = s.table_id
          WHERE tb.code = $1 AND s.closed_at IS NULL FOR UPDATE OF s`,
        [code],
      );
      const bill = await getBill(db, code);
      if (bill.pending) throw httpError(409, "Còn món chưa bưng ra bàn");
      if (bill.total > 0)
        await db.query(
          `INSERT INTO payments (order_id, amount, method) VALUES ($1, $2, $3)`,
          [bill.orderId, bill.total, req.body.method],
        );
      if (bill.orderId)
        await db.query(
          `UPDATE orders SET status = 'PAID', closed_at = now() WHERE id = $1`,
          [bill.orderId],
        );
      await db.query(
        `UPDATE table_sessions SET closed_at = now() WHERE id = $1`,
        [bill.sessionId],
      );
      return bill;
    });
    emit("order.paid", { table: code, total: bill.total });
    return { ...bill, paid: true, method: req.body.method };
  },
);

// ---------- Tắt êm khi Docker gửi SIGTERM (docker stop / deploy) ----------
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    closing = true;
    app.log.info({ signal }, "shutting down");
    await app.close(); // ngừng nhận request mới, chờ request đang chạy xong
    await channel.close().catch(() => {});
    await mq.close().catch(() => {});
    await redis.quit().catch(() => {});
    await pool.end();
    process.exit(0);
  });
}

// 0.0.0.0: lắng nghe mọi interface của container, không chỉ loopback bên trong nó
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });
