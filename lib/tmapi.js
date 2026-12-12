/** Thin client for the TMAPI 1688 API (https://tmapi.top/docs). */
export class TmapiError extends Error {
  constructor(message, { code = 502, status = 502 } = {}) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function createTmapi({ apiKey, baseUrl, cache, dailyLimit = 3000, fetchImpl = fetch }) {
  async function call(path, { params = {}, method = "GET", body } = {}) {
    if (!apiKey) throw new TmapiError("TMAPI_API_KEY is not configured", { status: 503 });

    // Daily credit guard: protects the TMAPI balance from bots / bugs.
    if (dailyLimit > 0) {
      const used = await cache.incrementDaily("tmapi");
      if (used > dailyLimit) {
        throw new TmapiError("Daily TMAPI request limit reached", { code: "DAILY_LIMIT", status: 503 });
      }
    }

    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
    }
    const url = `${baseUrl}${path}${query.size ? `?${query}` : ""}`;

    let json;
    try {
      const res = await fetchImpl(url, {
        method,
        headers: { apikey: apiKey, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000)
      });
      json = await res.json();
    } catch (err) {
      throw new TmapiError(`TMAPI request failed: ${err.message}`, { status: 502 });
    }

    if (json?.code !== 200) {
      throw new TmapiError(`TMAPI error ${json?.code}: ${json?.msg}`, { code: json?.code, status: 502 });
    }
    return json.data;
  }

  return { call };
}
