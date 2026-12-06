import { createClient, type RedisClientType } from "redis";
import { env } from "./env.js";
import { logger } from "../utils/logger.js";

let client: RedisClientType | null = null;

/** Optional: Redis is only a wake-up signal. Postgres (ac_jobs) is the source of truth. */
export async function getRedis(): Promise<RedisClientType | null> {
  if (!env.redisUrl) return null;
  if (client?.isOpen) return client;
  try {
    client = createClient({ url: env.redisUrl }) as RedisClientType;
    client.on("error", (e) => logger.warn({ err: String(e) }, "redis error"));
    await client.connect();
    return client;
  } catch (e) {
    logger.warn({ err: String(e) }, "redis unavailable; falling back to DB polling");
    client = null;
    return null;
  }
}

export const QUEUE_CHANNEL = "ac:jobs:new";
