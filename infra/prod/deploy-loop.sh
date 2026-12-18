#!/bin/sh
# Pull-based CD: server tự hỏi registry mỗi INTERVAL giây. Image tag (vd :main) đổi digest → compose tạo lại container.
# Registry lỗi → --ignore-pull-failures: giữ nguyên bản đang chạy. Rollback: đổi TAG trong .env.prod về sha cũ.
until docker info >/dev/null 2>&1; do echo "chờ prod-server..."; sleep 2; done
while true; do
  docker compose pull --quiet --ignore-pull-failures
  docker compose up -d --no-build --remove-orphans --wait && echo "$(date -Iseconds) deploy OK (TAG=$(grep ^TAG .env | cut -d= -f2))"
  sleep "${INTERVAL:-30}"
done
