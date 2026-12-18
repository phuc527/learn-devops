// kitchen-worker: nhận ticket từ queue của từng trạm bếp → đẩy lên màn hình bếp (Redis → realtime-gw).
// Queue durable + ack thủ công: worker chết giữa chừng thì ticket chưa ack được giao lại, không mất.
import amqp from "amqplib";
import { createClient } from "redis";

const STATIONS = ["hot", "cold", "bar"];
const KITCHEN_EXCHANGE = "kitchen";
let closing = false;

const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(
    JSON.stringify({ time: new Date().toISOString(), msg, ...extra }),
  );

const redis = createClient({
  url: process.env.REDIS_URL ?? "redis://redis:6379",
});
redis.on("error", (err) => log("redis error", { err: String(err) }));
await redis.connect();

const mq = await amqp.connect(
  process.env.AMQP_URL ?? "amqp://bep:bep_dev@rabbitmq",
);
mq.on("error", (err) => log("rabbitmq error", { err: String(err) }));
mq.on("close", () => {
  if (closing) return;
  log("rabbitmq connection closed");
  process.exit(1); // Docker restart policy dựng lại worker
});
const channel = await mq.createChannel();
await channel.assertExchange(KITCHEN_EXCHANGE, "topic", { durable: true });
// Mỗi worker giữ tối đa 10 ticket chưa ack: scale nhiều worker thì RabbitMQ chia đều
await channel.prefetch(10);

for (const station of STATIONS) {
  const queue = `station.${station}`;
  await channel.assertQueue(queue, { durable: true });
  await channel.bindQueue(queue, KITCHEN_EXCHANGE, queue);
  await channel.consume(queue, async (msg) => {
    if (!msg) return;
    try {
      const ticket = JSON.parse(msg.content.toString());
      await redis.publish(
        "events",
        JSON.stringify({ type: "ticket.new", ...ticket }),
      );
      channel.ack(msg); // ack SAU khi đã đẩy xong
      log("ticket forwarded", {
        station,
        table: ticket.table,
        ticketId: ticket.ticketId,
      });
    } catch (err) {
      // ponytail: thử lại 1 lần rồi bỏ; dead-letter queue là bản nâng cấp để giữ message lỗi lại xem
      log("ticket failed", { station, err: String(err) });
      channel.nack(msg, false, !msg.fields.redelivered);
    }
  });
}
log("kitchen-worker ready", { queues: STATIONS.map((s) => `station.${s}`) });

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    closing = true;
    log("shutting down", { signal });
    // Đóng channel: ticket đang giữ mà chưa ack sẽ quay về queue cho worker khác
    await channel.close().catch(() => {});
    await mq.close().catch(() => {});
    await redis.quit().catch(() => {});
    process.exit(0);
  });
}
