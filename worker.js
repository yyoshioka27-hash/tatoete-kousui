const DEFAULT_LIMIT = 400; // >= 50
const MAX_LIMIT = 1000;
const INDEX_KEY_ALL = "idx:public";
const INDEX_KEY_LATEST_PREFIX = "idx:public_latest:";
const SNAPSHOT_TTL_MS = 20 * 1000;
const RANK_CACHE_TTL_MS = 15 * 1000;
const HOF_THRESHOLD_DEFAULT = 20;
const HOF_DAILY_KEY_PREFIX = "snapshot:hof_daily:";
const USAGE_SEEN_PREFIX = "usage:seen:";
const USAGE_COUNT_PREFIX = "usage:count:";
const USAGE_METRIC_PREFIX = "usage:metric:";
const NG_PHRASES = ["共通テスト"];
let snapshotCache = {
  at: 0,
  items: null,
};
let rankingCache = {
  at: 0,
  day: "",
  byMode: new Map(),
};
let lastKvDebug = null;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const kvStats = createKvStats(path, request.method);
    const kv = getTrackedKv(env, kvStats);

    try {
      if (String(env.COUNTERS_D1_ENABLED || "") === "true") {
        if (!env.COUNTERS_D1) return json({ ok: false, error: "counters_d1_not_bound" }, 503, kvStats, request);
        if (path === "/api/like" || path === "/api/likes" || path === "/api/usage/ping" || path === "/api/usage/weather_search_success" || path === "/api/public" || path === "/api/public_latest" || path.startsWith("/api/ranking/") || path === "/api/hof" || path.includes("hof_daily") || path === "/api/admin/usage" || path === "/api/admin/stats") {
          const ready = await env.COUNTERS_D1.prepare("SELECT value FROM counter_meta WHERE key=\'migration_ready\'").first();
          if (ready?.value !== "1") return json({ ok: false, error: "counters_migration_not_ready" }, 503, kvStats, request);
        }
      }
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: corsHeaders(request),
        });
      }
      if (path === "/api/public") {
        return await handlePublic(request, env, kv, { latestOnly: false, kvStats });
      }

      if (path === "/api/public_latest") {
        return await handlePublic(request, env, kv, { latestOnly: true, kvStats });
      }

      if (path === "/api/health") {
        return await handleHealth(request, env, kvStats);
      }

      if (path === "/api/ranking/today" || path === "/api/ranking/today_all") {
        return await handleRankingToday(request, env, kv, { kvStats });
      }

      if (path === "/api/ranking/total") {
        return await handleRankingTotal(request, env, kv, { kvStats });
      }

      if (path === "/api/hof_daily") {
        return await handleHofDaily(request, env, kv, { kvStats, requireAdmin: false });
      }

      if (path === "/api/hof") {
        return await handleHof(request, env, kv, { kvStats });
      }

      if (path === "/api/admin/hof_daily") {
        return await handleHofDaily(request, env, kv, { kvStats, requireAdmin: true });
      }

      if (path === "/api/admin/hof_daily_build" && request.method === "POST") {
        return await handleHofDailyBuild(request, env, kv, { kvStats });
      }

      if (path === "/api/usage/ping" && request.method === "POST") {
        return await (counterDb(env) ? handleD1UsagePing(request, env, kvStats) : handleUsagePing(request, env, kv, { kvStats }));
      }

      if (path === "/api/usage/weather_search_success" && (request.method === "GET" || request.method === "POST")) {
        return await (counterDb(env) ? handleD1WeatherSearch(request, env, kvStats) : handleWeatherSearchSuccess(request, env, kv, { kvStats }));
      }
      if (path === "/api/geocode" && request.method === "GET") {
        return await handleGeocodeProxy(request, { kvStats });
      }
      if (path === "/api/forecast" && request.method === "GET") {
        return await handleForecastProxy(request, { kvStats });
      }

      if ((path === "/api/admin/usage" || path === "/api/admin/stats") && request.method === "GET") {
        return await (counterDb(env) ? handleD1AdminUsage(request, env, kvStats) : handleAdminUsage(request, env, kv, { kvStats }));
      }

      if (path === "/api/admin/reindex" || path === "/api/admin/reindex_public") {
        if (!String(env.ADMIN_KEY || "").trim() || !ensureAdmin(request,env)) return json({ok:false,error:"forbidden"},403,kvStats,request);
        return await handleReindex(kv, { kvStats });
      }

      if (path === "/api/admin/debug_item") {
        return await handleDebugItem(request, kv, { kvStats, allowScan: !!String(env.ADMIN_KEY || "").trim() && ensureAdmin(request,env) });
      }

      if (path === "/api/admin/kv_debug") {
        return await handleKvDebug(request, env, kvStats);
      }

      if ((path === "/api/like" || path === "/api/likes") && request.method === "POST") {
        return await (counterDb(env) ? handleD1Like(request, env, kvStats) : handleLike(request, env, ctx, kv, { kvStats }));
      }

      return json({ ok: false, error: "not_found" }, 404, kvStats, request);
    } catch (e) {
      console.error("[api] request failed", path, String(e?.message || e));
      return json({ ok: false, error: "request_failed" }, 503, kvStats, request);
    } finally {
      finalizeKvStats(kvStats);
    }
  },

  async scheduled(event, env, ctx) {
    const day = getJstDay(event?.scheduledTime || Date.now());
    const kvStats = createKvStats("cron:hof_daily_build", "CRON");
    const kv = getTrackedKv(env, kvStats);
    try {
      if (String(env.COUNTERS_D1_ENABLED || "") === "true") {
        if (!env.COUNTERS_D1) throw new Error("counters_d1_not_bound");
        const ready = await env.COUNTERS_D1.prepare("SELECT value FROM counter_meta WHERE key='migration_ready'").first();
        if (ready?.value !== "1") throw new Error("counters_migration_not_ready");
      }
      if (!kv) {
        console.log(`[cron] hof_daily_build skipped day=${day} reason=kv_not_bound`);
        return;
      }
      const result = await ensureHofDailySnapshot(kv, env, day, { force: false, source: "cron" });
      console.log(
        `[cron] hof_daily_build day=${day} built=${result.built} count=${Number(result.payload?.count || 0)} generatedAt=${result.payload?.generatedAt || 0}`
      );
    } catch (e) {
      console.log(`[cron] hof_daily_build failed day=${day} error=${e?.message || e}`);
      throw e;
    } finally {
      finalizeKvStats(kvStats);
    }

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(Promise.resolve());
    }
  },
};

function getKv(env) {
  return env.PUBLIC_KV || env.KV || (typeof env.DB?.get === "function" ? env.DB : null) || null;
}

function createKvStats(pathname, method = "GET") {
  return {
    path: pathname,
    method,
    startedAt: Date.now(),
    get: 0,
    put: 0,
    list: 0,
    delete: 0,
  };
}

function getTrackedKv(env, kvStats) {
  const kv = getKv(env);
  if (!kv) return null;
  return {
    get: (...args) => {
      kvStats.get += 1;
      return kv.get(...args);
    },
    put: (...args) => {
      kvStats.put += 1;
      return kv.put(...args);
    },
    list: (...args) => {
      kvStats.list += 1;
      return kv.list(...args);
    },
    delete: (...args) => {
      kvStats.delete += 1;
      return kv.delete(...args);
    },
  };
}

function finalizeKvStats(kvStats) {
  kvStats.finishedAt = Date.now();
  kvStats.elapsedMs = Math.max(0, kvStats.finishedAt - kvStats.startedAt);
  lastKvDebug = {
    ...kvStats,
    total: Number(kvStats.get + kvStats.put + kvStats.list + kvStats.delete),
  };
  console.log(
    `[api] ${kvStats.method || "GET"} ${kvStats.path} status=${kvStats.status || "n/a"} ms=${kvStats.elapsedMs} kv(get=${kvStats.get},put=${kvStats.put},list=${kvStats.list},delete=${kvStats.delete})`
  );
}

