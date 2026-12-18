import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import pg from "pg";

// pg tự đọc PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE từ env (12-factor: config qua env)
const pool = new pg.Pool();
const app = Fastify({ logger: true });

// Kết nối rảnh bị DB cắt (restart DB) → pg phát "error"; không có listener là process chết
pool.on("error", (err) => app.log.error(err, "pg idle client error"));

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

app.get("/healthz", async () => ({ status: "ok" }));

app.get("/menu", async () => {
  const { rows } = await pool.query(
    `SELECT m.id, m.name, m.price, s.code AS station
       FROM menu_items m JOIN stations s ON s.id = m.station_id
      WHERE m.is_available
      ORDER BY s.id, m.id`,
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

// Khách gửi món → 1 transaction: order (tạo hoặc dùng lại) + ticket theo trạm + order_items SENT
app.post<{ Body: OrderBody }>(
  "/orders",
  { schema: orderSchema },
  async (req, reply) => {
    const { qrToken, items } = req.body;
    const client = await pool.connect();
    let releaseErr: Error | undefined;
    try {
      await client.query("BEGIN");

      const session = await client.query(
        `SELECT id FROM table_sessions WHERE qr_token = $1 AND closed_at IS NULL`,
        [qrToken],
      );
      if (!session.rows[0])
        throw httpError(404, "QR không hợp lệ hoặc bàn đã đóng");

      // 1 order / lượt khách: 2 điện thoại cùng bàn → cùng 1 order (ON CONFLICT khoá dòng tới COMMIT)
      const order = await client.query(
        `INSERT INTO orders (session_id) VALUES ($1)
         ON CONFLICT (session_id) DO UPDATE SET session_id = EXCLUDED.session_id
         RETURNING id, status`,
        [session.rows[0].id],
      );
      const { id: orderId, status } = order.rows[0];
      if (status !== "OPEN") throw httpError(409, "Order đã đóng");

      // FOR SHARE: bếp không đổi is_available của món này giữa chừng transaction
      const ids = [...new Set(items.map((i) => i.menuItemId))];
      const menu = await client.query(
        `SELECT id, name, price, station_id, is_available
           FROM menu_items WHERE id = ANY($1::int[]) FOR SHARE`,
        [ids],
      );
      const byId = new Map(menu.rows.map((m) => [m.id, m]));
      const missing = ids.filter((id) => !byId.has(id));
      if (missing.length)
        throw httpError(400, `Món không tồn tại: ${missing.join(", ")}`);
      const soldOut = menu.rows.filter((m) => !m.is_available);
      if (soldOut.length)
        throw httpError(
          409,
          `Hết món: ${soldOut.map((m) => m.name).join(", ")}`,
        );

      // 1 ticket cho mỗi trạm có món trong lần gửi này
      const stationIds = [...new Set(menu.rows.map((m) => m.station_id))];
      const tickets = await client.query(
        `INSERT INTO tickets (order_id, station_id)
         SELECT $1, unnest($2::smallint[])
         RETURNING id, station_id`,
        [orderId, stationIds],
      );
      const ticketByStation = new Map(
        tickets.rows.map((t) => [t.station_id, t.id]),
      );

      const created = [];
      for (const item of items) {
        const menuItem = byId.get(item.menuItemId);
        const { rows } = await client.query(
          `INSERT INTO order_items
             (order_id, menu_item_id, ticket_id, name_snapshot, unit_price, qty, note, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'SENT')
           RETURNING id, name_snapshot AS name, unit_price, qty, note, status`,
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

      await client.query("COMMIT");
      return reply.code(201).send({ orderId, items: created });
    } catch (e) {
      // Kết nối đứt thì ROLLBACK cũng lỗi: nuốt lỗi đó để giữ lỗi gốc,
      // và release(err) để pool huỷ client hỏng thay vì cho mượn lại
      await client.query("ROLLBACK").catch((rbErr: Error) => {
        releaseErr = rbErr;
      });
      throw e;
    } finally {
      client.release(releaseErr);
    }
  },
);

// 0.0.0.0: lắng nghe mọi interface của container, không chỉ loopback bên trong nó
// ponytail: chưa xử lý SIGTERM/đóng pool khi tắt, làm ở D22
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });
