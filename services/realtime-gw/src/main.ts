// realtime-gw: nghe Redis channel "events" → phát cho mọi trình duyệt qua WebSocket.
// Không giữ state: chạy 2-3 bản sau nginx vẫn đúng, vì bản nào cũng nghe cùng Redis.
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { createClient } from "redis";

const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(
    JSON.stringify({ time: new Date().toISOString(), msg, ...extra }),
  );

const server = http.createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", clients: wss.clients.size }));
    return;
  }
  res.writeHead(404).end();
});
const wss = new WebSocketServer({ server, path: "/ws" });

// Ping 25s/lần: giữ kết nối qua proxy (nginx cắt kết nối im lặng) và dọn client đã chết
const alive = new WeakSet<WebSocket>();
wss.on("connection", (ws) => {
  alive.add(ws);
  ws.on("pong", () => alive.add(ws));
});
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!alive.has(ws)) {
      ws.terminate();
      continue;
    }
    alive.delete(ws);
    ws.ping();
  }
}, 25_000);

const sub = createClient({
  url: process.env.REDIS_URL ?? "redis://redis:6379",
});
sub.on("error", (err) => log("redis error", { err: String(err) }));
await sub.connect();
await sub.subscribe("events", (message) => {
  for (const ws of wss.clients)
    if (ws.readyState === WebSocket.OPEN) ws.send(message);
});

server.listen(Number(process.env.PORT ?? 4000), "0.0.0.0", () =>
  log("realtime-gw ready", { port: Number(process.env.PORT ?? 4000) }),
);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    log("shutting down", { signal });
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.close(1001, "server restarting");
    server.close();
    await sub.quit().catch(() => {});
    process.exit(0);
  });
}
