// E2E core flow qua nginx (web) — chạy trong network của compose:
//   docker run --rm --network bep-order_default -v "$PWD/tests:/tests:ro" node:22-alpine node /tests/e2e.mjs
const BASE = process.env.BASE ?? "http://web:8080";
const MANAGER_PIN = process.env.MANAGER_PIN ?? "1234";

const ok = (cond, msg) => {
  if (!cond) {
    console.error(`✗ ${msg}`);
    process.exit(1);
  }
  console.log(`✓ ${msg}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, body, headers = {}) {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: body
      ? { "content-type": "application/json", ...headers }
      : headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

// Nghe realtime như màn hình bếp
const events = [];
const ws = new WebSocket(BASE.replace(/^http/, "ws") + "/ws");
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
ws.onmessage = (e) => events.push(JSON.parse(e.data));
async function waitEvent(pred, label) {
  for (let t = 0; t < 100; t++) {
    if (events.some(pred)) return ok(true, label);
    await sleep(100);
  }
  ok(false, label);
}

// 1. Phục vụ mở 1 bàn trống
const free = (await api("GET", "/tables")).data.find((t) => !t.qrToken);
ok(free, `có bàn trống (${free?.code})`);
const table = free.code;
const open = await api("POST", `/tables/${table}/sessions`);
ok(open.status === 201, "mở bàn → 201");
ok(
  (await api("POST", `/tables/${table}/sessions`)).status === 409,
  "mở lại bàn đang có khách → 409",
);
const qrToken = open.data.qrToken;

const menu = (await api("GET", "/menu?all=true")).data;
const id = (name) => menu.find((m) => m.name === name).id;

// 2. Khách gửi món — mất wifi lúc phản hồi về: gửi lại CÙNG key → không tạo món trùng
const body = {
  qrToken,
  items: [
    { menuItemId: id("Phở bò tái"), qty: 2, note: "ít hành" },
    { menuItemId: id("Trà đá"), qty: 1 },
  ],
};
const key = { "idempotency-key": crypto.randomUUID() };
const order = await api("POST", "/orders", body, key);
ok(order.status === 201, "gửi bếp → 201");
const retry = await api("POST", "/orders", body, key);
ok(
  retry.status === 201 && retry.data.items[0].id === order.data.items[0].id,
  "gửi lại cùng key (mất wifi) → trả kết quả cũ",
);
const mine = await api("GET", `/sessions/${qrToken}/items`);
ok(mine.data.items.length === 2, "bếp chỉ nhận 2 món, không bị nhân đôi");
ok(
  mine.data.items.find((i) => i.name === "Phở bò tái").note === "ít hành",
  "ghi chú tiếng Việt giữ nguyên",
);

// 3. Ticket đi qua RabbitMQ → kitchen-worker → Redis → realtime-gw → WebSocket
await waitEvent(
  (e) => e.type === "ticket.new" && e.table === table && e.station === "hot",
  "bếp nóng nhận ticket realtime",
);
await waitEvent(
  (e) => e.type === "ticket.new" && e.table === table && e.station === "bar",
  "quầy bar nhận ticket realtime",
);

const pho = order.data.items.find((i) => i.name === "Phở bò tái");
const tra = order.data.items.find((i) => i.name === "Trà đá");
const act = (item, action, extra = {}) =>
  api("PATCH", `/items/${item.id}`, { action, ...extra });

// 4. State machine
ok((await act(pho, "serve")).status === 409, "bưng món chưa nấu → 409");
ok((await act(pho, "start")).status === 200, "bếp bắt đầu nấu phở");
ok((await act(pho, "bump")).status === 200, "bếp xong phở");
await waitEvent(
  (e) => e.type === "item.updated" && e.id === pho.id && e.status === "READY",
  "phục vụ thấy phở READY realtime",
);
ok(
  (await api("POST", `/tables/${table}/pay`, { method: "CASH" })).status ===
    409,
  "thanh toán khi còn món chưa bưng → 409",
);
ok((await act(pho, "serve")).status === 200, "phục vụ bưng phở");
for (const a of ["start", "bump", "serve"]) await act(tra, a);

// 5. Huỷ món đang nấu cần PIN quản lý
const nem = (
  await api("POST", "/orders", {
    qrToken,
    items: [{ menuItemId: id("Nem rán"), qty: 1 }],
  })
).data.items[0];
await act(nem, "start");
ok(
  (await act(nem, "cancel", { reason: "khách đổi ý" })).status === 409,
  "huỷ món đang nấu không PIN → 409",
);
ok(
  (await act(nem, "cancel", { reason: "khách đổi ý", pin: MANAGER_PIN }))
    .status === 200,
  "huỷ với PIN quản lý → 200",
);

// 6. Hết món
const bun = id("Bún bò Huế");
await api("PATCH", `/menu-items/${bun}`, { isAvailable: false });
ok(
  (
    await api("POST", "/orders", {
      qrToken,
      items: [{ menuItemId: bun, qty: 1 }],
    })
  ).status === 409,
  "đặt món đã hết → 409",
);
await api("PATCH", `/menu-items/${bun}`, { isAvailable: true });

// 7. Thu ngân: 2×55.000 + 5.000 = 115.000; phí 5% = 5.750; VAT 8% × 120.750 = 9.660 → 130.410
const bill = (await api("GET", `/tables/${table}/bill`)).data;
ok(
  bill.subtotal === 115000 &&
    bill.serviceCharge === 5750 &&
    bill.vat === 9660 &&
    bill.total === 130410,
  `bill đúng (${bill.total}đ, món huỷ không tính)`,
);
const paid = await api("POST", `/tables/${table}/pay`, { method: "CASH" });
ok(paid.status === 200, "thanh toán → 200");
ok(
  (await api("POST", "/orders", body)).status === 404,
  "QR cũ sau khi thanh toán → 404",
);
ok(
  !(await api("GET", "/tables")).data.find((t) => t.code === table).qrToken,
  "bàn trống trở lại",
);

ws.close();
console.log("E2E PASS");
