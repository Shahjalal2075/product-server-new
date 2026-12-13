import express from "express";
import cors from "cors";
import helmet from "helmet";
import crypto from "crypto";
import rateLimit from "express-rate-limit";
import { TmapiError } from "./lib/tmapi.js";
import {
  normalizeCategories, normalizeDetail, normalizeList, normalizeShipping
} from "./lib/normalize.js";

const HOUR = 60 * 60;
const TTL = {
  categories: 7 * 24 * HOUR,
  search: 6 * HOUR,
  categoryItems: 12 * HOUR,
  product: 6 * HOUR,
  related: 24 * HOUR,
  shipping: 7 * 24 * HOUR
};

const SORTS = ["default", "sales", "price_up", "price_down"];
const ITEM_ID_RE = /^\d{6,20}$/;
const CATEGORY_ID_RE = /^\d{1,12}$/;
const MAX_IMAGE_BASE64_LENGTH = 150000; // ~110 KB of image data (TMAPI accepts JPEG up to 100 KB)

const clampInt = (value, fallback, min, max) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
};
const money = (value) => {
  const n = parseFloat(value);
  return Number.isFinite(n) && n >= 0 ? String(n) : undefined;
};
const flag = (value) => (value === "true" || value === "1" || value === true ? "true" : undefined);

