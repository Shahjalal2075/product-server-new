/**
 * Cache that saves TMAPI credits:
 *  - fresh data is served without calling TMAPI
 *  - the same request made by many visitors at once is sent only once
 *  - if TMAPI fails (or the daily credit limit is reached) old data is served instead of an error
 * Uses Upstash Redis when configured, otherwise memory (fine for local work / single instance).
 */
const STALE_KEEP_SECONDS = 14 * 24 * 60 * 60;

export function createCache({ redisUrl = "", redisToken = "", fetchImpl = fetch, now = Date.now } = {}) {
  const memory = new Map();
  const inflight = new Map();
  const useRedis = Boolean(redisUrl && redisToken);

  async function redis(command) {
    const res = await fetchImpl(redisUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${redisToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) throw new Error(`redis ${res.status}`);
    return (await res.json()).result;
  }

  async function read(key) {
    try {
      if (useRedis) {
        const raw = await redis(["GET", key]);
        return raw ? JSON.parse(raw) : null;
      }
    } catch (err) {
      console.error("cache read failed:", err.message);
    }
    const hit = memory.get(key);
    return hit && hit.expires > now() ? hit.entry : null;
  }

  async function write(key, value) {
    const entry = { v: value, at: now() };
    try {
      if (useRedis) {
        await redis(["SET", key, JSON.stringify(entry), "EX", STALE_KEEP_SECONDS]);
        return;
      }
    } catch (err) {
      console.error("cache write failed:", err.message);
    }
    memory.set(key, { entry, expires: now() + STALE_KEEP_SECONDS * 1000 });
  }

  /** Counts something per day (used for the TMAPI credit guard). Returns the new count. */
  async function incrementDaily(name) {
    const key = `count:${name}:${new Date(now()).toISOString().slice(0, 10)}`;
    try {
      if (useRedis) {
        const count = await redis(["INCR", key]);
        if (count === 1) await redis(["EXPIRE", key, 3 * 24 * 60 * 60]);
        return count;
      }
    } catch (err) {
      console.error("counter failed:", err.message);
    }
    const hit = memory.get(key);
    const count = (hit?.entry || 0) + 1;
    memory.set(key, { entry: count, expires: now() + 3 * 24 * 60 * 60 * 1000 });
    return count;
  }

  /**
   * remember(key, freshSeconds, loader): fresh cache -> return it; otherwise load once,
   * store it, and fall back to stale data if loading fails.
   */
  async function remember(key, freshSeconds, loader) {
    const hit = await read(key);
    if (hit && now() - hit.at < freshSeconds * 1000) return hit.v;

    if (inflight.has(key)) return inflight.get(key);

    const task = (async () => {
      try {
        const value = await loader();
        await write(key, value);
        return value;
      } catch (err) {
        if (hit) {
          console.error(`serving stale data for ${key}:`, err.message);
          return hit.v;
        }
        throw err;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, task);
    return task;
  }

  return { remember, incrementDaily, read, write };
}
