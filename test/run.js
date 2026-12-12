import assert from "assert";
import http from "http";
import fs from "fs";
import { createApp } from "../app.js";
import { createCache } from "../lib/cache.js";
import { createTmapi } from "../lib/tmapi.js";

const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
const calls = [];
let failEverything = false;

// ---------------- mock TMAPI (serves the real sample responses) ----------------
const mock = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const send = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  calls.push({ path: url.pathname, params: Object.fromEntries(url.searchParams), key: req.headers.apikey, method: req.method });
  if (req.headers.apikey !== "test-key") return send({ code: 401, msg: "bad key" });
  if (failEverything) return send({ code: 503, msg: "down" });
  if (url.searchParams.get("keyword") === "boom") return send({ code: 439, msg: "rate limited" });
  const map = {
    "/1688/global/search/items": "global_search_items",
    "/1688/category/info": "category_info",
    "/1688/category/items/v2": "category_items_v2",
    "/1688/item_detail": "item_detail",
    "/1688/tools/image/convert_url": "image_convert",
    "/1688/global/search/image/v2": "global_search_image_v2",
    "/1688/item/shipping": "shipping"
  };
  const name = map[url.pathname];
  if (!name) return send({ code: 404, msg: "unknown" });
  const body = fixture(name);
  if (name === "category_items_v2") body.data.items[0].item_id = 859086919394; // the product itself (related must drop it)
  send(body);
});
await new Promise((r) => mock.listen(0, r));
const mockUrl = `http://localhost:${mock.address().port}`;

let clock = Date.now();
const build = (overrides = {}) => {
  const cache = createCache({ now: () => clock });
  const tmapi = createTmapi({ apiKey: "test-key", baseUrl: mockUrl, cache, dailyLimit: overrides.dailyLimit ?? 1000 });
  const app = createApp({ tmapi, cache, config: { allowedOrigins: ["https://takefromchina.com"], internalApiKey: "internal-secret", requestsPerMinute: 10000, searchesPerMinute: 10000 } });
  return new Promise((resolve) => { const server = app.listen(0, () => resolve({ server, base: `http://localhost:${server.address().port}` })); });
};

let passed = 0; const failed = [];
const check = (name, cond) => (cond ? passed++ : failed.push(name));
const get = async (base, path, headers = {}) => { const r = await fetch(base + path, { headers }); let j = null; try { j = await r.json(); } catch { /* empty */ } return { s: r.status, j, h: r.headers }; };
const upstream = (path) => calls.filter((c) => c.path === path).length;