function parseLimit(url, fallback = DEFAULT_LIMIT) {
  const raw = Number(url.searchParams.get("limit"));
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(Math.max(50, Math.floor(raw)), MAX_LIMIT);
}

function normalizeMode(value) {
  const v = String(value || "").trim().toLowerCase();
  if (v === "fun" || v === "comedy") return "fun";
  if (v === "trivia") return "trivia";
  return "";
}

function normalizeBucket(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n / 10) * 10));
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const text = String(raw.text || "").trim();
  if (!text) return null;

  return {
    ...raw,
    id: String(raw.id || raw.key || `${Date.now()}_${text.slice(0, 16)}`),
    text,
    mode: normalizeMode(raw.mode),
    bucket: normalizeBucket(raw.bucket),
    likes: Number(raw.likes ?? raw.totalLikes ?? raw.likesToday ?? 0) || 0,
    createdAt: Number(raw.createdAt ?? raw.ts ?? raw.time ?? 0) || 0,
  };
}

function canonicalText(text) {
  return String(text || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function normalizeMetaphorText(text) {
  return String(text || "")
    .normalize("NFKC")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[ \t\u3000]+/g, " ")
    .replace(/\n+/g, "\n")
    .replace(/\s*[%％]\s*/g, "%")
    .replace(/\s*[:：]\s*/g, "：")
    .replace(/[‐-‒–—―ー]+/g, "ー")
    .replace(/[!！?？。．、,，;；]+$/g, "")
    .trim()
    .toLowerCase();
}

function makeDedupeKey(mode, bucket, text) {
  const m = normalizeMode(mode) || "trivia";
  const b = normalizeBucket(bucket);
  return `m:${m}|b:${b ?? 0}|t:${normalizeMetaphorText(text)}`;
}

function isNgText(text) {
  const t = String(text || "");
  if (!t) return true;
  return NG_PHRASES.some((ng) => ng && t.includes(ng));
}

function hasMismatchedPercent(text, bucket) {
  try {
    const t = String(text || "");
    const b = Number(bucket);
    if (!Number.isFinite(b)) return false;

    const re = /(\d{1,3})\s*[%％]/g;
    let m;
    while ((m = re.exec(t)) !== null) {
      const p = Number(m[1]);
      if (!Number.isFinite(p)) continue;
      if (p < 0 || p > 100) continue;
      if (p !== b) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function hasHard100PercentMismatch(text, bucket) {
  try {
    const t = String(text || "");
    const b = Number(bucket);
    if (!Number.isFinite(b)) return false;
    if (b === 100) return false;
    return /100\s*(%|％)/.test(t);
  } catch {
    return false;
  }
}

function comparePublic(a, b) {
  const likesA = Number(a?.likes ?? -1);
  const likesB = Number(b?.likes ?? -1);
  const hasLikesA = Number.isFinite(likesA) && likesA >= 0;
  const hasLikesB = Number.isFinite(likesB) && likesB >= 0;

  if (hasLikesA || hasLikesB) {
    if (likesB !== likesA) return likesB - likesA;
  }

  const createdA = Number(a?.createdAt || 0);
  const createdB = Number(b?.createdAt || 0);
  return createdB - createdA;
}

function compareByCreatedAtDesc(a, b) {
  const createdA = Number(a?.createdAt || 0);
  const createdB = Number(b?.createdAt || 0);
  if (createdB !== createdA) return createdB - createdA;

  const likesA = Number(a?.likes ?? 0);
  const likesB = Number(b?.likes ?? 0);
  return likesB - likesA;
}

function relaxedFilter(items, mode, bucket) {
  const m = normalizeMode(mode);
  const b = normalizeBucket(bucket);

  return items.filter((it) => {
    if (m) {
      const itemMode = normalizeMode(it.mode);
      if (itemMode && itemMode !== m) return false;
    }
    if (b !== null) {
      const itemBucket = normalizeBucket(it.bucket);
      if (itemBucket !== null && itemBucket !== b) return false;
    }
    return true;
  });
}

async function loadPublicItems(kv, { mode = "", bucket = null, latestOnly = false, allowScan = false } = {}) {
  const now = Date.now();
  if (!latestOnly && !allowScan && !normalizeMode(mode) && normalizeBucket(bucket) === null && Array.isArray(snapshotCache.items) && now - snapshotCache.at < SNAPSHOT_TTL_MS) {
    return {
      items: snapshotCache.items,
      cacheHit: true,
      fromIndex: snapshotCache.items.length,
      fromScan: 0,
      mergedOnlyScan: 0,
    };
  }

  const normalizedMode = normalizeMode(mode);
  const normalizedBucket = normalizeBucket(bucket);
  let indexKey = INDEX_KEY_ALL;
  if (latestOnly && normalizedMode) {
    indexKey = `${INDEX_KEY_LATEST_PREFIX}${normalizedMode}`;
  } else if (normalizedMode && normalizedBucket !== null) {
    indexKey = `idx:public:${normalizedMode}:${normalizedBucket}`;
  }

  const fromIndexRaw = await kv.get(indexKey, "json");
  const fromIndex = Array.isArray(fromIndexRaw) ? fromIndexRaw.map(normalizeItem).filter(Boolean) : [];
  const fromScanRaw = allowScan ? await scanPrefix(kv, "public:") : [];
  const fromScan = fromScanRaw.map(normalizeItem).filter(Boolean);

  const merged = new Map();
  const add = (it, source) => {
    if (!it) return;
    const key = String(it.id || "").trim() || `t:${canonicalText(it.text)}`;
    if (!merged.has(key)) {
      merged.set(key, it);
      return;
    }
    const cur = merged.get(key);
    if (Number(it.createdAt || 0) > Number(cur.createdAt || 0) || Number(it.likes || 0) > Number(cur.likes || 0)) {
      merged.set(key, { ...cur, ...it });
    } else if (source === "scan") {
      merged.set(key, { ...it, ...cur });
    }
  };

  for (const it of fromIndex) add(it, "index");
  for (const it of fromScan) add(it, "scan");

  const items = Array.from(merged.values());
  if (indexKey === INDEX_KEY_ALL) {
    snapshotCache = { at: now, items };
  }
  return {
    items,
    cacheHit: false,
    indexKey,
    fromIndex: fromIndex.length,
    fromScan: fromScan.length,
    mergedOnlyScan: Math.max(0, items.length - fromIndex.length),
  };
}

async function scanPrefix(kv, prefix) {
  const out = [];
  let cursor;
  do {
    const page = await kv.list({ prefix, cursor, limit: 1000 });
    if (Array.isArray(page?.keys) && page.keys.length) {
      const values = await Promise.all(page.keys.map((k) => kv.get(k.name, "json")));
      for (let i = 0; i < values.length; i++) {
        const value = values[i];
        if (value && typeof value === "object") {
          out.push({ key: page.keys[i].name, ...value });
        }
      }
    }
    cursor = page?.cursor;
    if (!page?.list_complete && !cursor) break;
    if (page?.list_complete) break;
  } while (cursor);
  return out;
}

async function handlePublic(request, env, kv, { latestOnly, kvStats }) {
  if (!kv) return json({ error: "kv_not_bound" }, 500, kvStats);

  const url = new URL(request.url);
  const limit = parseLimit(url, latestOnly ? 100 : DEFAULT_LIMIT);
  const mode = url.searchParams.get("mode");
  const bucket = url.searchParams.get("bucket");

  const debugId = String(url.searchParams.get("debug_id") || "").trim();
  const debugText = canonicalText(url.searchParams.get("debug_text") || "");

  const includeScan = url.searchParams.get("include_scan") === "1" && !!String(env.ADMIN_KEY || "").trim() && ensureAdmin(request,env);
  const loaded = await loadPublicItems(kv, { mode, bucket, latestOnly, allowScan: includeScan });
  const fullItems = counterDb(env) ? await overlayD1Counts(env, loaded.items, getJstDay(), mode, bucket, !latestOnly) : loaded.items;
  const beforeFilter = fullItems.length;
  const filtered = relaxedFilter(fullItems, mode, bucket);
  const sorted = filtered.sort(latestOnly ? compareByCreatedAtDesc : comparePublic);
  const result = sorted.slice(0, limit);

  const hasTarget = (arr) => {
    if (!debugId && !debugText) return "n/a";
    return arr.some((it) => {
      const hitById = debugId && String(it?.id || "").trim() === debugId;
      const hitByText = debugText && canonicalText(it?.text) === debugText;
      return hitById || hitByText;
    });
  };

  console.log(
    `[debug] ${latestOnly ? "/api/public_latest" : "/api/public"} ` +
      `mode=${normalizeMode(mode) || "all"} bucket=${normalizeBucket(bucket) ?? "all"} ` +
      `API返却件数=${result.length} beforeFilter=${beforeFilter} フィルタ後件数=${filtered.length} ` +
      `latest表示件数=${latestOnly ? result.length : 0} limit=${limit} ` +
      `source(indexKey=${loaded.indexKey || INDEX_KEY_ALL},index=${loaded.fromIndex},scan=${loaded.fromScan},scanOnly=${loaded.mergedOnlyScan},cacheHit=${loaded.cacheHit}) ` +
      `target_in_loaded=${hasTarget(loaded.items)} target_in_filtered=${hasTarget(filtered)} target_in_result=${hasTarget(result)} ` +
      `sort=${latestOnly ? "createdAt_desc" : "likes_createdAt_desc"}`
  );

  return json({
    ok: true,
    day: getJstDay(),
    hofThreshold: getHofThreshold(env),
    items: result,
    count: result.length,
    total: filtered.length,
    latestCount: latestOnly ? result.length : 0,
    debug: {
      mode: normalizeMode(mode) || "all",
      bucket: normalizeBucket(bucket),
      source: {
        indexKey: loaded.indexKey || INDEX_KEY_ALL,
        index: loaded.fromIndex,
        scan: loaded.fromScan,
        scanOnly: loaded.mergedOnlyScan,
        cacheHit: loaded.cacheHit,
      },
      target: {
        loaded: hasTarget(loaded.items),
        filtered: hasTarget(filtered),
        result: hasTarget(result),
      },
    },
  }, 200, kvStats);
}

async function handleDebugItem(request, kv, { kvStats, allowScan = false }) {
  if (!kv) return json({ error: "kv_not_bound" }, 500, kvStats);

  const url = new URL(request.url);
  const id = String(url.searchParams.get("id") || "").trim();
  const mode = normalizeMode(url.searchParams.get("mode"));
  const bucket = normalizeBucket(url.searchParams.get("bucket"));
  const textParam = String(url.searchParams.get("text") || "").trim();

  if (!id && !textParam) {
    return json({ error: "id_or_text_required" }, 400);
  }

  const publicRecord = id ? await kv.get(`public:${id}`, "json") : null;
  const indexAllRaw = await kv.get(INDEX_KEY_ALL, "json");
  const modeBucketRaw = mode && bucket !== null ? await kv.get(`idx:public:${mode}:${bucket}`, "json") : null;
  const latestRaw = mode ? await kv.get(`${INDEX_KEY_LATEST_PREFIX}${mode}`, "json") : null;

  const allIndex = Array.isArray(indexAllRaw) ? indexAllRaw.map(normalizeItem).filter(Boolean) : [];
  const modeBucketIndex = Array.isArray(modeBucketRaw) ? modeBucketRaw.map(normalizeItem).filter(Boolean) : [];
  const latestIndex = Array.isArray(latestRaw) ? latestRaw.map(normalizeItem).filter(Boolean) : [];

  const normalizedPublic = normalizeItem(publicRecord ? { key: `public:${id}`, ...publicRecord } : null);
  const byId = (it) => String(it?.id || "").trim() === id;
  const byText = (it) => textParam && canonicalText(it?.text) === canonicalText(textParam);
  const matcher = (it) => (id && byId(it)) || byText(it);

  const hitIndexAll = allIndex.find(matcher) || null;
  const hitModeBucket = modeBucketIndex.find(matcher) || null;
  const hitLatest = latestIndex.find(matcher) || null;

  const sourceItem = normalizedPublic || hitIndexAll || hitModeBucket || hitLatest;
  const resolvedMode = mode || normalizeMode(sourceItem?.mode);
  const resolvedBucket = bucket !== null ? bucket : normalizeBucket(sourceItem?.bucket);

  const loaded = await loadPublicItems(kv, { mode: resolvedMode, bucket: resolvedBucket, allowScan });
  const filtered = relaxedFilter(loaded.items, resolvedMode, resolvedBucket);

  const targetInFiltered = filtered.find((it) => (id ? byId(it) : byText(it)));

  const reasons = [];
  if (!normalizedPublic) reasons.push("not_found_in_public_key");
  if (mode && bucket !== null && !hitModeBucket) reasons.push("missing_in_mode_bucket_index");
  if (mode && !hitLatest) reasons.push("missing_in_public_latest_index");

  const target = sourceItem || targetInFiltered;
  const ng = isNgText(target?.text || "");
  const mismatchPercent = hasMismatchedPercent(target?.text || "", resolvedBucket);
  const mismatchHard100 = hasHard100PercentMismatch(target?.text || "", resolvedBucket);
  if (ng) reasons.push("excluded_by_ng_phrase");
  if (mismatchPercent) reasons.push("excluded_by_percent_mismatch");
  if (mismatchHard100) reasons.push("excluded_by_hard_100_percent_mismatch");

  const dedupeKey = target ? makeDedupeKey(resolvedMode, resolvedBucket, target.text) : null;
  const dedupeConflicts = target
    ? filtered.filter((it) => makeDedupeKey(resolvedMode, resolvedBucket, it.text) === dedupeKey).map((it) => ({ id: it.id, text: it.text }))
    : [];

  if (target && dedupeConflicts.length > 1) reasons.push("dedupe_conflict_same_canonical_text");

  return json({
    ok: true,
    query: { id, text: textParam || null, mode: resolvedMode || null, bucket: resolvedBucket },
    checks: {
      publicKey: {
        exists: !!normalizedPublic,
        key: id ? `public:${id}` : null,
      },
      indexPublicAll: {
        exists: !!hitIndexAll,
        total: allIndex.length,
      },
      indexModeBucket: {
        key: resolvedMode && resolvedBucket !== null ? `idx:public:${resolvedMode}:${resolvedBucket}` : null,
        exists: !!hitModeBucket,
        total: modeBucketIndex.length,
      },
      indexPublicLatest: {
        key: resolvedMode ? `${INDEX_KEY_LATEST_PREFIX}${resolvedMode}` : null,
        exists: !!hitLatest,
        total: latestIndex.length,
      },
      appCandidate: {
        consideredMode: resolvedMode,
        consideredBucket: resolvedBucket,
        inLoaded: loaded.items.some((it) => (id ? byId(it) : byText(it))),
        inModeBucketFiltered: !!targetInFiltered,
        excludedBy: reasons,
      },
      normalizeAndDedupe: {
        canonicalText: target ? normalizeMetaphorText(target.text) : null,
        dedupeKey,
        conflictCount: dedupeConflicts.length,
        conflicts: dedupeConflicts.slice(0, 10),
      },
    },
    item: target || null,
    sample: {
      modeBucketTop10: filtered.slice(0, 10).map((it) => ({ id: it.id, text: it.text, likes: Number(it.likes || 0), createdAt: Number(it.createdAt || 0) })),
    },
  }, 200, kvStats);
}

async function handleReindex(kv, { kvStats }) {
  if (!kv) return json({ error: "kv_not_bound" }, 500, kvStats);

  const scannedRaw = await scanPrefix(kv, "public:");
  const items = scannedRaw.map(normalizeItem).filter(Boolean).sort(comparePublic);

  await kv.put(INDEX_KEY_ALL, JSON.stringify(items));
  snapshotCache = { at: 0, items: null };

  const grouped = new Map();
  const latestByMode = new Map();

  for (const it of items) {
    const m = normalizeMode(it.mode) || "unknown";
    const b = normalizeBucket(it.bucket);
    const key = `idx:public:${m}:${b ?? "unknown"}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(it);

    if (!latestByMode.has(m)) latestByMode.set(m, []);
    latestByMode.get(m).push(it);
  }

  for (const [m, arr] of latestByMode.entries()) {
    arr.sort(compareByCreatedAtDesc);
    grouped.set(`${INDEX_KEY_LATEST_PREFIX}${m}`, arr);
  }

  await Promise.all(Array.from(grouped.entries()).map(([key, arr]) => kv.put(key, JSON.stringify(arr))));

  console.log(`[debug] /api/admin/reindex scanned=${scannedRaw.length} normalized=${items.length} wrote=${grouped.size + 1}`);
  return json({ ok: true, scanned: scannedRaw.length, wrote: grouped.size + 1, total: items.length }, 200, kvStats);
}

async function handleKvDebug(request, env, kvStats) {
  const adminKey = String(env.ADMIN_KEY || "").trim();
  if (adminKey) {
    const reqKey = String(request.headers.get("x-admin-key") || "").trim();
    if (!reqKey || reqKey !== adminKey) {
      return json({ ok: false, error: "forbidden" }, 403, kvStats);
    }
  }

  return json({
    ok: true,
    now: {
      path: kvStats.path,
      get: kvStats.get,
      put: kvStats.put,
      list: kvStats.list,
      delete: kvStats.delete,
      elapsedMs: Math.max(0, Date.now() - kvStats.startedAt),
    },
    last: lastKvDebug,
  }, 200, kvStats);
}

function getHofThreshold(env) {
  const n = Number(env?.HOF_THRESHOLD || HOF_THRESHOLD_DEFAULT);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : HOF_THRESHOLD_DEFAULT;
}

function ensureAdmin(request, env) {
  const adminKey = String(env.ADMIN_KEY || "").trim();
  if (!adminKey) return true;
  const reqKey = String(request.headers.get("x-admin-key") || "").trim();
  return !!reqKey && reqKey === adminKey;
}

function parseDayOrToday(value, now = Date.now()) {
  const raw = String(value || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  return getJstDay(now);
}

function getModeParam(url) {
  const m = normalizeMode(url.searchParams.get("mode"));
  return m || "trivia";
}

function normalizeRankingEntry(raw, modeHint = "") {
  const it = normalizeItem(raw);
  if (!it) return null;
  return {
    id: String(it.id || "").trim(),
    text: String(it.text || "").trim(),
    mode: normalizeMode(it.mode) || normalizeMode(modeHint) || "trivia",
    bucket: normalizeBucket(it.bucket) ?? 0,
    likes: Number(it.likesToday ?? it.likes ?? 0) || 0,
    totalLikes: Number(it.likes ?? it.totalLikes ?? 0) || 0,
    penName: it.penName ? String(it.penName).trim() : null,
    hof: !!it.hof,
    createdAt: Number(it.createdAt || 0),
  };
}

function mergeRankingById(items) {
  const map = new Map();
  for (const raw of Array.isArray(items) ? items : []) {
    const it = normalizeRankingEntry(raw);
    if (!it || !it.id || !it.text) continue;
    const cur = map.get(it.id);
    if (!cur) {
      map.set(it.id, it);
      continue;
    }
    cur.likes = Math.max(Number(cur.likes || 0), Number(it.likes || 0));
    cur.totalLikes = Math.max(Number(cur.totalLikes || 0), Number(it.totalLikes || 0));
    cur.createdAt = Math.max(Number(cur.createdAt || 0), Number(it.createdAt || 0));
    cur.hof = !!cur.hof || !!it.hof;
    if (!cur.penName && it.penName) cur.penName = it.penName;
    if (it.text.length > cur.text.length) cur.text = it.text;
  }
  return Array.from(map.values());
}

async function getAllPublicItemsForRanking(kv, { includeScan = false, env = null, day = getJstDay(), mode = "" } = {}) {
  const loaded = await loadPublicItems(kv, {
    latestOnly: false,
    allowScan: includeScan,
  });
  if (counterDb(env)) {
    const rows = await overlayD1Counts(env, loaded.items, day, mode, null, true);
    return mergeRankingByCanonical(rows);
  }
  return mergeRankingById(loaded.items);
}

async function getRankingSnapshot(kv, { mode, day, env = null }) {
  const now = Date.now();
  if (!counterDb(env) && rankingCache.day === day && now - rankingCache.at < RANK_CACHE_TTL_MS && rankingCache.byMode.has(mode)) {
    return rankingCache.byMode.get(mode);
  }

  const all = await getAllPublicItemsForRanking(kv, { includeScan: false, env, day, mode });
  const filtered = all.filter((it) => (normalizeMode(it.mode) || "trivia") === mode);
  const today = filtered
    .filter((it) => Number(it.likes || 0) > 0)
    .sort((a, b) => Number(b.likes || 0) - Number(a.likes || 0) || Number(b.createdAt || 0) - Number(a.createdAt || 0));
  const total = filtered
    .filter((it) => Number(it.totalLikes || 0) > 0)
    .sort((a, b) => Number(b.totalLikes || 0) - Number(a.totalLikes || 0) || Number(b.createdAt || 0) - Number(a.createdAt || 0));

  if (rankingCache.day !== day) {
    rankingCache = { at: now, day, byMode: new Map() };
  } else {
    rankingCache.at = now;
  }

  const snap = { today, total };
  rankingCache.byMode.set(mode, snap);
  return snap;
}

async function handleHealth(_request, env, kvStats) {
  return json({
    ok: true,
    BUILD: String(env.BUILD || "worker-local"),
    now: Date.now(),
    hofThreshold: getHofThreshold(env),
  }, 200, kvStats);
}

async function handleRankingToday(request, env, kv, { kvStats }) {
  if (!kv) return json({ ok: false, error: "kv_not_bound" }, 500, kvStats);

  const url = new URL(request.url);
  const mode = getModeParam(url);
  const limit = parseLimit(url, 20);
  const day = parseDayOrToday(url.searchParams.get("day"));
  const path = url.pathname;
  await recordRankingMetric(env, kv, getJstDay());

  if (path === "/api/ranking/today_all") {
    const all = await getAllPublicItemsForRanking(kv, { includeScan: false, env, day, mode });
    const items = all
      .filter((it) => (normalizeMode(it.mode) || "trivia") === mode)
      .filter((it) => Number(it.likes || 0) > 0)
      .sort((a, b) => Number(b.likes || 0) - Number(a.likes || 0) || Number(b.createdAt || 0) - Number(a.createdAt || 0))
      .slice(0, limit);
    return json({ ok: true, mode, day, items, count: items.length, hofThreshold: getHofThreshold(env) }, 200, kvStats);
  }

  const bucket = normalizeBucket(url.searchParams.get("bucket"));
  const snapshot = await getRankingSnapshot(kv, { mode, day, env });
  let items = snapshot.today;
  if (bucket !== null) {
    items = items.filter((it) => normalizeBucket(it.bucket) === bucket);
  }
  items = items.slice(0, limit);
  return json({
    ok: true,
    mode,
    bucket,
    day,
    items,
    count: items.length,
    hofThreshold: getHofThreshold(env),
  }, 200, kvStats);
}

async function handleRankingTotal(request, env, kv, { kvStats }) {
  if (!kv) return json({ ok: false, error: "kv_not_bound" }, 500, kvStats);
  const url = new URL(request.url);
  const mode = getModeParam(url);
  const bucket = normalizeBucket(url.searchParams.get("bucket"));
  const limit = parseLimit(url, 20);
  const day = getJstDay();
  await recordRankingMetric(env, kv, day);
  const snapshot = await getRankingSnapshot(kv, { mode, day, env });
  let items = snapshot.total;
  if (bucket !== null) {
    items = items.filter((it) => normalizeBucket(it.bucket) === bucket);
  }
  items = items.slice(0, limit).map((it) => ({
    ...it,
    hof: !!it.hof || Number(it.totalLikes || 0) >= getHofThreshold(env),
  }));
  return json({ ok: true, mode, bucket, items, count: items.length, hofThreshold: getHofThreshold(env) }, 200, kvStats);
}

async function handleHof(request, env, kv, { kvStats }) {
  if (!kv) return json({ ok: false, error: "kv_not_bound" }, 500, kvStats);
  const url = new URL(request.url);
  const mode = getModeParam(url);
  const limit = parseLimit(url, 50);
  const threshold = getHofThreshold(env);
  const all = await getAllPublicItemsForRanking(kv, { includeScan: false, env, mode });
  const items = all
    .filter((it) => (normalizeMode(it.mode) || "trivia") === mode)
    .filter((it) => Number(it.totalLikes || 0) >= threshold)
    .sort((a, b) => Number(b.totalLikes || 0) - Number(a.totalLikes || 0) || Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .slice(0, limit)
    .map((it) => ({ ...it, hof: true }));
  return json({
    ok: true,
    mode,
    count: items.length,
    items,
    hofThreshold: threshold,
  }, 200, kvStats);
}

function hofKeyByDay(day) {
  return `${HOF_DAILY_KEY_PREFIX}${day}`;
}

async function buildHofDailySnapshot(kv, env, day) {
  const threshold = getHofThreshold(env);
  const all = await getAllPublicItemsForRanking(kv, { includeScan: false, env, day });
  const hofItems = all
    .filter((it) => Number(it.totalLikes || 0) >= threshold)
    .sort((a, b) => Number(b.totalLikes || 0) - Number(a.totalLikes || 0) || Number(b.createdAt || 0) - Number(a.createdAt || 0));

  const payload = {
    ok: true,
    day,
    type: "hall_of_fame_daily_snapshot",
    generatedAt: Date.now(),
    hofThreshold: threshold,
    count: hofItems.length,
    items: hofItems,
  };
  const db=counterDb(env);
  if(db) {
    const out=await db.batch([
      d1Stmt(db,"INSERT INTO hof_snapshots(day,payload) VALUES(?,?) ON CONFLICT(day) DO NOTHING",day,JSON.stringify(payload)),
      d1Stmt(db,"SELECT payload FROM hof_snapshots WHERE day=?",day)
    ]);
    return JSON.parse(out[1].results[0].payload);
  }
  await kv.put(hofKeyByDay(day), JSON.stringify(payload));
  return payload;
}

async function readHofSnapshot(kv, env, day) {
  const db=counterDb(env);
  if(db) {
    const saved=await d1Stmt(db,"SELECT payload FROM hof_snapshots WHERE day=?",day).first();
    if(saved?.payload)return JSON.parse(saved.payload);
  }
  return kv.get(hofKeyByDay(day),"json");
}
async function ensureHofDailySnapshot(kv, env, day, { force = false, source = "api" } = {}) {
  const existing = await readHofSnapshot(kv,env,day);
  if (!force && existing && typeof existing === "object") {
    return { built: false, payload: { ...existing, ok: true }, snapshotExists: true, source };
  }
  const payload = await buildHofDailySnapshot(kv, env, day);
  return { built: true, payload, snapshotExists: false, source };
}

async function handleHofDaily(request, env, kv, { kvStats, requireAdmin }) {
  if (!kv) return json({ ok: false, error: "kv_not_bound" }, 500, kvStats);
  if (requireAdmin && !ensureAdmin(request, env)) {
    return json({ ok: false, error: "forbidden" }, 403, kvStats);
  }
  const url = new URL(request.url);
  const day = parseDayOrToday(url.searchParams.get("day"));
  const existing = await readHofSnapshot(kv,env,day);
  if (existing && typeof existing === "object") {
    return json({ ...existing, ok: true }, 200, kvStats);
  }
  if (requireAdmin) {
    return json({
      ok: true,
      day,
      type: "hall_of_fame_daily_snapshot_missing",
      snapshotExists: false,
      count: 0,
      hofThreshold: getHofThreshold(env),
    }, 200, kvStats);
  }
  const auto = await buildHofDailySnapshot(kv, env, day);
  return json(auto, 200, kvStats);
}

async function handleHofDailyBuild(request, env, kv, { kvStats }) {
  if (!kv) return json({ ok: false, error: "kv_not_bound" }, 500, kvStats);
  if (!ensureAdmin(request, env)) return json({ ok: false, error: "forbidden" }, 403, kvStats);
  const body = await request.json().catch(() => ({}));
  const day = parseDayOrToday(body?.day || new URL(request.url).searchParams.get("day"));
  const result = await ensureHofDailySnapshot(kv, env, day, { force: false, source: "manual" });
  const payload = result.payload || {};
  return json({
    ok: true,
    built: !!result.built,
    snapshotExists: true,
    day,
    count: Number(payload.count || 0),
    generatedAt: payload.generatedAt || Date.now(),
    hofThreshold: payload.hofThreshold || getHofThreshold(env),
  }, 200, kvStats);
}

async function handleUsagePing(request, _env, kv, { kvStats }) {
  if (!kv) return json({ ok: false, error: "kv_not_bound" }, 500, kvStats);
  const url = new URL(request.url);
  const body = await request.json().catch(() => ({}));
  const day = getJstDay();
  const reason = normalizeUsageReason(url.searchParams.get("r") || body?.reason || "");
  const deviceId =
    String(url.searchParams.get("d") || "").trim() ||
    String(body?.deviceId || "").trim() ||
    "anonymous";
  const normalizedDevice = deviceId.replace(/[^\w\-:.]/g, "_").slice(0, 128) || "anonymous";
  const seenKey = `${USAGE_SEEN_PREFIX}${day}:${normalizedDevice}`;
  const countKey = `${USAGE_COUNT_PREFIX}${day}`;

  if (reason === "weather_search") {
    await incrementUsageMetric(kv, day, "weather_search_count");
  }

  const seen = await kv.get(seenKey, "text");
  if (!seen) {
    const current = Number(await kv.get(countKey, "text")) || 0;
    const next = current + 1;
    await Promise.all([
      kv.put(seenKey, "1", { expirationTtl: 60 * 60 * 24 * 3 }),
      kv.put(countKey, String(next), { expirationTtl: 60 * 60 * 24 * 8 }),
    ]);
    return json({ ok: true, day, unique: true, dau: next, reason }, 200, kvStats);
  }
  const dau = Number(await kv.get(countKey, "text")) || 0;
  return json({ ok: true, day, unique: false, dau, reason }, 200, kvStats);
}

async function handleWeatherSearchSuccess(request, _env, kv, { kvStats }) {
  if (!kv) return json({ ok: false, error: "kv_not_bound" }, 500, kvStats);
  const day = getJstDay();
  const total = await incrementUsageMetric(kv, day, "weather_search_count");
  return json({ ok: true, day, weatherSearchCount: total }, 200, kvStats);
}

async function handleGeocodeProxy(request, { kvStats }) {
  const url = new URL(request.url);
  const q = String(url.searchParams.get("q") || "").trim();
  if (!q) return json({ ok: false, error: "q_required", results: [] }, 400, kvStats, request);

  const countRaw = Number(url.searchParams.get("count") || 5);
  const count = Number.isFinite(countRaw) ? Math.max(1, Math.min(10, Math.trunc(countRaw))) : 5;
  const lang = String(url.searchParams.get("lang") || "ja").trim() || "ja";

  const upstream = new URL("https://geocoding-api.open-meteo.com/v1/search");
  upstream.searchParams.set("name", q);
  upstream.searchParams.set("count", String(count));
  upstream.searchParams.set("language", lang);
  upstream.searchParams.set("format", "json");

  try {
    const res = await fetch(upstream.toString(), {
      method: "GET",
      cf: { cacheEverything: true, cacheTtl: 1800 },
    });
    if (!res.ok) throw new Error(`upstream_${res.status}`);
    const data = await res.json().catch(() => ({}));
    return json({
      ok: true,
      source: "open-meteo",
      results: Array.isArray(data?.results) ? data.results : [],
    }, 200, kvStats, request);
  } catch (e) {
    return json({
      ok: false,
      error: "upstream_failed",
      message: String(e?.message || e),
      results: [],
    }, 502, kvStats, request);
  }
}

function usageMetricKey(day, metric) {
  return `${USAGE_METRIC_PREFIX}${day}:${metric}`;
}

function normalizeUsageReason(value) {
  const v = String(value || "").trim().toLowerCase();
  if (v === "weather_search" || v === "wx_search" || v === "weather_search_count") return "weather_search";
  if (v === "dau_ping" || v === "wx_ok") return "dau_ping";
  return "other";
}

async function incrementUsageMetric(kv, day, metric, delta = 1) {
  const key = usageMetricKey(day, metric);
  const current = Number(await kv.get(key, "text")) || 0;
  const next = Math.max(0, current + Number(delta || 0));
  await kv.put(key, String(next), { expirationTtl: 60 * 60 * 24 * 8 });
  return next;
}

async function readUsageMetric(kv, day, metric) {
  return Number(await kv.get(usageMetricKey(day, metric), "text")) || 0;
}

async function handleAdminUsage(request, env, kv, { kvStats }) {
  if (!kv) return json({ ok: false, error: "kv_not_bound" }, 500, kvStats);
  if (!ensureAdmin(request, env)) return json({ ok: false, error: "forbidden" }, 403, kvStats);

  const url = new URL(request.url);
  const day = parseDayOrToday(url.searchParams.get("day"));
  const countKey = `${USAGE_COUNT_PREFIX}${day}`;
  const [dauToday, weatherSearchCount, weatherSearchesLegacy, likeCount, rankingFetches] = await Promise.all([
    Number(await kv.get(countKey, "text")) || 0,
    readUsageMetric(kv, day, "weather_search_count"),
    readUsageMetric(kv, day, "weather_searches"),
    readUsageMetric(kv, day, "likes"),
    readUsageMetric(kv, day, "ranking_fetches"),
  ]);
  const weatherSearches = Math.max(weatherSearchCount, weatherSearchesLegacy);

  return json({
    ok: true,
    day,
    dauToday,
    users: dauToday,
    weatherSearches,
    weatherSearchCount: weatherSearches,
    likes: likeCount,
    likeCount,
    rankingFetches,
    usage: {
      day,
      users: dauToday,
      weatherSearches,
      likes: likeCount,
      rankingFetches,
    },
  }, 200, kvStats);
}

function corsHeaders(request) {
  const origin = request?.headers?.get("origin") || "*";
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type,x-client-id,x-admin-key",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

function json(data, status = 200, kvStats = null, request = null) {
  if (kvStats) kvStats.status = status;
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...corsHeaders(request),
  };
  if (kvStats) {
    headers["x-kv-get"] = String(kvStats.get || 0);
    headers["x-kv-put"] = String(kvStats.put || 0);
    headers["x-kv-list"] = String(kvStats.list || 0);
    headers["x-kv-delete"] = String(kvStats.delete || 0);
    headers["x-kv-total"] = String((kvStats.get || 0) + (kvStats.put || 0) + (kvStats.list || 0) + (kvStats.delete || 0));
  }
  return new Response(JSON.stringify(data), {
    status,
    headers,
  });
}

function getJstDay(ts = Date.now()) {
  const jstMs = ts + 9 * 60 * 60 * 1000;
  return new Date(jstMs).toISOString().slice(0, 10);
}

function normalizeClientId(request, body) {
  const raw =
    String(body?.clientId || "").trim() ||
    String(request.headers.get("x-client-id") || "").trim() ||
    "anonymous";
  return raw.replace(/[^\w\-:.]/g, "_").slice(0, 128) || "anonymous";
}

function resolveLikeTarget(body) {
  const text = String(body?.text || "").trim();
  const mode = normalizeMode(body?.mode) || "trivia";
  const bucket = normalizeBucket(body?.bucket) ?? 0;
  const rawItemId = String(body?.id || body?.itemId || "").trim();
  const canonicalId = text ? makeDedupeKey(mode, bucket, text) : "";
  const itemId = rawItemId || canonicalId;
  if (!itemId || !text) return null;
  return { itemId, text, mode, bucket, canonicalId };
}

async function handleLike(request, env, ctx, kv, { kvStats }) {
  const url = new URL(request.url);
  let body = null;
  let target = null;
  let canonicalId = "";

  try {
    body = await request.json().catch(() => null);
    target = resolveLikeTarget(body);
    canonicalId = target?.canonicalId || "";

    console.log("[like] request", {
      path: url.pathname,
      method: request.method,
      body,
      id: target?.itemId || String(body?.id || body?.itemId || ""),
      text: target?.text || String(body?.text || ""),
      mode: target?.mode || normalizeMode(body?.mode) || null,
      bucket: target?.bucket ?? normalizeBucket(body?.bucket) ?? null,
      canonicalId,
    });

    if (!kv) {
      console.log("[like] kv_not_bound", { path: url.pathname, method: request.method });
      return json({ ok: false, error: "kv_not_bound" }, 500, kvStats, request);
    }

    if (!target) {
      console.log("[like] invalid_payload", { body });
      return json({ ok: false, error: "invalid_like_payload", detail: "id/itemId か text が不足しています" }, 400, kvStats, request);
    }

    canonicalId = target.canonicalId || makeDedupeKey(target.mode, target.bucket, target.text);

    const day = getJstDay();
    const clientId = normalizeClientId(request, body);
    const dedupeKey = `like:${day}:${clientId}:${canonicalId}`;
    const already = await kv.get(dedupeKey, "text");
    if (already) {
      const currentCanonTotal = Number((await kv.get(`likes_total_canon:${canonicalId}`, "text")) || 0);
      const currentCanonToday = Number((await kv.get(`likes:${day}:canon:${canonicalId}`, "text")) || 0);
      return json({ ok: true, liked: false, id: target.itemId, itemId: target.itemId, canonicalId, beforeTotal: currentCanonTotal, afterTotal: currentCanonTotal, delta: 0, debugIds: { incremented: [`likes_total_canon:${canonicalId}`], dayKey: `likes:${day}:canon:${canonicalId}`, dedupeKey }, total: currentCanonTotal, displayedLikeCount: currentCanonToday, totalLikeCount: currentCanonTotal, totalLikes: currentCanonTotal, today: currentCanonToday, todayLikeCount: currentCanonToday, likesToday: currentCanonToday, canonicalTotal: currentCanonTotal, hofThreshold: Number(env.HOF_THRESHOLD || 20) }, 200, kvStats, request);
    }

    const now = Date.now();
    const publicKey = `public:${target.itemId}`;
    let nextLikes = 1;
    let nextLikesToday = 1;
    let wrote = false;

    for (let attempt = 0; attempt < 3; attempt++) {
      const current = (await kv.get(publicKey, "json")) || {};
      const prevLikes = Number(current.likes || current.totalLikes || 0);
      const prevLikesToday = Number(current.likesToday || 0);
      nextLikes = prevLikes + 1;
      nextLikesToday = prevLikesToday + 1;

      const nextItem = { ...current, id: target.itemId, text: current.text || target.text, mode: normalizeMode(current.mode) || target.mode, bucket: normalizeBucket(current.bucket) ?? target.bucket, likes: nextLikes, totalLikes: nextLikes, likesToday: nextLikesToday, updatedAt: now };

      console.log("[like] kv_put before", { key: publicKey, nextLikes, nextLikesToday, attempt });
      await kv.put(publicKey, JSON.stringify(nextItem));
      const verify = (await kv.get(publicKey, "json")) || {};
      const storedLikes = Number(verify.likes || verify.totalLikes || 0);
      console.log("[like] kv_put after", { key: publicKey, storedLikes, attempt });
      if (storedLikes >= nextLikes) {
        wrote = true;
        break;
      }
    }

    await kv.put(dedupeKey, JSON.stringify({ id: target.itemId, day, clientId, at: now }), { expirationTtl: 60 * 60 * 24 * 2 });
    if (!wrote) {
      const latest = (await kv.get(publicKey, "json")) || {};
      nextLikes = Number(latest.likes || latest.totalLikes || nextLikes);
      nextLikesToday = Number(latest.likesToday || nextLikesToday);
    }

    snapshotCache = { at: 0, items: null };
    rankingCache.at = 0;
    const dailyCanonKey = `likes:${day}:canon:${canonicalId}`;
    const totalCanonKey = `likes_total_canon:${canonicalId}`;
    const beforeTotal = Number((await kv.get(totalCanonKey, "text")) || 0);

    console.log("[like] kv_put before", { key: dailyCanonKey, delta: 1 });
    console.log("[like] kv_put before", { key: totalCanonKey, delta: 1 });
    const [afterToday, afterTotal] = await Promise.all([
      incrementCounter(kv, dailyCanonKey, 1),
      incrementCounter(kv, totalCanonKey, 1),
    ]);
    console.log("[like] kv_put after", { key: dailyCanonKey, afterToday });
    console.log("[like] kv_put after", { key: totalCanonKey, afterTotal });
    const delta = afterTotal - beforeTotal;
    if (delta !== 1) {
      console.log("LIKE_DELTA_ANOMALY", { id: target.itemId, canonicalId, beforeTotal, afterTotal, delta });
    }

    await incrementUsageMetric(kv, day, "likes");

    ctx.waitUntil(runLikeHeavyTasks(env, target, now).catch((e) => {
      console.log(`[warn] runLikeHeavyTasks failed id=${target.itemId}: ${e?.message || e}`);
    }));

    return json({ ok: true, liked: true, id: target.itemId, itemId: target.itemId, canonicalId, beforeTotal, afterTotal, delta, debugIds: { incremented: [totalCanonKey], dayKey: dailyCanonKey, legacyReadOnly: { publicKey } }, total: afterTotal, displayedLikeCount: afterToday, totalLikeCount: afterTotal, totalLikes: afterTotal, today: afterToday, todayLikeCount: afterToday, likesToday: afterToday, canonicalTotal: afterTotal, hofThreshold: Number(env.HOF_THRESHOLD || 20) }, 200, kvStats, request);
  } catch (e) {
    console.error("[like] failed", {
      path: url.pathname,
      method: request.method,
      body,
      id: target?.itemId || String(body?.id || body?.itemId || ""),
      text: target?.text || String(body?.text || ""),
      mode: target?.mode || normalizeMode(body?.mode) || null,
      bucket: target?.bucket ?? normalizeBucket(body?.bucket) ?? null,
      canonicalId: canonicalId || target?.canonicalId || null,
      error: e?.stack || e?.message || String(e),
    });
    return json({ ok: false, error: "like_failed", detail: String(e?.message || e) }, 500, kvStats, request);
  }
}


async function incrementCounter(kv, key, delta = 1) {
  const current = Number((await kv.get(key, "text")) || 0);
  const next = current + Number(delta || 0);
  await kv.put(key, String(next));
  return next;
}

async function runLikeHeavyTasks(env, target, nowTs) {
  const kv = getKv(env);
  if (!kv) return;

  const day = getJstDay(nowTs);
  const canonicalKey = `agg:canonical:pending:${target.mode}:${target.bucket}:${target.itemId}`;
  const rankingKey = `agg:ranking:pending:${target.mode}:${day}`;
  const hofKey = `agg:hof:pending:${target.mode}:${day}`;

  const [canonicalExists, rankingExists, hofExists] = await Promise.all([
    kv.get(canonicalKey, "text"),
    kv.get(rankingKey, "text"),
    kv.get(hofKey, "text"),
  ]);

  const tasks = [];

  if (!canonicalExists) {
    tasks.push(kv.put(canonicalKey, JSON.stringify({
      id: target.itemId,
      text: target.text,
      mode: target.mode,
      bucket: target.bucket,
      at: nowTs,
    })));
  }

  if (!rankingExists) {
    tasks.push(kv.put(rankingKey, JSON.stringify({
      id: target.itemId,
      mode: target.mode,
      day,
      at: nowTs,
    })));
  }

  if (!hofExists) {
    tasks.push(kv.put(hofKey, JSON.stringify({
      id: target.itemId,
      mode: target.mode,
      day,
      at: nowTs,
    })));
  }

  if (tasks.length) {
    await Promise.all(tasks);
  }
}


// 1,000-user candidate: D1 is the authoritative store of mutable counters.
// KV continues to serve the catalog/index and historical HOF snapshots.
function counterDb(env) {
  return String(env?.COUNTERS_D1_ENABLED || "") === "true" ? env.COUNTERS_D1 : null;
}
function d1Stmt(db, sql, ...params) {
  const stmt = db.prepare(sql);
  return params.length ? stmt.bind(...params) : stmt;
}
function nCount(value) {
  return Math.max(0, Math.trunc(Number(value) || 0));
}
async function overlayD1Counts(env, catalog, day, mode, bucket, includeStatic) {
  const db = counterDb(env);
  const m = normalizeMode(mode), b = normalizeBucket(bucket);
  const filters = [], args = [day];
  if (m) { filters.push("t.mode=?"); args.push(m); }
  if (b !== null) { filters.push("t.bucket=?"); args.push(b); }
  const q = "SELECT t.*, COALESCE(d.total,0) AS today FROM like_totals t LEFT JOIN like_daily d ON d.canonical_id=t.canonical_id AND d.day=?" +
    (filters.length ? " WHERE " + filters.join(" AND ") : "");
  const result = await d1Stmt(db, q, ...args).all();
  const counters = new Map((result.results || []).map(row => [row.canonical_id, row]));
  const used = new Set();
  function patched(it, row) {
    if (!row) return it;
    const total = nCount(row.total), today = nCount(row.today);
    return { ...it, canonicalId: row.canonical_id, likes: total, totalLikes: total, totalLikeCount: total,
      likesToday: today, todayLikeCount: today, canonicalTotal: total, hof: total >= getHofThreshold(env) };
  }
  const items = relaxedFilter(catalog, m, b).map(it => {
    const key = makeDedupeKey(it.mode, it.bucket, it.text);
    const row = counters.get(key);
    if (row) used.add(key);
    // Historical daily counts are authoritative only when dated in D1; no accidental carry-over.
    return row ? patched(it,row) : { ...it, likesToday: 0, todayLikeCount: 0 };
  });
  if (includeStatic) for (const row of counters.values()) {
    // A static metaphor can receive its first vote before a public KV index entry exists.
    // Never resurrect a previously deleted public submission.
    if (used.has(row.canonical_id) || !["base","json"].includes(row.source) || (!row.total && !row.today)) continue;
    items.push(patched({ id:row.item_id, text:row.text, mode:row.mode, bucket:row.bucket,
      penName:row.pen_name, source:row.source, createdAt:0 }, row));
  }
  return items;
}
function mergeRankingByCanonical(items) {
  const map = new Map();
  for (const raw of items) {
    const it = normalizeRankingEntry(raw);
    if (!it || !it.text || isNgText(it.text) || hasMismatchedPercent(it.text,it.bucket) || hasHard100PercentMismatch(it.text,it.bucket)) continue;
    const k = makeDedupeKey(it.mode,it.bucket,it.text);
    const cur = map.get(k);
    if (!cur) { map.set(k, it); continue; }
    // Same metaphor on several legacy IDs: do not sum duplicate snapshots.
    const winner = it.createdAt > cur.createdAt ? it : cur;
    map.set(k,{ ...winner, likes: Math.max(cur.likes,it.likes), totalLikes: Math.max(cur.totalLikes,it.totalLikes),
      hof: cur.hof || it.hof, penName: winner.penName || cur.penName || it.penName });
  }
  return Array.from(map.values());
}
async function handleD1Like(request, env, kvStats) {
  const db = counterDb(env), body = await request.json().catch(() => null);
  const t = resolveLikeTarget(body);
  if (!t || t.text.length > 500 || t.itemId.length > 600 || isNgText(t.text) || hasMismatchedPercent(t.text,t.bucket) || hasHard100PercentMismatch(t.text,t.bucket)) {
    return json({ok:false,error:"invalid_like_payload"},400,kvStats,request);
  }
  const day = getJstDay(), client = normalizeClientId(request,body);
  if (client === "anonymous") return json({ok:false,error:"client_id_required"},400,kvStats,request);
  const source = ["base","json","public"].includes(body?.source) ? body.source : (t.itemId.startsWith("t_") ? "base" : "public");
  // Guarded INSERTs and trigger are one D1 transaction. At most 10 unique votes/device/JST day.
  // Duplicate retry must be a successful no-op, including after reaching the cap.
  const allowed = "(SELECT COUNT(*) FROM like_events WHERE day=? AND client_id=?) < 10";
  const notDuplicate = "NOT EXISTS(SELECT 1 FROM like_events WHERE day=? AND client_id=? AND canonical_id=?)";
  const statements = [
    d1Stmt(db,"SELECT total FROM like_totals WHERE canonical_id=?",t.canonicalId),
    d1Stmt(db,"INSERT INTO like_totals(canonical_id,item_id,mode,bucket,text,source,pen_name,total) SELECT ?,?,?,?,?,?,?,0 WHERE "+
      allowed+" AND "+notDuplicate+" ON CONFLICT(canonical_id) DO NOTHING",
      t.canonicalId,t.itemId,t.mode,t.bucket,t.text,source,typeof body?.penName==="string"?body.penName.slice(0,80):null,day,client,day,client,t.canonicalId),
    d1Stmt(db,"INSERT INTO like_events(day,client_id,canonical_id,live) SELECT ?,?,?,1 WHERE "+allowed+" AND "+notDuplicate+
      " ON CONFLICT(day,client_id,canonical_id) DO NOTHING RETURNING canonical_id",day,client,t.canonicalId,day,client,day,client,t.canonicalId),
    d1Stmt(db,"SELECT 1 AS found FROM like_events WHERE day=? AND client_id=? AND canonical_id=?",day,client,t.canonicalId),
    d1Stmt(db,"SELECT t.total,COALESCE(d.total,0) AS today FROM like_totals t LEFT JOIN like_daily d ON d.canonical_id=t.canonical_id AND d.day=? WHERE t.canonical_id=?",day,t.canonicalId)
  ];
  const [before,_seed,insert,seen,after] = await db.batch(statements);
  const added = !!insert.results?.length;
  if (!added && !seen.results?.length) return json({ok:false,error:"like_limit",detail:"like limit"},429,kvStats,request);
  const total = nCount(after.results?.[0]?.total), today = nCount(after.results?.[0]?.today);
  return json({ok:true,liked:added,id:t.itemId,itemId:t.itemId,canonicalId:t.canonicalId,
    beforeTotal:nCount(before.results?.[0]?.total),afterTotal:total,delta:added?1:0,total,
    displayedLikeCount:today,totalLikeCount:total,totalLikes:total,today,todayLikeCount:today,
    likesToday:today,canonicalTotal:total,hof:total>=getHofThreshold(env),hofThreshold:getHofThreshold(env)},200,kvStats,request);
}
function d1MetricStatement(db,day,metric,delta=1) {
  return d1Stmt(db,"INSERT INTO usage_metrics(day,metric,total) VALUES(?,?,?) ON CONFLICT(day,metric) DO UPDATE SET total=MAX(0,total+excluded.total) RETURNING total",day,metric,delta);
}
async function recordRankingMetric(env,kv,day) {
  const db = counterDb(env);
  if (!db) return incrementUsageMetric(kv,day,"ranking_fetches");
  // Analytics must not prevent weather/rank UI display if telemetry fails.
  try { await d1MetricStatement(db,day,"ranking_fetches").run(); } catch(e) { console.warn("[metrics] ranking",String(e?.message||e)); }
}
async function handleD1UsagePing(request,env,kvStats) {
  const db=counterDb(env), url=new URL(request.url), body=await request.json().catch(()=>({}));
  const day=getJstDay(), reason=normalizeUsageReason(url.searchParams.get("r")||body?.reason||"");
  const raw=String(url.searchParams.get("d")||body?.deviceId||"anonymous");
  const device=raw.trim().replace(/[^\w\-:.]/g,"_").slice(0,128)||"anonymous";
  const stmts=[d1Stmt(db,"INSERT INTO usage_seen(day,device_id,live) VALUES(?,?,1) ON CONFLICT(day,device_id) DO NOTHING RETURNING device_id",day,device)];
  if(reason==="weather_search") stmts.push(d1MetricStatement(db,day,"weather_search_count"));
  stmts.push(d1Stmt(db,"SELECT total FROM usage_metrics WHERE day=? AND metric='users'",day));
  const out=await db.batch(stmts);
  return json({ok:true,day,unique:!!out[0].results?.length,dau:nCount(out[out.length-1].results?.[0]?.total),reason},200,kvStats,request);
}
async function handleD1WeatherSearch(request,env,kvStats) {
  const day=getJstDay(), out=await d1MetricStatement(counterDb(env),day,"weather_search_count").all();
  return json({ok:true,day,weatherSearchCount:nCount(out.results?.[0]?.total)},200,kvStats,request);
}
async function handleD1AdminUsage(request,env,kvStats) {
  if(!ensureAdmin(request,env)) return json({ok:false,error:"forbidden"},403,kvStats,request);
  const day=parseDayOrToday(new URL(request.url).searchParams.get("day"));
  const out=await d1Stmt(counterDb(env),"SELECT metric,total FROM usage_metrics WHERE day=?",day).all();
  const map=new Map((out.results||[]).map(x=>[x.metric,nCount(x.total)]));
  const dauToday=map.get("users")||0, weatherSearches=Math.max(map.get("weather_search_count")||0,map.get("weather_searches")||0),
    likes=map.get("likes")||0, rankingFetches=map.get("ranking_fetches")||0;
  return json({ok:true,day,dauToday,users:dauToday,weatherSearches,weatherSearchCount:weatherSearches,
    likes,likeCount:likes,rankingFetches,usage:{day,users:dauToday,weatherSearches,likes,rankingFetches}},200,kvStats,request);
}

async function handleForecastProxy(request, { kvStats }) {
  const url = new URL(request.url);
  const a=url.searchParams.get("lat"), b=url.searchParams.get("lon");
  const lat=Number(a),lon=Number(b);
  if(a===null||b===null||!a.trim()||!b.trim()||!Number.isFinite(lat)||!Number.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180) {
    return json({ok:false,error:"invalid_coordinates"},400,kvStats,request);
  }
  const upstream=new URL("https://api.open-meteo.com/v1/forecast");
  upstream.searchParams.set("latitude",String(lat));
  upstream.searchParams.set("longitude",String(lon));
  upstream.searchParams.set("hourly","precipitation_probability");
  upstream.searchParams.set("timezone","auto");
  upstream.searchParams.set("forecast_days","2");
  try {
    const res=await fetch(upstream.toString(),{method:"GET",cf:{cacheEverything:true,cacheTtlByStatus:{"200-299":300,"400-599":0}}});
    if(!res.ok)return json({ok:false,error:"forecast_upstream",status:res.status},res.status===429?429:502,kvStats,request);
    const data=await res.json();
    if(!Array.isArray(data.hourly?.time)||!Array.isArray(data.hourly?.precipitation_probability))throw new Error("invalid_forecast");
    kvStats.status=200;
    return new Response(JSON.stringify(data),{status:200,headers:{"content-type":"application/json; charset=utf-8","cache-control":"public,max-age=60",...corsHeaders(request)}});
  } catch(e) { return json({ok:false,error:"forecast_unavailable"},502,kvStats,request); }
}
