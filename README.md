# BepOrder

Đặt món tại bàn qua QR → bếp theo trạm → phục vụ → thu ngân. Project học DevOps, chạy toàn bộ bằng Docker.
Lộ trình 1 ngày: [../ROADMAP.md](../ROADMAP.md) · Thiết kế: [docs/architecture.md](docs/architecture.md)

## Chạy (dev)
```bash
docker compose up -d --build --wait        # 7 service, mở http://localhost:8080
docker compose --profile monitoring up -d  # + Prometheus :9090, Grafana :3001
```
Màn hình: `/waiter` (mở bàn, lấy link QR) · `/t/<qrToken>` (khách) · `/kitchen/hot|cold|bar` · `/cashier`.

## Test
```bash
MSYS_NO_PATHCONV=1 docker run --rm --network bep-order_default \
  -v "$(pwd -W)/tests:/tests:ro" node:22-alpine node /tests/e2e.mjs
```

## CI/CD & deploy
- Push `main` → GitHub Actions build + E2E + đẩy image lên `ghcr.io/phuc527/learn-devops/*`.
- Server giả lập: `cp infra/prod/.env.prod.example infra/prod/.env.prod` → `docker compose -f infra/prod/compose.server.yml up -d` → http://localhost:8090. Deployer tự kéo image mới mỗi 30s; rollback = đổi `TAG`.

## API chính (qua `/api`)
| Method | Path | Ai dùng |
|---|---|---|
| GET | `/menu` (`?all=true`) | khách / bếp |
| PATCH | `/menu-items/:id` `{isAvailable}` | bếp báo hết món |
| GET / POST | `/tables`, `/tables/:code/sessions` | phục vụ mở bàn |
| GET | `/sessions/:qrToken/items` | khách xem món |
| POST | `/orders` + header `Idempotency-Key` | khách gửi bếp |
| PATCH | `/items/:id` `{action: start\|bump\|serve\|cancel}` | bếp / phục vụ |
| GET | `/stations/:code/items`, `/items?status=READY` | bếp / phục vụ |
| GET / POST | `/tables/:code/bill`, `/tables/:code/pay` | thu ngân |
| GET | `/healthz`, `/readyz`, `/metrics` | Docker, Prometheus |