{
  const { server, base } = await build();

  // ---- product detail normalisation
  let r = await get(base, "/api/products/859086919394");
  const p = r.j;
  check("detail ok", r.s === 200 && p.id === "859086919394");
  check("detail asks TMAPI in English", calls.at(-1).params.language === "en" && calls.at(-1).params.item_id === "859086919394");
  check("api key sent in header", calls.at(-1).key === "test-key");
  check("CNY price range", p.currency === "CNY" && p.priceCny.min === 25.9 && p.priceCny.max === 29.89);
  check("tiers sorted", p.tiers.length === 3 && p.tiers[0].begin === 1 && p.tiers[2].price === 25.9);
  check("moq", p.moq === 1);
  check("options (colour, size)", p.options.length === 2 && p.options[0].values.length === 3 && p.options[0].values[0].image.startsWith("https://"));
  check("skus with weight (kg)", p.skus.length > 5 && p.skus[0].weightKg === 0.12 && p.skus[0].id === "5674557541674" && p.skus[0].priceCny === 29.89);
  check("sku option ids", p.skus[0].propIds === "0:1;1:2");
  check("option label is readable (values only, joined)", !p.skus[0].label.includes(":") && !p.skus[0].label.includes(";") && p.skus[0].label.includes(" / "));
  check("specifications parsed", p.props.length > 3 && p.props[0].name && p.props[0].value);
  check("images + video", p.images.length >= 2 && p.video.startsWith("https://"));
  check("sold (90 days)", p.sold === 175);
  check("sold-out flag kept", p.isSoldOut === false);
  check("bad product id rejected", (await get(base, "/api/products/abc")).s === 400);

  // ---- caching
  const before = upstream("/1688/item_detail");
  await get(base, "/api/products/859086919394");
  check("second request served from cache (no TMAPI credit)", upstream("/1688/item_detail") === before);
  check("CDN cache header", r.h.get("cache-control").includes("s-maxage"));

  // ---- single flight
  const sf = upstream("/1688/global/search/items");
  await Promise.all([1, 2, 3, 4, 5].map(() => get(base, "/api/search?keyword=bag")));
  check("5 simultaneous identical searches = 1 TMAPI call", upstream("/1688/global/search/items") === sf + 1);

  // ---- search
  r = await get(base, "/api/search?keyword=bag&sort=price_up&price_start=2&free_shipping=true&page=2&page_size=500");
  const sp = calls.filter((c) => c.path === "/1688/global/search/items").at(-1).params;
  check("search params passed", sp.keyword === "bag" && sp.sort === "price_up" && sp.price_start === "2" && sp.free_shipping === "true" && sp.page === "2" && sp.language === "en");
  check("page_size capped at 20", sp.page_size === "20");
  check("search items normalised", r.j.items[0].id === "850588705676" && r.j.items[0].priceCny.min === 35 && r.j.items[0].rating === 5 && r.j.items[0].moq === 1 && r.j.items[0].sold === 2880 && r.j.hasNext === true);
  check("english title + original kept", r.j.items[0].title.startsWith("Cross Border") && r.j.items[0].titleOrigin.includes("跨境"));
  r = await get(base, "/api/search?keyword=bagx&sort=hacker");
  check("unknown sort falls back to default", calls.filter((c) => c.path === "/1688/global/search/items").at(-1).params.sort === "default");
  check("keyword required", (await get(base, "/api/search")).s === 400);
  check("category search allowed without keyword", (await get(base, "/api/search?cat_id=1031922")).s === 200);
  r = await get(base, "/api/search?keyword=boom");
  check("TMAPI error hidden from visitors", r.s === 502 && !JSON.stringify(r.j).includes("rate limited") && r.j.code === "UPSTREAM");

  // ---- categories
  r = await get(base, "/api/categories");
  check("categories use English names", r.s === 200 && r.j.categories.length > 3 && r.j.categories[0].name === "Children's Anklets / Foot Jewelry");
  check("categories cached for days", (await get(base, "/api/categories"), upstream("/1688/category/info") === 1));
  check("bad category id", (await get(base, "/api/categories?parent=x")).s === 400);
  r = await get(base, "/api/categories/1031922/items?sort=sales");
  const cp = calls.filter((c) => c.path === "/1688/category/items/v2").at(-1).params;
  check("category items in English", r.s === 200 && cp.language === "en" && cp.cat_id === "1031922" && cp.sort === "sales");
  check("category item: sold '100000+' parsed, no rating => null", r.j.items[0].sold === 100000 && r.j.items[0].rating === null);

  // ---- related
  r = await get(base, "/api/products/859086919394/related");
  check("related products from same category, product itself removed", r.s === 200 && r.j.items.length > 0 && r.j.items.every((i) => i.id !== "859086919394") && calls.filter((c) => c.path === "/1688/category/items/v2").at(-1).params.cat_id === "1037924");

  // ---- image search
  const jpeg = Buffer.alloc(30000, 7).toString("base64");
  r = await fetch(base + "/api/image-search", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ image_base64: `data:image/jpeg;base64,${jpeg}`, sort: "sales" }) });
  const ij = await r.json();
  const conv = calls.filter((c) => c.path === "/1688/tools/image/convert_url").at(-1);
  check("image search: converts then searches", r.status === 200 && ij.items.length > 0 && conv.method === "POST");
  check("image search passes factory filter under its own name", calls.filter((c) => c.path === "/1688/global/search/image/v2").at(-1).params.is_super_factory === undefined);
  check("image search uses converted image path + english", calls.filter((c) => c.path === "/1688/global/search/image/v2").at(-1).params.img_url === "/search/imgextra/1692942898123_q7ftzxs9.jpg");
  r = await fetch(base + "/api/image-search", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ image_base64: "A".repeat(160000) }) });
  check("oversized image rejected", r.status === 400 || r.status === 413);
  r = await fetch(base + "/api/image-search", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ image_base64: "<script>" }) });
  check("non-image data rejected", r.status === 400);

  // ---- internal shipping
  check("shipping needs internal key", (await get(base, "/api/internal/shipping?item_id=859086919394&province=Guangdong")).s === 403);
  r = await get(base, "/api/internal/shipping?item_id=859086919394&province=Guangdong&total_quantity=10&total_weight=1.2", { "x-internal-key": "internal-secret" });
  check("shipping fee returned (CNY)", r.s === 200 && r.j.totalFeeCny === 16 && r.j.unit === "kg");
  check("shipping params passed", calls.filter((c) => c.path === "/1688/item/shipping").at(-1).params.total_weight === "1.2");
  check("shipping requires province", (await get(base, "/api/internal/shipping?item_id=859086919394", { "x-internal-key": "internal-secret" })).s === 400);

  // ---- security
  r = await get(base, "/health", { Origin: "https://evil.com" });
  check("evil origin gets no CORS header", !r.h.get("access-control-allow-origin"));
  check("unknown route 404", (await get(base, "/nope")).s === 404);
  check("old AliExpress routes gone", (await get(base, "/auth/aliexpress")).s === 404);
  server.close();
}

{ // stale data when TMAPI is down
  const { server, base } = await build();
  await get(base, "/api/search?keyword=stale");
  clock += 7 * 60 * 60 * 1000; // 7 hours later: search cache (6h) is no longer fresh
  failEverything = true;
  const r = await get(base, "/api/search?keyword=stale");
  check("TMAPI down: old results are still shown", r.s === 200 && r.j.items.length > 0);
  const miss = await get(base, "/api/search?keyword=never-seen");
  check("TMAPI down and nothing cached: friendly error", miss.s === 502);
  failEverything = false;
  server.close();
}

{ // daily credit guard
  const { server, base } = await build({ dailyLimit: 3 });
  const codes = [];
  for (const k of ["a1", "a2", "a3", "a4", "a5"]) codes.push((await get(base, `/api/search?keyword=${k}`)).s);
  check("daily limit stops TMAPI calls", codes.slice(0, 3).every((c) => c === 200) && codes[3] === 503 && codes[4] === 503);
  const cached = await get(base, "/api/search?keyword=a1");
  check("cached pages still work after the limit", cached.s === 200);
  const limited = await get(base, "/api/search?keyword=a9");
  check("limit message is friendly", limited.j.code === "DAILY_LIMIT");
  server.close();
}

mock.close();
console.log(`passed ${passed}, failed ${failed.length}`);
if (failed.length) { console.log(failed.join("\n")); process.exit(1); }
