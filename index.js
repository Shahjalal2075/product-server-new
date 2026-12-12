import dotenv from "dotenv";
import { createApp } from "./app.js";
import { createCache } from "./lib/cache.js";
import { createTmapi } from "./lib/tmapi.js";

dotenv.config();

const list = (value, fallback) => (value ? value.split(",").map((s) => s.trim()).filter(Boolean) : fallback);

const config = {
  allowedOrigins: list(process.env.ALLOWED_ORIGINS, [
    "https://takefromchina.com",
    "https://www.takefromchina.com",
    "http://localhost:5173",
    "http://localhost:5174"
  ]),
  internalApiKey: process.env.INTERNAL_API_KEY || "",
  requestsPerMinute: Number(process.env.REQUESTS_PER_MINUTE) || 240,
  searchesPerMinute: Number(process.env.SEARCHES_PER_MINUTE) || 60
};

const cache = createCache({
  redisUrl: process.env.UPSTASH_REDIS_REST_URL,
  redisToken: process.env.UPSTASH_REDIS_REST_TOKEN
});

// Docs use http://api.tmapi.top; set TMAPI_BASE_URL=https://api.tmapi.top if https is available for your plan.
const tmapi = createTmapi({
  apiKey: process.env.TMAPI_API_KEY,
  baseUrl: (process.env.TMAPI_BASE_URL || "http://api.tmapi.top").replace(/\/+$/, ""),
  cache,
  dailyLimit: Number(process.env.TMAPI_DAILY_LIMIT ?? 3000)
});

const app = createApp({ tmapi, cache, config });

if (!process.env.VERCEL) {
  const port = process.env.PORT || 5001;
  app.listen(port, () => console.log(`Product server running on port ${port}`));
}

/* ---------------- Vercel handler ---------------- */
export default function handler(req, res) {
  return app(req, res);
}
