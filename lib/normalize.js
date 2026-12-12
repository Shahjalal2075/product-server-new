/**
 * Turns TMAPI responses into one clean shape so the rest of the site never depends on
 * TMAPI's field names. All prices are CNY (1688 prices); the shop converts them to BDT.
 */
const num = (value) => {
  const n = parseFloat(String(value ?? "").replace(/[^\d.]/g, ""));
  return Number.isFinite(n) ? n : null;
};

// "100000+", "已售300+件", "5160" -> number
const sold = (value) => {
  const n = parseInt(String(value ?? "").replace(/[^\d]/g, ""), 10);
  return Number.isFinite(n) ? n : 0;
};

const percent = (value) => {
  const n = num(value);
  return n === null ? null : n;
};

export function normalizeListItem(raw) {
  const priceInfo = raw.price_info || {};
  const tiers = Array.isArray(raw.quantity_prices)
    ? raw.quantity_prices.map((t) => ({ begin: Number(t.begin_num) || 1, price: num(t.price) })).filter((t) => t.price !== null)
    : [];

  const single = num(priceInfo.price ?? priceInfo.sale_price ?? raw.price);
  const tierPrices = tiers.map((t) => t.price);
  const min = num(priceInfo.price_min) ?? (tierPrices.length ? Math.min(...tierPrices) : single);
  const max = num(priceInfo.price_max) ?? (tierPrices.length ? Math.max(...tierPrices) : single);

  const shop = raw.shop_info || {};
  const rating = num(raw.goods_score ?? raw.rating_star);

  return {
    id: String(raw.item_id),
    title: raw.title || "",
    titleOrigin: raw.title_origin || null,
    image: raw.img || "",
    priceCny: { min: min ?? max ?? 0, max: max ?? min ?? 0 },
    moq: Math.max(parseInt(raw.moq ?? raw.quantity_begin, 10) || 1, 1),
    sold: raw.sale_info?.sale_quantity_int ?? sold(raw.sale_info?.sale_quantity_90days ?? raw.sale_info?.sale_quantity),
    rating: rating && rating > 0 ? rating : null,
    repurchaseRate: percent(raw.item_repurchase_rate),
    isHot: Boolean(raw.is_hot_item),
    isNew: Boolean(raw.is_new_item),
    freeShipping: Boolean(raw.is_free_shipping ?? raw.delivery_info?.free_shipping),
    isFactory: Boolean(shop.is_factory || shop.is_super_factory || shop.is_gold_manufacturer),
    categoryPath: Array.isArray(raw.category_path) ? raw.category_path.map(String) : []
  };
}

export function normalizeList(data) {
  return {
    items: (data.items || []).map(normalizeListItem),
    page: data.page || 1,
    pageSize: data.page_size || (data.items || []).length,
    total: data.total_count ?? null,
    hasNext: Boolean(data.has_next_page)
  };
}

export function normalizeCategory(raw) {
  return {
    id: String(raw.id),
    name: raw.name_en || raw.name || "",
    nameOrigin: raw.name || null,
    level: raw.level ?? null,
    hasChildren: Boolean(raw.has_children ?? (Array.isArray(raw.children) && raw.children.length)),
    parentId: raw.parent_id ? String(raw.parent_id) : null
  };
}

/** `data` may be a list of categories, or one category with `children`. */
export function normalizeCategories(data) {
  const list = Array.isArray(data) ? data : data?.children || (data?.id ? [data] : []);
  return {
    parent: !Array.isArray(data) && data?.id && data?.children ? normalizeCategory({ ...data, children: undefined }) : null,
    categories: list.map(normalizeCategory)
  };
}

// "Color:White leopard;Size:L" -> "White leopard / L" (the option names are shown as column headings)
const prettyLabel = (text) =>
  String(text || "")
    .split(";")
    .map((part) => (part.includes(":") ? part.split(":").slice(1).join(":") : part).trim())
    .filter(Boolean)
    .join(" / ");

const parseProps = (list) =>
  (Array.isArray(list) ? list : [])
    .flatMap((entry) => Object.entries(entry || {}))
    .map(([name, value]) => ({ name, value: String(value) }))
    .filter((p) => p.name && p.value);

export function normalizeDetail(d) {
  const tiersRaw = d.tiered_price_info?.prices || d.sku_price_range?.sku_param || [];
  const tiers = tiersRaw
    .map((t) => ({ begin: Number(t.beginAmount) || 1, price: num(t.price) }))
    .filter((t) => t.price !== null)
    .sort((a, b) => a.begin - b.begin);
  const tierPrices = tiers.map((t) => t.price);

  const unitWeight = num(d.delivery_info?.unit_weight) || 0;
  let skus = (d.skus || []).map((s) => ({
    id: String(s.skuid),
    priceCny: num(s.sale_price) ?? 0,
    label: prettyLabel(s.props_names),
    propIds: s.props_ids || "",
    stock: s.stock ?? null,
    weightKg: num(s.package_info?.weight) || unitWeight
  }));

  const priceMax = num(d.price_info?.price_max) ?? (tierPrices.length ? Math.max(...tierPrices) : skus[0]?.priceCny ?? 0);
  const priceMin = num(d.price_info?.price_min) ?? (tierPrices.length ? Math.min(...tierPrices) : priceMax);

  // Products without options still need one buyable "SKU".
  if (skus.length === 0) {
    skus = [{ id: "default", priceCny: priceMax, label: "", propIds: "", stock: d.stock ?? null, weightKg: unitWeight }];
  }

  return {
    id: String(d.item_id),
    url: d.product_url || null,
    title: d.title || "",
    titleOrigin: d.title_origin || null,
    categoryId: d.category_id ? String(d.category_id) : null,
    rootCategoryId: d.root_category_id ? String(d.root_category_id) : null,
    currency: d.currency || "CNY",
    unit: d.offer_unit || "",
    images: Array.isArray(d.main_imgs) ? d.main_imgs : [],
    video: d.video_url || null,
    props: parseProps(d.product_props),
    sold: sold(d.sale_info?.sale_quantity_90days ?? d.sale_count),
    moq: Math.max(parseInt(d.tiered_price_info?.begin_num ?? d.sku_price_range?.begin_num, 10) || 1, 1),
    supportMix: d.sku_price_range?.mix_param?.supportMix !== false,
    tiers,
    priceCny: { min: priceMin, max: priceMax },
    options: (d.sku_props || []).map((p) => ({
      id: String(p.pid),
      name: p.prop_name || "",
      values: (p.values || []).map((v) => ({ id: String(v.vid), name: v.name || "", image: v.imageUrl || "" }))
    })),
    skus,
    shop: { name: d.shop_info?.shop_name || "", url: d.shop_info?.shop_url || null },
    shipFrom: d.delivery_info?.location || "",
    serviceTags: Array.isArray(d.service_tags) ? d.service_tags : [],
    isSoldOut: Boolean(d.is_sold_out),
    detail_url: d.detail_url
  };
}

export function normalizeShipping(d) {
  return {
    to: d.shipping_to || "",
    unit: d.unit || "kg",
    firstUnit: d.first_unit,
    firstUnitFee: d.first_unit_fee,
    nextUnit: d.next_unit,
    nextUnitFee: d.next_unit_fee,
    totalQuantity: d.total_quantity,
    totalWeight: d.total_weight,
    totalFeeCny: d.total_fee
  };
}
