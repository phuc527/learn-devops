// BepOrder web — 1 file, không framework. Định tuyến theo pathname, mỗi lần chuyển trang là tải lại trang.
const $app = document.getElementById("app");
const STATION_LABEL = { hot: "Bếp nóng", cold: "Bếp lạnh", bar: "Quầy bar" };
const STATUS_LABEL = {
  SENT: "Đã gửi bếp",
  COOKING: "Đang nấu",
  READY: "Xong, chờ bưng",
  SERVED: "Đã phục vụ",
  CANCELLED: "Đã huỷ",
};

// Ghi chú của khách là input tự do → luôn escape trước khi chèn vào HTML
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const vnd = (n) => `${Number(n).toLocaleString("vi-VN")}đ`;
const minutesAgo = (iso) =>
  Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
const chip = (status) =>
  `<span class="chip ${status}">${STATUS_LABEL[status] ?? status}</span>`;

function setTitle(text) {
  document.getElementById("title").textContent = text;
  document.title = `${text} · BepOrder`;
}

function toast(message, kind = "") {
  const el = document.createElement("div");
  el.className = kind;
  el.textContent = message;
  document.getElementById("toast").append(el);
  setTimeout(() => el.remove(), 3500);
}

async function api(path, { method = "GET", body, headers = {} } = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body
        ? { "content-type": "application/json", ...headers }
        : headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error(
      "Mất kết nối mạng. Giỏ vẫn được giữ, kiểm tra wifi rồi bấm gửi lại.",
    );
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Lỗi ${res.status}`);
  return data;
}

// Bấm nút: khoá nút trong lúc gọi API (chống bấm 2 lần), lỗi thì báo toast
async function run(button, fn) {
  if (button) button.disabled = true;
  try {
    await fn();
  } catch (e) {
    toast(e.message, "error");
  } finally {
    if (button && button.isConnected) button.disabled = false;
  }
}

// ---------- Realtime: 1 WebSocket, tự nối lại; nối lại xong thì tải lại dữ liệu đã lỡ ----------
let onEvent = () => {};
function connectWs() {
  const live = document.getElementById("live");
  const ws = new WebSocket(
    `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`,
  );
  ws.onopen = () => {
    live.className = "live on";
    live.textContent = "● Realtime";
    onEvent({ type: "reconnect" });
  };
  ws.onmessage = (e) => onEvent(JSON.parse(e.data));
  ws.onclose = () => {
    live.className = "live";
    live.textContent = "Mất kết nối…";
    setTimeout(connectWs, 2000);
  };
}

// ---------- Trang chủ ----------
function homeView() {
  setTitle("Chọn màn hình");
  $app.innerHTML = `
    <div class="grid">
      <a class="btn primary" href="/waiter">Phục vụ</a>
      ${Object.entries(STATION_LABEL)
        .map(
          ([code, label]) =>
            `<a class="btn" href="/kitchen/${code}">${label}</a>`,
        )
        .join("")}
      <a class="btn" href="/cashier">Thu ngân</a>
    </div>
    <p class="muted">Khách vào bằng link QR do phục vụ mở bàn.</p>`;
}

// ---------- Khách: /t/:qrToken ----------
function customerView(token) {
  setTitle("Gọi món");
  // Giỏ + key gửi lưu localStorage: mất wifi / tải lại trang không mất giỏ, gửi lại dùng đúng key cũ
  const storeKey = `cart:${token}`;
  const saved = JSON.parse(localStorage.getItem(storeKey) || "{}");
  const cart = new Map(saved.cart || []); // menuItemId → { qty, note }
  let sendKey = saved.sendKey || null;
  const persist = () =>
    localStorage.setItem(
      storeKey,
      JSON.stringify({ cart: [...cart], sendKey }),
    );
  let menu = [];
  let table = "";
  let items = [];
  let closedMessage = "";

  $app.innerHTML = `<div id="order"></div><div id="status"></div>`;
  const $order = document.getElementById("order");
  const $status = document.getElementById("status");

  async function load() {
    try {
      const [m, s] = await Promise.all([
        api("/menu"),
        api(`/sessions/${encodeURIComponent(token)}/items`),
      ]);
      menu = m;
      table = s.table;
      items = s.items;
      // Món vừa báo hết → bỏ khỏi giỏ
      for (const id of cart.keys())
        if (!menu.some((x) => x.id === id)) cart.delete(id);
    } catch (e) {
      closedMessage = e.message;
    }
    drawOrder();
    drawStatus();
  }

  function drawOrder() {
    if (closedMessage) {
      $order.innerHTML = `<div class="card"><p class="error">${esc(closedMessage)}</p></div>`;
      return;
    }
    setTitle(`Bàn ${table} · Gọi món`);
    const groups = Object.entries(STATION_LABEL)
      .map(([code, label]) => {
        const list = menu.filter((m) => m.station === code);
        if (!list.length) return "";
        return `<h2>${label}</h2><div class="card">${list
          .map((m) => {
            const qty = cart.get(m.id)?.qty ?? 0;
            return `<div class="row">
              <span class="grow">${esc(m.name)}<br><span class="muted">${vnd(m.price)}</span></span>
              ${qty ? `<button data-act="dec" data-id="${m.id}" aria-label="Bớt ${esc(m.name)}">−</button><span class="qty">${qty}</span>` : ""}
              <button data-act="inc" data-id="${m.id}" aria-label="Thêm ${esc(m.name)}">+</button>
            </div>`;
          })
          .join("")}</div>`;
      })
      .join("");

    const cartRows = [...cart.entries()].map(([id, line]) => {
      const m = menu.find((x) => x.id === id);
      return `<div class="row">
        <span class="grow">${esc(m.name)} × ${line.qty}
          <input type="text" data-note="${id}" maxlength="200" placeholder="Ghi chú (ít cay, không hành…)" value="${esc(line.note)}" aria-label="Ghi chú cho ${esc(m.name)}">
        </span></div>`;
    });
    const total = [...cart.entries()].reduce(
      (sum, [id, line]) => sum + menu.find((x) => x.id === id).price * line.qty,
      0,
    );
    const count = [...cart.values()].reduce((sum, l) => sum + l.qty, 0);
    $order.innerHTML =
      (menu.length ? groups : `<p class="muted">Menu đang trống.</p>`) +
      (cart.size
        ? `<h2>Giỏ của bạn</h2><div class="card">${cartRows.join("")}</div>
           <div class="sticky-bottom"><button class="primary" style="width:100%" data-act="send">Gửi bếp ${count} món · ${vnd(total)}</button></div>`
        : "");
  }

  function drawStatus() {
    if (closedMessage || !items.length) {
      $status.innerHTML = "";
      return;
    }
    $status.innerHTML = `<h2>Món của bàn</h2><div class="card">${items
      .map(
        (i) => `<div class="row"><span class="grow">${esc(i.name)} × ${i.qty}
          ${i.note ? `<span class="note">${esc(i.note)}</span>` : ""}</span>${chip(i.status)}</div>`,
      )
      .join("")}</div>`;
  }

  // Sửa giỏ = đơn khác → bỏ key cũ
  const cartChanged = () => {
    sendKey = null;
    persist();
  };
  $app.oninput = (e) => {
    const id = Number(e.target.dataset.note);
    if (id && cart.has(id)) {
      cart.get(id).note = e.target.value;
      cartChanged();
    }
  };
  $app.onclick = (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const id = Number(btn.dataset.id);
    if (btn.dataset.act === "inc") {
      const line = cart.get(id) ?? { qty: 0, note: "" };
      cart.set(id, { ...line, qty: Math.min(line.qty + 1, 50) });
      cartChanged();
      drawOrder();
    } else if (btn.dataset.act === "dec") {
      const line = cart.get(id);
      if (line.qty <= 1) cart.delete(id);
      else cart.set(id, { ...line, qty: line.qty - 1 });
      cartChanged();
      drawOrder();
    } else if (btn.dataset.act === "send") {
      if (!sendKey) {
        sendKey = crypto.randomUUID();
        persist();
      }
      run(btn, async () => {
        await api("/orders", {
          method: "POST",
          headers: { "idempotency-key": sendKey },
          body: {
            qrToken: token,
            items: [...cart.entries()].map(([menuItemId, l]) => ({
              menuItemId,
              qty: l.qty,
              ...(l.note.trim() ? { note: l.note.trim() } : {}),
            })),
          },
        });
        cart.clear();
        cartChanged();
        toast("Đã gửi bếp");
        await load();
      });
    }
  };

  onEvent = (e) => {
    if (e.type === "order.paid" && e.table === table) {
      closedMessage = "Bàn đã thanh toán. Cảm ơn quý khách!";
      cart.clear();
      drawOrder();
      drawStatus();
    } else if (e.type === "menu.updated" || e.type === "reconnect") load();
    else if (e.table === table) load();
  };
  load();
}

// ---------- Phục vụ: /waiter ----------
function waiterView() {
  setTitle("Phục vụ");
  async function load() {
    try {
      const [tables, ready] = await Promise.all([
        api("/tables"),
        api("/items?status=READY"),
      ]);
      $app.innerHTML = `
        <h2>Món chờ bưng (${ready.length})</h2>
        <div class="card">${
          ready.length
            ? ready
                .map(
                  (
                    i,
                  ) => `<div class="row"><span class="grow"><b>Bàn ${esc(i.table)}</b> · ${esc(i.name)} × ${i.qty}
                  ${i.note ? `<span class="note">${esc(i.note)}</span>` : ""}</span>
                  <button class="primary" data-act="serve" data-id="${i.id}">Đã bưng</button></div>`,
                )
                .join("")
            : `<p class="muted">Chưa có món nào xong.</p>`
        }</div>
        <h2>Bàn</h2>
        <div class="grid">${tables
          .map((t) =>
            t.qrToken
              ? `<div class="card"><b>${esc(t.code)}</b> · có khách<br>
                 <a class="btn" href="/t/${esc(t.qrToken)}" target="_blank" rel="noopener">Trang gọi món (QR)</a></div>`
              : `<div class="card"><b>${esc(t.code)}</b> · trống · ${t.seats} ghế<br>
                 <button data-act="open" data-code="${esc(t.code)}">Mở bàn</button></div>`,
          )
          .join("")}</div>`;
    } catch (e) {
      $app.innerHTML = `<p class="error">${esc(e.message)}</p>`;
    }
  }
  $app.onclick = (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    if (btn.dataset.act === "serve")
      run(btn, () =>
        api(`/items/${btn.dataset.id}`, {
          method: "PATCH",
          body: { action: "serve" },
        }),
      );
    if (btn.dataset.act === "open")
      run(btn, async () => {
        await api(`/tables/${btn.dataset.code}/sessions`, { method: "POST" });
        toast(`Đã mở bàn ${btn.dataset.code}`);
        await load();
      });
  };
  onEvent = () => load();
  load();
}

// ---------- Bếp: /kitchen/:station ----------
function kitchenView(station) {
  if (!STATION_LABEL[station]) return notFound();
  setTitle(STATION_LABEL[station]);
  async function load() {
    try {
      const [items, menu] = await Promise.all([
        api(`/stations/${station}/items`),
        api("/menu?all=true"),
      ]);
      const tickets = new Map();
      for (const i of items) {
        if (!tickets.has(i.ticketId)) tickets.set(i.ticketId, []);
        tickets.get(i.ticketId).push(i);
      }
      $app.innerHTML = `
        <h2>Ticket đang chờ (${tickets.size})</h2>
        ${
          tickets.size
            ? [...tickets.values()]
                .map(
                  (list) => `<div class="card">
                  <b>Bàn ${esc(list[0].table)}</b> <span class="muted">· ${minutesAgo(list[0].sentAt)} phút trước</span>
                  ${list
                    .map(
                      (
                        i,
                      ) => `<div class="row"><span class="grow">${esc(i.name)} × ${i.qty}
                      ${i.note ? `<span class="note">${esc(i.note)}</span>` : ""}</span>${chip(i.status)}
                      ${
                        i.status === "SENT"
                          ? `<button data-act="start" data-id="${i.id}">Bắt đầu</button>`
                          : `<button class="primary" data-act="bump" data-id="${i.id}">Xong</button>`
                      }</div>`,
                    )
                    .join("")}</div>`,
                )
                .join("")
            : `<p class="muted">Không có ticket nào. Bếp đang rảnh.</p>`
        }
        <details class="card"><summary>Báo hết món</summary>
        ${menu
          .filter((m) => m.station === station)
          .map(
            (m) => `<div class="row"><span class="grow">${esc(m.name)}</span>
            <button class="${m.available ? "danger" : ""}" data-act="toggle" data-id="${m.id}" data-available="${m.available}">
              ${m.available ? "Báo hết" : "Bán lại"}</button></div>`,
          )
          .join("")}</details>`;
    } catch (e) {
      $app.innerHTML = `<p class="error">${esc(e.message)}</p>`;
    }
  }
  $app.onclick = (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const { act, id } = btn.dataset;
    if (act === "toggle")
      run(btn, () =>
        api(`/menu-items/${id}`, {
          method: "PATCH",
          body: { isAvailable: btn.dataset.available !== "true" },
        }),
      );
    else
      run(btn, () =>
        api(`/items/${id}`, { method: "PATCH", body: { action: act } }),
      );
  };
  onEvent = (e) => {
    if (e.type === "ticket.new" && e.station === station)
      toast(`Ticket mới: bàn ${e.table}`);
    if (
      e.type === "reconnect" ||
      e.type === "menu.updated" ||
      e.station === station
    )
      load();
  };
  setInterval(load, 60000); // cập nhật "x phút trước"
  load();
}

// ---------- Thu ngân: /cashier ----------
function cashierView() {
  setTitle("Thu ngân");
  let selected = new URLSearchParams(location.search).get("table");
  async function load() {
    try {
      const tables = (await api("/tables")).filter((t) => t.qrToken);
      if (selected && !tables.some((t) => t.code === selected)) selected = null;
      const bill = selected ? await api(`/tables/${selected}/bill`) : null;
      $app.innerHTML = `
        <h2>Bàn có khách</h2>
        <div class="grid">${
          tables.length
            ? tables
                .map(
                  (t) =>
                    `<button class="${t.code === selected ? "primary" : ""}" data-act="select" data-code="${esc(t.code)}">${esc(t.code)}</button>`,
                )
                .join("")
            : `<p class="muted">Không có bàn nào đang mở.</p>`
        }</div>
        ${bill ? billHtml(bill) : ""}`;
    } catch (e) {
      $app.innerHTML = `<p class="error">${esc(e.message)}</p>`;
    }
  }
  const billHtml = (b) => `
    <h2>Hoá đơn bàn ${esc(b.table)}</h2>
    <div class="card">
      ${
        b.lines.length
          ? b.lines
              .map(
                (
                  l,
                ) => `<div class="row"><span class="grow">${esc(l.name)} × ${l.qty}
                ${l.pending ? '<span class="note">chưa bưng</span>' : ""}</span>${vnd(l.unitPrice * l.qty)}</div>`,
              )
              .join("")
          : `<p class="muted">Bàn chưa gọi món.</p>`
      }
      <div class="row"><span class="grow">Tạm tính</span>${vnd(b.subtotal)}</div>
      <div class="row"><span class="grow">Phí phục vụ 5%</span>${vnd(b.serviceCharge)}</div>
      <div class="row"><span class="grow">VAT 8%</span>${vnd(b.vat)}</div>
      <div class="row total"><span class="grow">Tổng</span>${vnd(b.total)}</div>
      ${b.pending ? '<p class="error">Còn món chưa bưng ra bàn, chưa thể thanh toán.</p>' : ""}
      <label for="method">Hình thức</label>
      <select id="method"><option value="CASH">Tiền mặt</option><option value="CARD">Thẻ</option><option value="QR">Chuyển khoản QR</option></select>
      <p><button class="primary" style="width:100%" data-act="pay" ${b.pending ? "disabled" : ""}>Thu ${vnd(b.total)}</button></p>
    </div>`;
  $app.onclick = (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    if (btn.dataset.act === "select") {
      selected = btn.dataset.code;
      load();
    }
    if (btn.dataset.act === "pay")
      run(btn, async () => {
        const res = await api(`/tables/${selected}/pay`, {
          method: "POST",
          body: { method: document.getElementById("method").value },
        });
        toast(`Đã thu ${vnd(res.total)} bàn ${res.table}`);
        selected = null;
        await load();
      });
  };
  onEvent = () => load();
  load();
}

function notFound() {
  setTitle("Không tìm thấy");
  $app.innerHTML = `<p>Trang không tồn tại. <a href="/">Về trang chủ</a></p>`;
}

// ---------- Router ----------
const [, first, second] = location.pathname.split("/");
if (!first) homeView();
else if (first === "t" && second) customerView(decodeURIComponent(second));
else if (first === "waiter") waiterView();
else if (first === "kitchen") kitchenView(second);
else if (first === "cashier") cashierView();
else notFound();
connectWs();
