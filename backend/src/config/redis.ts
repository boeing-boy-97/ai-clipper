import { createClient, type RedisClientType } from "redis";
import { env } from "./env.js";
import { logger } from "../utils/logger.js";

let client: RedisClientType | null = null;

/** Strip credentials from a Redis URL before writing to logs. */
export function safeRedisTarget(rawUrl: string): string {
  if (!rawUrl) return "disabled";
  try {
    const parsed = new URL(rawUrl);
    const port = parsed.port ? `:${parsed.port}` : "";
    const db = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
    return `${parsed.protocol}//${parsed.hostname}${port}${db}`;
  } catch {
    return "invalid-url";
  }
}

/** Optional: Redis is only a wake-up signal. Postgres (ac_jobs) is the source of truth. */
export async function getRedis(): Promise<RedisClientType | null> {
  if (!env.redisUrl) return null;
  if (client?.isOpen) return client;
  const target = safeRedisTarget(env.redisUrl);
  try {
    client = createClient({ url: env.redisUrl }) as RedisClientType;
    client.on("error", (e) => logger.warn({ target, err: e?.message ?? "redis error" }, "redis error"));
    await client.connect();
    logger.info({ target, channel: QUEUE_CHANNEL }, "redis queue publisher connected");
    return client;
  } catch (e) {
    logger.warn(
      { target, err: e instanceof Error ? e.message : "connect failed" },
      "redis unavailable; falling back to Postgres ac_jobs polling",
    );
    client = null;
    return null;
  }
}

export const QUEUE_CHANNEL = env.queueChannel;