const safeEqual = (a, b) => {
  const hash = (v) => crypto.createHash("sha256").update(String(v)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
};

export function createApp({ tmapi, cache, config }) {
  const app = express();
  const isInternal = (req) =>
    Boolean(config.internalApiKey) && safeEqual(req.get("x-internal-key") || "", config.internalApiKey);

  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(helmet());
  app.use(
    cors({
      origin(origin, callback) {
        // No Origin header = non-browser client (curl, server-to-server)
        callback(null, !origin || config.allowedOrigins.includes(origin));
      }
    })
  );
  app.use(express.json({ limit: "400kb" }));

  const limiter = (limit, message, windowMs = 60 * 1000) =>
    rateLimit({
      windowMs,
      limit,
      standardHeaders: true,
      legacyHeaders: false,
      skip: (req) => req.path === "/health" || isInternal(req),
      message: { error: message }
    });
  app.use(limiter(config.requestsPerMinute, "Too many requests, please slow down."));
  const imageLimiter = limiter(8, "Too many image searches, please wait a minute.");

  // The CDN may keep these answers for a few minutes: fewer calls reach TMAPI.
  const edgeCache = (res) => res.set("Cache-Control", "public, max-age=60, s-maxage=300, stale-while-revalidate=3600");

  /** Parameters shared by search / category / image listings. */
  const listParams = (q) => ({
    page: clampInt(q.page, 1, 1, 100),
    page_size: clampInt(q.page_size, 20, 1, 20),
    sort: SORTS.includes(q.sort) ? q.sort : "default",
    price_start: money(q.price_start),
    price_end: money(q.price_end),
    free_shipping: flag(q.free_shipping),
    new_arrival: flag(q.new_arrival),
    support_dropshipping: flag(q.support_dropshipping),
    is_super_factory: flag(q.is_super_factory)
  });

  const cacheKey = (name, params) =>
    `tm1:${name}:${JSON.stringify(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined).sort()))}`;

  // ------------------------------------------------------------------- categories
  app.get("/api/categories", async (req, res) => {
    const parent = req.query.parent ? String(req.query.parent) : "";
    if (parent && !CATEGORY_ID_RE.test(parent)) return res.status(400).json({ error: "Invalid category id" });

    const data = await cache.remember(cacheKey("category", { parent }), TTL.categories, async () =>
      normalizeCategories(await tmapi.call("/1688/category/info", { params: { cat_id: parent || undefined } }))
    );
    edgeCache(res);
    res.json(data);
  });

  // ---------------------------------------------------------------------- search
  app.get("/api/search", limiter(config.searchesPerMinute, "Too many searches, please wait a minute."), async (req, res) => {
    const keyword = String(req.query.keyword || "").trim().slice(0, 100);
    const catId = req.query.cat_id ? String(req.query.cat_id) : "";
    if (!keyword && !catId) return res.status(400).json({ error: "keyword is required" });
    if (catId && !CATEGORY_ID_RE.test(catId)) return res.status(400).json({ error: "Invalid category id" });

    const params = { ...listParams(req.query), keyword: keyword || undefined, cat_id: catId || undefined };
    const data = await cache.remember(cacheKey("search", params), TTL.search, async () =>
      normalizeList(await tmapi.call("/1688/global/search/items", { params: { ...params, language: "en" } }))
    );
    edgeCache(res);
    res.json(data);
  });

  app.get("/api/categories/:id/items", limiter(config.searchesPerMinute, "Too many requests, please wait a minute."), async (req, res) => {
    if (!CATEGORY_ID_RE.test(req.params.id)) return res.status(400).json({ error: "Invalid category id" });

    const params = { ...listParams(req.query), cat_id: req.params.id };
    const data = await cache.remember(cacheKey("catitems", params), TTL.categoryItems, async () =>
      normalizeList(await tmapi.call("/1688/category/items/v2", { params: { ...params, language: "en" } }))
    );
    edgeCache(res);
    res.json(data);
  });

  // ----------------------------------------------------------------- image search
  app.post("/api/image-search", imageLimiter, async (req, res) => {
    const raw = String(req.body?.image_base64 || "").replace(/^data:image\/\w+;base64,/, "");
    if (!raw || raw.length > MAX_IMAGE_BASE64_LENGTH || !/^[A-Za-z0-9+/=\s]+$/.test(raw)) {
      return res.status(400).json({ error: "Please send a JPEG image smaller than 100 KB." });
    }

    const converted = await tmapi.call("/1688/tools/image/convert_url", {
      method: "POST",
      body: { img_base64: raw, search_api_endpoint: "/global/search/image/v2" }
    });
    if (!converted?.image_url) throw new TmapiError("Image conversion returned nothing");

    // The image search endpoint names its factory filters differently from keyword search.
    const { is_super_factory: _unused, ...shared } = listParams(req.body || {}); // eslint-disable-line no-unused-vars
    const params = {
      ...shared,
      is_factory: flag(req.body?.is_factory),
      verified_supplier: flag(req.body?.verified_supplier),
      img_url: converted.image_url,
      language: "en"
    };
    res.json(normalizeList(await tmapi.call("/1688/global/search/image/v2", { params })));
  });

  //--- changes-shahjalal "product" to "product1"
  // -------------------------------------------------------------------- products
  const loadProduct = (id) =>
    cache.remember(cacheKey("product1", { id }), TTL.product, async () =>
      normalizeDetail(await tmapi.call("/1688/item_detail", { params: { item_id: id, language: "en", optimize_title: "true" } }))
    );

  app.get("/api/products/:id", async (req, res) => {
    if (!ITEM_ID_RE.test(req.params.id)) return res.status(400).json({ error: "Invalid product id" });
    const product = await loadProduct(req.params.id);
    edgeCache(res);
    res.json(product);
  });

  app.get("/api/products/:id/related", async (req, res) => {
    if (!ITEM_ID_RE.test(req.params.id)) return res.status(400).json({ error: "Invalid product id" });
    const product = await loadProduct(req.params.id);
    if (!product.categoryId) return res.json({ items: [] });

    const params = { cat_id: product.categoryId, page: 1, page_size: 20, sort: "default" };
    const list = await cache.remember(cacheKey("related", params), TTL.related, async () =>
      normalizeList(await tmapi.call("/1688/category/items/v2", { params: { ...params, language: "en" } }))
    );
    edgeCache(res);
    res.json({ items: list.items.filter((item) => item.id !== product.id).slice(0, 12) });
  });

  // --------------------------------------------- internal: 1688 shipping (admin only)
  app.get("/api/internal/shipping", async (req, res) => {
    if (!isInternal(req)) return res.status(403).json({ error: "Forbidden" });
    const { item_id: itemId, province } = req.query;
    if (!ITEM_ID_RE.test(String(itemId)) || !province) return res.status(400).json({ error: "item_id and province are required" });

    const params = {
      item_id: itemId,
      province: String(province).slice(0, 40),
      total_quantity: clampInt(req.query.total_quantity, 1, 1, 1000000),
      total_weight: money(req.query.total_weight)
    };
    const data = await cache.remember(cacheKey("shipping", params), TTL.shipping, async () =>
      normalizeShipping(await tmapi.call("/1688/item/shipping", { params }))
    );
    res.json(data);
  });

  app.get("/health", (_req, res) => res.json({ ok: true }));

  app.use((_req, res) => res.status(404).json({ error: "Not found" }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err.type === "entity.too.large") return res.status(413).json({ error: "Image is too large" });
    if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON" });
    console.error(err.message);
    if (err instanceof TmapiError) {
      const limit = err.code === "DAILY_LIMIT";
      return res.status(err.status).json({
        error: limit ? "Search is busy right now. Please try again later." : "Product service is temporarily unavailable. Please try again.",
        code: limit ? "DAILY_LIMIT" : "UPSTREAM"
      });
    }
    res.status(500).json({ error: "Something went wrong" });
  });

  return app;
}
