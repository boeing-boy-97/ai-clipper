// MOCKED — in-memory, data lost on container sleep
const store = new Map<string, string | number>();

export const redis = {
  get: async (k: string) => store.get(k) ?? null,
  set: async (k: string, v: string | number) => {
    store.set(k, v);
    return "OK";
  },
  del: async (k: string) => store.delete(k),
  incr: async (k: string) => {
    const n = (Number(store.get(k)) || 0) + 1;
    store.set(k, n);
    return n;
  },
  publish: async (_channel: string, _message: string) => 0,
};

export const QUEUE_CHANNEL = "ac:jobs:new";

/** Optional: Redis is only a wake-up signal. Postgres (ac_jobs) is the source of truth. */
export async function getRedis() {
  return redis;
}
