(() => {
  "use strict";

  const CHEAPSHARK_API = "https://www.cheapshark.com/api/1.0";
  const CHEAPSHARK_REDIRECT = "https://www.cheapshark.com/redirect?dealID=";
  const FRANKFURTER_RATE_URL = "https://api.frankfurter.dev/v2/rate/usd/twd";
  const MYMEMORY_API = "https://api.mymemory.translated.net/get";
  const STORE_NAMES = { "1": "Steam", "25": "Epic Games Store" };
  const REVIEW_DESC_ZH = {
    "overwhelmingly positive": { label: "壓倒性好評", cls: "rev-best" },
    "very positive":           { label: "極度好評",   cls: "rev-pos" },
    "positive":                { label: "好評",       cls: "rev-pos" },
    "mostly positive":         { label: "大多好評",   cls: "rev-mpos" },
    "mixed":                   { label: "褒貶不一",   cls: "rev-mix" },
    "mostly negative":         { label: "大多負評",   cls: "rev-neg" },
    "negative":                { label: "負評",       cls: "rev-neg" },
    "very negative":           { label: "極度負評",   cls: "rev-bad" },
    "overwhelmingly negative": { label: "壓倒性負評", cls: "rev-bad" },
  };

  const PAGE_SIZE = 24;
  const MAX_COMPARE = 3;
  const STORAGE_KEY_WISHLIST = "pcgf_wishlist_v1";
  const STORAGE_KEY_BUDGET = "pcgf_budget_v1";
  const STORAGE_KEY_CURRENCY = "pcgf_currency_v1";

  const state = {
    tab: "catalog", // "catalog" | "deals" | "charts"
    games: [],
    gamesById: new Map(),
    updatedAt: null,
    currency: "USD", // "USD" | "TWD"
    fxRate: null,
    fxDate: null,
    fxStatus: "載入匯率中...",
    // Catalog filters
    search: "",
    preferredStore: "all", // "all" | "steam" | "epic"
    selectedOS: new Set(),
    selectedGenres: new Set(),
    timeFilter: "all", // "all" | "short" | "medium" | "long" | "has_ttb"
    releaseFilter: "all", // "all" | "1y" | "3y" | "classic"
    minStars: 0,
    demoOnly: false,
    autoTranslate: true,
    translationCache: new Map(),
    catalogSort: "popular", // "popular" | "rating" | "recent" | "ttb_asc" | "ttb_desc" | "name"
    catalogPage: 0,
    // Featured carousel
    featuredItems: [],
    featuredDeals: [],
    featuredIndex: 0,
    featuredTimer: null,
    featuredPaused: false,
    // Deals state
    deals: [],
    dealsLoading: false,
    dealsError: "",
    dealsPage: 0,
    dealsTotalPages: 1,
    dealsSearch: "",
    dealsStore: "1,25", // "1,25" | "1" | "25"
    dealsSort: "DealRating",
    dealsUpperPrice: "50",
    dealsOnSale: true,
    dealsMinSteam: "0",
    dealsMinMeta: "0",
    dealsMaxAge: "",
    dealsAAA: false,
    dealsCache: new Map(),
    dealsCooldownUntil: 0,
    // Steam / Epic price lookup caches
    steamDealsByAppId: new Map(),
    epicDealsByTitle: new Map(),
    priceLookupLoading: false,
    // Comparison & Wishlist
    compareList: [],
    wishlist: [],
    budgetUsd: 60,
    // Charts
    chartA: null,
    chartB: null,
    // Current detail modal game
    currentDetailItem: null,
    storageOk: true,
  };

  // ---------- Safe Storage & Utilities ----------
  function safeStorageGet(key) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      state.storageOk = false;
      return null;
    }
  }

  function safeStorageSet(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      state.storageOk = false;
    }
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function safeHttpUrl(url) {
    if (!url || typeof url !== "string") return "";
    try {
      const parsed = new URL(url);
      return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
    } catch {
      return "";
    }
  }

  function normalizeTitle(str) {
    return String(str ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.classList.add("hidden"), 2800);
  }

  function getPlaytimeHours(game) {
    const ttb = game?.time_to_beat_hours;
    if (!ttb) return null;
    if (typeof ttb.normally === "number" && ttb.normally > 0) return ttb.normally;
    if (typeof ttb.hastily === "number" && ttb.hastily > 0) return ttb.hastily;
    if (typeof ttb.completely === "number" && ttb.completely > 0) return ttb.completely;
    return null;
  }

  function scoreToStars(score100) {
    if (typeof score100 !== "number" || Number.isNaN(score100) || score100 <= 0) return null;
    return Math.round((score100 / 20) * 10) / 10;
  }

  function renderStarsText(stars5) {
    if (stars5 === null) return "☆☆☆☆☆";
    const full = Math.round(stars5);
    return `${"★".repeat(Math.max(0, Math.min(5, full)))}${"☆".repeat(Math.max(0, 5 - full))}`;
  }

  function formatOsLabel(os) {
    if (os === "windows") return "Win";
    if (os === "mac") return "Mac";
    if (os === "linux") return "Linux";
    return os;
  }

  function formatMoney(usdValue) {
    const num = Number(usdValue);
    if (!Number.isFinite(num)) return "—";
    if (num <= 0) return "免費";
    if (state.currency === "TWD" && state.fxRate) {
      const twd = Math.round(num * state.fxRate);
      return `NT$${twd.toLocaleString("zh-TW")}`;
    }
    return `$${num.toFixed(2)}`;
  }

  function formatTimestampDate(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return "未知";
    return new Date(n * 1000).toLocaleDateString("zh-TW");
  }

  function getDirectStoreUrl({ storeId, steamAppId, name, steamUrl, epicUrl }) {
    const cleanSteam = safeHttpUrl(steamUrl);
    const cleanEpic = safeHttpUrl(epicUrl);
    const encodedName = encodeURIComponent(name || "");

    if (String(storeId) === "1") {
      if (steamAppId) return `https://store.steampowered.com/app/${encodeURIComponent(steamAppId)}/`;
      if (cleanSteam) return cleanSteam;
      return `https://store.steampowered.com/search/?term=${encodedName}`;
    }
    if (String(storeId) === "25") {
      if (cleanEpic) return cleanEpic;
      return `https://store.epicgames.com/zh-Hant/browse?q=${encodedName}`;
    }
    if (steamAppId) return `https://store.steampowered.com/app/${encodeURIComponent(steamAppId)}/`;
    return cleanSteam || cleanEpic || "";
  }

  // ---------- Review Badges & Translation ----------
  function hasChinese(text) {
    return /[\u4e00-\u9fff]/.test(String(text || ""));
  }

  function tierFromPct(pct, count = 0) {
    if (pct >= 95 && count >= 500) return { label: "壓倒性好評", cls: "rev-best" };
    if (pct >= 80 && count >= 50) return { label: "極度好評", cls: "rev-pos" };
    if (pct >= 80) return { label: "好評", cls: "rev-pos" };
    if (pct >= 70) return { label: "大多好評", cls: "rev-mpos" };
    if (pct >= 40) return { label: "褒貶不一", cls: "rev-mix" };
    if (pct >= 20) return { label: "大多負評", cls: "rev-neg" };
    if (count >= 500) return { label: "壓倒性負評", cls: "rev-bad" };
    if (count >= 50) return { label: "極度負評", cls: "rev-bad" };
    return { label: "負評", cls: "rev-neg" };
  }

  function getReviewBadge(item) {
    const desc = String(item?.steamReviewDesc || item?.steamRatingText || "").trim().toLowerCase();
    const steamPct = item?.steamReviewPct ?? item?.steamRatingPercent ?? null;
    const steamCnt = item?.steamReviewCount ?? item?.steamRatingCount ?? 0;
    if (desc && REVIEW_DESC_ZH[desc]) {
      return { ...REVIEW_DESC_ZH[desc], pct: steamPct, count: steamCnt, tooltip: "Steam 整體評價" };
    }
    if (typeof steamPct === "number" && steamPct > 0) {
      return { ...tierFromPct(steamPct, steamCnt), pct: steamPct, count: steamCnt, tooltip: "依 Steam 好評率計算" };
    }
    if (typeof item?.rating100 === "number" && item.rating100 > 0) {
      const cnt = item.ratingCount || 0;
      return { ...tierFromPct(item.rating100, cnt), pct: Math.round(item.rating100), count: cnt, tooltip: "依 IGDB 綜合評分換算" };
    }
    return { label: "暫無評價", cls: "rev-none", pct: null, count: 0, tooltip: "" };
  }

  function renderReviewBadgeHtml(item) {
    const b = getReviewBadge(item);
    return `<span class="review-badge ${b.cls}" title="${escapeHtml(b.tooltip)}">${escapeHtml(b.label)}</span>`;
  }

  function googleTranslateUrl(text) {
    return `https://translate.google.com/?sl=en&tl=zh-TW&text=${encodeURIComponent(String(text || "").slice(0, 600))}&op=translate`;
  }

  async function translateToZhTw(text) {
    const raw = String(text || "").trim();
    if (!raw || hasChinese(raw)) return raw;
    const trimmed = raw.slice(0, 400);
    if (state.translationCache.has(trimmed)) return state.translationCache.get(trimmed);
    try {
      const url = `${MYMEMORY_API}?q=${encodeURIComponent(trimmed)}&langpair=en|zh-TW`;
      const res = await fetch(url);
      if (!res.ok) return null;
      const data = await res.json();
      const translated = data?.responseData?.translatedText;
      if (!translated || /MYMEMORY WARNING/i.test(translated)) return null;
      state.translationCache.set(trimmed, translated);
      return translated;
    } catch {
      return null;
    }
  }

  // ---------- Unified Item Adapters ----------
  function catalogKey(gameId) {
    return `igdb:${gameId}`;
  }

  function dealKey(dealId) {
    return `deal:${dealId}`;
  }

  function findMatchingIgdbGame(steamAppId, title) {
    if (steamAppId) {
      const sid = String(steamAppId);
      const foundById = state.games.find((g) => g.steam_app_id && String(g.steam_app_id) === sid);
      if (foundById) return foundById;
    }
    const norm = normalizeTitle(title);
    if (!norm) return null;
    return state.games.find((g) => normalizeTitle(g.name) === norm) || null;
  }

  function gameToUnified(game) {
    const steamAppId = game.steam_app_id ? String(game.steam_app_id) : "";
    const normName = normalizeTitle(game.name);
    const steamDeal = (steamAppId ? state.steamDealsByAppId.get(steamAppId) : null)
      || state.steamDealsByAppId.get(`title:${normName}`)
      || null;
    const epicDeal = state.epicDealsByTitle.get(normName) || null;
    const sdPct = Number(steamDeal?.steamRatingPercent);
    const steamReviewPct = typeof game.steam_review_pct === "number"
      ? game.steam_review_pct
      : (Number.isFinite(sdPct) && sdPct > 0 ? sdPct : null);
    const steamReviewCount = game.steam_review_count || Number(steamDeal?.steamRatingCount) || 0;
    const steamReviewDesc = game.steam_review_desc || steamDeal?.steamRatingText || "";

    return {
      key: catalogKey(game.id),
      type: "igdb",
      id: game.id,
      name: game.name || "未命名遊戲",
      nameZh: game.name_zh || "",
      cover: safeHttpUrl(game.cover_url),
      headerImage: safeHttpUrl(game.header_image),
      summary: game.summary || "",
      summaryZh: game.summary_zh || "",
      genres: Array.isArray(game.genres) ? game.genres : [],
      platforms: Array.isArray(game.platforms) ? game.platforms : [],
      releaseDate: game.release_date || "",
      releaseTs: game.release_ts || 0,
      rating100: typeof game.total_rating === "number" ? game.total_rating : null,
      ratingCount: game.total_rating_count || 0,
      ttb: game.time_to_beat_hours || null,
      similarIds: Array.isArray(game.similar_ids) ? game.similar_ids : [],
      steamAppId,
      steamUrl: safeHttpUrl(game.steam_url),
      epicUrl: safeHttpUrl(game.epic_url),
      steamDeal,
      epicDeal,
      hasDemo: typeof game.has_demo === "boolean" ? game.has_demo : null,
      demoUrl: safeHttpUrl(game.demo_url),
      steamReviewDesc,
      steamReviewPct,
      steamReviewCount,
      steamReviews: Array.isArray(game.steam_reviews) ? game.steam_reviews : [],
    };
  }

  function dealToUnified(deal) {
    const storeId = String(deal.storeID || "");
    const steamPct = Number(deal.steamRatingPercent);
    const meta = Number(deal.metacriticScore);
    const rating100 = steamPct > 0 ? steamPct : meta > 0 ? meta : null;
    const salePrice = Number(deal.salePrice);
    const normalPrice = Number(deal.normalPrice);
    const savings = Number(deal.savings);
    const matchIgdb = findMatchingIgdbGame(deal.steamAppID, deal.title);
    const steamAppId = deal.steamAppID ? String(deal.steamAppID) : "";
    const steamUrl = safeHttpUrl(matchIgdb?.steam_url);
    const epicUrl = safeHttpUrl(matchIgdb?.epic_url);
    const redirectUrl = `${CHEAPSHARK_REDIRECT}${encodeURIComponent(deal.dealID)}`;
    const storeUrl = getDirectStoreUrl({
      storeId,
      steamAppId,
      name: deal.title || "",
      steamUrl,
      epicUrl,
    });

    return {
      key: dealKey(deal.dealID),
      type: "deal",
      dealID: deal.dealID,
      storeId,
      storeName: STORE_NAMES[storeId] || `商店 #${storeId}`,
      name: deal.title || "未命名遊戲",
      nameZh: matchIgdb?.name_zh || "",
      cover: matchIgdb ? safeHttpUrl(matchIgdb.cover_url) : safeHttpUrl(deal.thumb),
      headerImage: safeHttpUrl(matchIgdb?.header_image),
      thumb: safeHttpUrl(deal.thumb),
      salePrice: Number.isFinite(salePrice) ? salePrice : null,
      normalPrice: Number.isFinite(normalPrice) ? normalPrice : null,
      isOnSale: deal.isOnSale === "1",
      savings: Number.isFinite(savings) ? savings : 0,
      dealRating: Number(deal.dealRating) || 0,
      steamRatingText: deal.steamRatingText || "",
      steamRatingPercent: steamPct > 0 ? steamPct : null,
      steamRatingCount: Number(deal.steamRatingCount) || 0,
      metacriticScore: meta > 0 ? meta : null,
      steamAppId,
      steamUrl,
      epicUrl,
      storeUrl: safeHttpUrl(storeUrl),
      releaseTs: Number(deal.releaseDate) || 0,
      releaseDate: Number(deal.releaseDate) > 0 ? formatTimestampDate(deal.releaseDate) : "",
      lastChangeTs: Number(deal.lastChange) || 0,
      redirectUrl,
      rating100,
      genres: matchIgdb?.genres || [],
      platforms: matchIgdb?.platforms || [],
      ttb: matchIgdb?.time_to_beat_hours || null,
      summary: matchIgdb?.summary || "",
      summaryZh: matchIgdb?.summary_zh || "",
      similarIds: matchIgdb?.similar_ids || [],
      igdbId: matchIgdb?.id || null,
      hasDemo: typeof matchIgdb?.has_demo === "boolean" ? matchIgdb.has_demo : null,
      demoUrl: safeHttpUrl(matchIgdb?.demo_url),
      steamReviewDesc: deal.steamRatingText || matchIgdb?.steam_review_desc || "",
      steamReviewPct: steamPct > 0 ? steamPct : (matchIgdb?.steam_review_pct ?? null),
      steamReviewCount: Number(deal.steamRatingCount) || matchIgdb?.steam_review_count || 0,
      steamReviews: Array.isArray(matchIgdb?.steam_reviews) ? matchIgdb.steam_reviews : [],
      rawDeal: deal,
    };
  }

  function resolveUnifiedByKey(key) {
    if (key.startsWith("igdb:")) {
      const id = Number(key.slice(5));
      const g = state.gamesById.get(id);
      return g ? gameToUnified(g) : null;
    }
    if (key.startsWith("deal:")) {
      const did = key.slice(5);
      const d = state.deals.find((x) => x.dealID === did)
        || state.featuredDeals.find((x) => x.dealID === did);
      if (d) return dealToUnified(d);
      const w = state.wishlist.find((x) => x.key === key);
      return w || null;
    }
    return null;
  }

  // ---------- Persistence ----------
  function loadLocalPrefs() {
    const savedCur = safeStorageGet(STORAGE_KEY_CURRENCY);
    if (savedCur === "TWD" || savedCur === "USD") state.currency = savedCur;

    const savedBudget = Number(safeStorageGet(STORAGE_KEY_BUDGET));
    if (Number.isFinite(savedBudget) && savedBudget > 0) state.budgetUsd = savedBudget;

    const savedList = safeStorageGet(STORAGE_KEY_WISHLIST);
    if (savedList) {
      try {
        const parsed = JSON.parse(savedList);
        if (Array.isArray(parsed)) state.wishlist = parsed;
      } catch {
        state.wishlist = [];
      }
    }
    updateWishlistBadge();
  }

  function saveWishlist() {
    safeStorageSet(STORAGE_KEY_WISHLIST, JSON.stringify(state.wishlist));
    updateWishlistBadge();
  }

  function updateWishlistBadge() {
    const el = document.getElementById("wishlistCount");
    if (el) el.textContent = String(state.wishlist.length);
  }

  // ---------- API Fetchers ----------
  async function loadGamesData() {
    const statusDot = document.getElementById("dbStatusDot");
    const statusText = document.getElementById("dbStatusText");
    try {
      const res = await fetch("./data/games.json", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.games = Array.isArray(data.games) ? data.games : [];
      state.gamesById.clear();
      state.games.forEach((g) => state.gamesById.set(g.id, g));
      state.updatedAt = data.updated_at || null;
      const updatedStr = state.updatedAt ? new Date(state.updatedAt).toLocaleString("zh-TW") : "未知";
      const demoCount = state.games.filter((g) => g.has_demo === true).length;
      if (statusDot) statusDot.className = "status-dot";
      if (statusText) {
        statusText.textContent = `IGDB 資料庫：共 ${state.games.length} 款 PC 遊戲（含 ${demoCount} 款有 Demo，更新：${updatedStr}）`;
      }
      buildGenreChips();
      initFeaturedCarousel();
      renderCurrentTab();
    } catch (err) {
      if (statusDot) statusDot.className = "status-dot err";
      if (statusText) statusText.textContent = `資料庫讀取失敗：${err.message}`;
      const grid = document.getElementById("catalogGrid");
      if (grid) {
        grid.innerHTML = `<div class="empty-state">無法讀取 data/games.json（${escapeHtml(err.message)}），請確認 GitHub Actions 已產生資料檔。</div>`;
      }
    }
  }

  async function loadFxRate() {
    const el = document.getElementById("fxStatusText");
    try {
      const res = await fetch(FRANKFURTER_RATE_URL);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (typeof data.rate === "number" && data.rate > 0) {
        state.fxRate = data.rate;
        state.fxDate = data.date || "";
        state.fxStatus = `匯率 1 USD ≈ ${data.rate.toFixed(2)} TWD（${data.date || "最新參考"}）`;
        if (el) el.textContent = state.fxStatus;
        syncCurrencyButton();
        renderCurrentTab();
      } else {
        throw new Error("格式異常");
      }
    } catch {
      state.fxRate = null;
      if (state.currency === "TWD") state.currency = "USD";
      state.fxStatus = "匯率暫時無法取得（目前僅顯示 USD）";
      if (el) el.textContent = state.fxStatus;
      syncCurrencyButton();
    }
  }

  function syncCurrencyButton() {
    const btn = document.getElementById("currencyToggle");
    if (!btn) return;
    btn.textContent = state.currency === "TWD" ? "幣別：NT$ TWD" : "幣別：$ USD";
    btn.disabled = !state.fxRate && state.currency === "USD";
  }

  async function fetchCheapSharkJson(pathWithQuery) {
    const now = Date.now();
    if (now < state.dealsCooldownUntil) {
      const waitSec = Math.ceil((state.dealsCooldownUntil - now) / 1000);
      throw new Error(`API 冷卻中，請於 ${waitSec} 秒後再試（HTTP 429）。`);
    }
    const url = `${CHEAPSHARK_API}${pathWithQuery}`;
    const res = await fetch(url);
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("Retry-After")) || 30;
      state.dealsCooldownUntil = Date.now() + retryAfter * 1000;
      throw new Error(`請求過於頻繁（HTTP 429），請等待 ${retryAfter} 秒後再試。`);
    }
    if (!res.ok) throw new Error(`CheapShark HTTP ${res.status}`);
    const data = await res.json();
    return {
      data,
      totalPages: Number(res.headers.get("X-Total-Page-Count")) || 0,
    };
  }

  async function fetchLiveDeals(pageOverride = null) {
    if (pageOverride !== null) state.dealsPage = pageOverride;
    const params = new URLSearchParams();
    params.set("storeID", state.dealsStore);
    params.set("pageNumber", String(state.dealsPage));
    params.set("pageSize", "24");
    params.set("sortBy", state.dealsSort);
    params.set("upperPrice", state.dealsUpperPrice);
    if (state.dealsOnSale) params.set("onSale", "1");
    if (state.dealsSearch.trim()) params.set("title", state.dealsSearch.trim());
    if (Number(state.dealsMinSteam) > 0) params.set("steamRating", state.dealsMinSteam);
    if (Number(state.dealsMinMeta) > 0) params.set("metacritic", state.dealsMinMeta);
    if (Number(state.dealsMaxAge) > 0) params.set("maxAge", state.dealsMaxAge);
    if (state.dealsAAA) params.set("AAA", "1");

    const qs = `/deals?${params.toString()}`;
    if (state.dealsCache.has(qs)) {
      const cached = state.dealsCache.get(qs);
      state.deals = cached.deals;
      state.dealsTotalPages = cached.totalPages;
      state.dealsError = "";
      renderDeals();
      return;
    }

    state.dealsLoading = true;
    state.dealsError = "";
    renderDeals();

    try {
      const { data, totalPages } = await fetchCheapSharkJson(qs);
      const list = Array.isArray(data) ? data : [];
      state.deals = list;
      state.dealsTotalPages = Math.max(1, totalPages || (list.length === 24 ? state.dealsPage + 2 : state.dealsPage + 1));
      state.dealsCache.set(qs, { deals: list, totalPages: state.dealsTotalPages });
    } catch (err) {
      state.dealsError = err.message;
      state.deals = [];
    } finally {
      state.dealsLoading = false;
      renderDeals();
    }
  }

  async function hydrateSteamPricesForVisible(gamesSlice) {
    const appIds = [...new Set(
      gamesSlice
        .map((g) => (g.steam_app_id ? String(g.steam_app_id) : ""))
        .filter((id) => id && !state.steamDealsByAppId.has(id))
    )];
    if (!appIds.length) {
      showToast("目前這批遊戲的 Steam 價格已載入。");
      return;
    }
    state.priceLookupLoading = true;
    const btn = document.getElementById("loadPricesBtn");
    if (btn) { btn.disabled = true; btn.textContent = "查詢價格中..."; }
    try {
      for (let i = 0; i < appIds.length; i += 20) {
        const chunk = appIds.slice(i, i + 20);
        const { data } = await fetchCheapSharkJson(
          `/deals?storeID=1&steamAppID=${encodeURIComponent(chunk.join(","))}&pageSize=60`
        );
        if (Array.isArray(data)) {
          data.forEach((deal) => {
            if (deal.steamAppID) {
              const sid = String(deal.steamAppID);
              const existing = state.steamDealsByAppId.get(sid);
              if (!existing || Number(deal.salePrice) < Number(existing.salePrice)) {
                state.steamDealsByAppId.set(sid, deal);
              }
            }
          });
        }
        chunk.forEach((id) => {
          if (!state.steamDealsByAppId.has(id)) state.steamDealsByAppId.set(id, null);
        });
      }
      showToast("已更新本頁遊戲的 Steam 即時價格！");
      renderCatalog();
    } catch (err) {
      showToast(err.message);
    } finally {
      state.priceLookupLoading = false;
      if (btn) { btn.disabled = false; btn.textContent = "💰 載入本頁 Steam 即時價格"; }
    }
  }

  function pickBestDealByTitle(deals, gameName) {
    if (!Array.isArray(deals) || !deals.length) return null;
    const target = normalizeTitle(gameName);
    const exact = deals.find((d) => normalizeTitle(d.title) === target);
    return exact || null;
  }

  async function lookupBothStoresForGame(game) {
    const steamAppId = game.steam_app_id ? String(game.steam_app_id) : "";
    const normName = normalizeTitle(game.name);
    const tasks = [];

    if (steamAppId && !state.steamDealsByAppId.has(steamAppId)) {
      tasks.push(
        fetchCheapSharkJson(`/deals?storeID=1&steamAppID=${encodeURIComponent(steamAppId)}&pageSize=5`)
          .then(({ data }) => {
            const best = Array.isArray(data) && data.length ? data[0] : null;
            state.steamDealsByAppId.set(steamAppId, best);
          })
          .catch(() => {})
      );
    } else if (!steamAppId && !state.steamDealsByAppId.has(`title:${normName}`)) {
      tasks.push(
        fetchCheapSharkJson(`/deals?storeID=1&title=${encodeURIComponent(game.name)}&pageSize=10`)
          .then(({ data }) => {
            state.steamDealsByAppId.set(`title:${normName}`, pickBestDealByTitle(data, game.name));
          })
          .catch(() => {})
      );
    }

    if (normName && !state.epicDealsByTitle.has(normName)) {
      tasks.push(
        fetchCheapSharkJson(`/deals?storeID=25&title=${encodeURIComponent(game.name)}&pageSize=10`)
          .then(({ data }) => {
            state.epicDealsByTitle.set(normName, pickBestDealByTitle(data, game.name));
          })
          .catch(() => {})
      );
    }

    await Promise.all(tasks);
    return {
      steamDeal: steamAppId
        ? state.steamDealsByAppId.get(steamAppId)
        : state.steamDealsByAppId.get(`title:${normName}`) || null,
      epicDeal: state.epicDealsByTitle.get(normName) || null,
    };
  }

  // ---------- PART 1/3 END ----------
  // ---------- Featured Carousel (Steam-style) ----------
  async function initFeaturedCarousel() {
    const nowSec = Date.now() / 1000;
    const recentPopular = state.games
      .filter((g) => g.release_ts && (nowSec - g.release_ts) <= 365 * 3 * 86400 && (g.cover_url || g.header_image))
      .sort((a, b) => (b.total_rating_count || 0) - (a.total_rating_count || 0));
    const fallbackPopular = state.games
      .filter((g) => g.cover_url || g.header_image)
      .sort((a, b) => (b.total_rating_count || 0) - (a.total_rating_count || 0));

    const picked = [];
    const seen = new Set();
    for (const g of [...recentPopular, ...fallbackPopular]) {
      if (seen.has(g.id)) continue;
      seen.add(g.id);
      picked.push(g);
      if (picked.length >= 6) break;
    }
    state.featuredItems = picked;
    state.featuredIndex = 0;
    renderFeaturedSlide();
    startFeaturedAutoplay();

    // Load a lightweight Steam/Epic trending deals strip (kept separate from state.deals)
    try {
      const { data } = await fetchCheapSharkJson(
        "/deals?storeID=1,25&sortBy=DealRating&onSale=1&steamRating=75&pageSize=6"
      );
      state.featuredDeals = Array.isArray(data) ? data : [];
      renderFeaturedStrip();
    } catch {
      state.featuredDeals = [];
    }
  }

  function startFeaturedAutoplay() {
    if (state.featuredTimer) clearInterval(state.featuredTimer);
    if (state.featuredItems.length <= 1) return;
    state.featuredTimer = setInterval(() => {
      if (state.featuredPaused || state.tab !== "catalog") return;
      state.featuredIndex = (state.featuredIndex + 1) % state.featuredItems.length;
      renderFeaturedSlide();
    }, 6000);
  }

  function renderFeaturedSlide() {
    const box = document.getElementById("featuredCarousel");
    const dots = document.getElementById("featuredDots");
    if (!box || !state.featuredItems.length) return;
    const game = state.featuredItems[state.featuredIndex];
    const u = gameToUnified(game);
    const stars5 = scoreToStars(u.steamReviewPct ?? u.rating100);
    const bannerImg = u.headerImage || u.cover;
    const isPortrait = !u.headerImage && Boolean(u.cover);
    const descText = u.summaryZh || u.summary || "點開詳情查看 Steam / Epic 價格、試玩版資訊與玩家評價。";
    const deal = u.steamDeal;
    const directUrl = getDirectStoreUrl({
      storeId: u.steamAppId ? "1" : "25",
      steamAppId: u.steamAppId,
      name: u.name,
      steamUrl: u.steamUrl,
      epicUrl: u.epicUrl,
    });

    box.innerHTML = `
      <button class="featured-nav prev" id="featPrevBtn" aria-label="上一款">‹</button>
      <div class="featured-slide">
        <div class="featured-media" data-open="${escapeHtml(u.key)}">
          ${bannerImg ? `<div class="featured-media-bg" style="background-image:url('${escapeHtml(bannerImg)}')"></div>` : ""}
          ${bannerImg ? `<img class="${isPortrait ? "portrait-fit" : ""}" src="${escapeHtml(bannerImg)}" alt="${escapeHtml(u.name)}" />` : ""}
        </div>
        <div class="featured-info">
          <div class="meta-tags">
            <span class="tag steam">當期推薦 ${state.featuredIndex + 1}/${state.featuredItems.length}</span>
            ${u.hasDemo === true ? `<span class="tag demo">🎮 有 Demo</span>` : ""}
            ${u.releaseDate ? `<span class="tag">${escapeHtml(u.releaseDate.slice(0, 4))}</span>` : ""}
          </div>
          <h3 data-open="${escapeHtml(u.key)}">${escapeHtml(u.nameZh || u.name)}</h3>
          ${u.nameZh && u.nameZh !== u.name ? `<div class="featured-name-sub">${escapeHtml(u.name)}</div>` : ""}
          <div class="stars-row">
            <span class="stars">${renderStarsText(stars5)}</span>
            <strong>${stars5 !== null ? stars5.toFixed(1) : "—"}</strong>
            ${renderReviewBadgeHtml(u)}
          </div>
          <p class="featured-desc">${escapeHtml(descText)}</p>
          <div class="meta-tags">
            ${u.platforms.map((os) => `<span class="tag os">${formatOsLabel(os)}</span>`).join("")}
            ${u.genres.slice(0, 3).map((gn) => `<span class="tag">${escapeHtml(gn)}</span>`).join("")}
          </div>
          <div class="price-box">
            ${deal
              ? `<span class="price-now">${formatMoney(deal.salePrice)}</span>${deal.isOnSale === "1" ? `<span class="price-old">${formatMoney(deal.normalPrice)}</span><span class="tag demo">-${Math.round(Number(deal.savings))}%</span>` : ""}`
              : `<span class="price-sub">點開查看 Steam / Epic 即時價格</span>`}
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;">
            <button class="btn btn-primary btn-sm" data-open="${escapeHtml(u.key)}">查看詳情與評論</button>
            ${u.hasDemo === true && u.demoUrl ? `<a class="btn btn-accent btn-sm" href="${escapeHtml(u.demoUrl)}" target="_blank" rel="noopener noreferrer">🎮 下載 Demo</a>` : ""}
            ${directUrl ? `<a class="btn btn-sm" href="${escapeHtml(safeHttpUrl(directUrl))}" target="_blank" rel="noopener noreferrer">前往商店</a>` : ""}
          </div>
        </div>
      </div>
      <button class="featured-nav next" id="featNextBtn" aria-label="下一款">›</button>
    `;

    box.onmouseenter = () => { state.featuredPaused = true; };
    box.onmouseleave = () => { state.featuredPaused = false; };
    box.querySelector("#featPrevBtn")?.addEventListener("click", () => {
      state.featuredIndex = (state.featuredIndex - 1 + state.featuredItems.length) % state.featuredItems.length;
      renderFeaturedSlide();
    });
    box.querySelector("#featNextBtn")?.addEventListener("click", () => {
      state.featuredIndex = (state.featuredIndex + 1) % state.featuredItems.length;
      renderFeaturedSlide();
    });
    box.querySelectorAll("[data-open]").forEach((el) => {
      el.addEventListener("click", () => openDetailModal(el.dataset.open));
    });

    if (dots) {
      dots.innerHTML = state.featuredItems
        .map((_, idx) => `<button class="featured-dot ${idx === state.featuredIndex ? "active" : ""}" data-slide="${idx}" aria-label="跳至第 ${idx + 1} 款"></button>`)
        .join("");
      dots.querySelectorAll("button[data-slide]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.featuredIndex = Number(btn.dataset.slide);
          renderFeaturedSlide();
        });
      });
    }
  }

  function renderFeaturedStrip() {
    const wrap = document.getElementById("featuredStripWrap");
    const strip = document.getElementById("featuredStrip");
    if (!wrap || !strip || !state.featuredDeals.length) return;
    wrap.classList.remove("hidden");
    strip.innerHTML = state.featuredDeals.map((d) => {
      const u = dealToUnified(d);
      return `<article class="mini-deal-card" data-open="${escapeHtml(u.key)}">
        ${u.thumb ? `<img src="${escapeHtml(u.thumb)}" alt="${escapeHtml(u.name)}" loading="lazy" />` : ""}
        <div class="mini-deal-body">
          <div class="mini-deal-title" title="${escapeHtml(u.name)}">${escapeHtml(u.nameZh || u.name)}</div>
          <div class="stars-row">${renderReviewBadgeHtml(u)}</div>
          <div style="display:flex;align-items:baseline;gap:6px;font-size:12px;">
            <strong style="color:#34d399;">${formatMoney(u.salePrice)}</strong>
            ${u.savings >= 1 ? `<span class="tag demo">-${Math.round(u.savings)}%</span>` : ""}
          </div>
        </div>
      </article>`;
    }).join("");
    strip.querySelectorAll("[data-open]").forEach((el) => {
      el.addEventListener("click", () => openDetailModal(el.dataset.open));
    });
  }

  // ---------- Filtering & Sorting ----------
  function getFilteredCatalog() {
    const q = state.search.trim().toLowerCase();
    const nowSec = Date.now() / 1000;

    let list = state.games.filter((g) => {
      if (q) {
        const hay = `${g.name || ""} ${g.name_zh || ""} ${(g.genres || []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (state.preferredStore === "steam" && !g.steam_app_id && !g.steam_url) return false;
      if (state.preferredStore === "epic" && !g.epic_url) return false;

      if (state.selectedOS.size > 0) {
        const plats = g.platforms || [];
        for (const os of state.selectedOS) {
          if (!plats.includes(os)) return false;
        }
      }

      if (state.selectedGenres.size > 0) {
        const gs = g.genres || [];
        for (const genre of state.selectedGenres) {
          if (!gs.includes(genre)) return false;
        }
      }

      if (state.minStars > 0) {
        const s = scoreToStars(g.steam_review_pct ?? g.total_rating);
        if (s === null || s < state.minStars) return false;
      }

      if (state.demoOnly && g.has_demo !== true) return false;

      if (state.timeFilter !== "all") {
        const hrs = getPlaytimeHours(g);
        if (state.timeFilter === "has_ttb" && hrs === null) return false;
        if (state.timeFilter === "short" && (hrs === null || hrs > 10)) return false;
        if (state.timeFilter === "medium" && (hrs === null || hrs <= 10 || hrs > 30)) return false;
        if (state.timeFilter === "long" && (hrs === null || hrs <= 30)) return false;
      }

      if (state.releaseFilter !== "all") {
        const ts = g.release_ts || 0;
        if (!ts) return false;
        const ageDays = (nowSec - ts) / 86400;
        if (state.releaseFilter === "1y" && ageDays > 365) return false;
        if (state.releaseFilter === "3y" && ageDays > 365 * 3) return false;
        if (state.releaseFilter === "classic" && ageDays <= 365 * 5) return false;
      }

      return true;
    });

    list = [...list];
    switch (state.catalogSort) {
      case "rating":
        list.sort((a, b) => (b.steam_review_pct ?? b.total_rating ?? 0) - (a.steam_review_pct ?? a.total_rating ?? 0));
        break;
      case "recent":
        list.sort((a, b) => (b.release_ts || 0) - (a.release_ts || 0));
        break;
      case "ttb_asc":
        list.sort((a, b) => (getPlaytimeHours(a) ?? 99999) - (getPlaytimeHours(b) ?? 99999));
        break;
      case "ttb_desc":
        list.sort((a, b) => (getPlaytimeHours(b) ?? -1) - (getPlaytimeHours(a) ?? -1));
        break;
      case "name":
        list.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
        break;
      default:
        list.sort((a, b) => (b.total_rating_count || 0) - (a.total_rating_count || 0));
    }
    return list;
  }

  // ---------- Rendering ----------
  function buildGenreChips() {
    const counts = new Map();
    state.games.forEach((g) => {
      (g.genres || []).forEach((genre) => counts.set(genre, (counts.get(genre) || 0) + 1));
    });
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const container = document.getElementById("genreChips");
    if (!container) return;
    container.innerHTML = `<span class="chip-label">遊戲類型：</span>` + sorted
      .map(([name, cnt]) => {
        const active = state.selectedGenres.has(name) ? "active" : "";
        return `<button class="chip ${active}" data-genre="${escapeHtml(name)}">${escapeHtml(name)} (${cnt})</button>`;
      })
      .join("");
    container.querySelectorAll("button[data-genre]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const genre = btn.dataset.genre;
        if (state.selectedGenres.has(genre)) state.selectedGenres.delete(genre);
        else state.selectedGenres.add(genre);
        btn.classList.toggle("active");
        state.catalogPage = 0;
        renderCatalog();
        if (state.tab === "charts") renderCharts();
      });
    });
  }

  function renderCurrentTab() {
    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === state.tab);
    });
    document.getElementById("catalogSection")?.classList.toggle("hidden", state.tab !== "catalog");
    document.getElementById("dealsSection")?.classList.toggle("hidden", state.tab !== "deals");
    document.getElementById("chartsSection")?.classList.toggle("hidden", state.tab !== "charts");

    if (state.tab === "catalog") {
      renderFeaturedSlide();
      renderCatalog();
    } else if (state.tab === "deals") {
      if (!state.deals.length && !state.dealsLoading && !state.dealsError) fetchLiveDeals(0);
      else renderDeals();
    } else if (state.tab === "charts") {
      renderCharts();
    }
  }

  function renderCatalog() {
    const filtered = getFilteredCatalog();
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (state.catalogPage >= totalPages) state.catalogPage = totalPages - 1;
    const start = state.catalogPage * PAGE_SIZE;
    const slice = filtered.slice(start, start + PAGE_SIZE);

    const countEl = document.getElementById("catalogCount");
    if (countEl) {
      countEl.textContent = `符合條件：${filtered.length} 款（第 ${state.catalogPage + 1} / ${totalPages} 頁）`;
    }

    const grid = document.getElementById("catalogGrid");
    const pag = document.getElementById("catalogPagination");
    if (!grid) return;

    if (!slice.length) {
      const searchVal = state.search.trim();
      grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">
        <p>站內資料庫找不到符合條件的遊戲。</p>
        ${searchVal ? `<button class="btn btn-primary" id="jumpLiveSearchBtn">改用 Steam/Epic 即時搜尋「${escapeHtml(searchVal)}」</button>` : ""}
      </div>`;
      document.getElementById("jumpLiveSearchBtn")?.addEventListener("click", () => switchToLiveSearch(searchVal));
      if (pag) pag.innerHTML = "";
      return;
    }

    grid.innerHTML = slice.map((game) => {
      const u = gameToUnified(game);
      const stars5 = scoreToStars(u.steamReviewPct ?? u.rating100);
      const hrs = getPlaytimeHours(game);
      const inCompare = state.compareList.includes(u.key);
      const inWish = state.wishlist.some((w) => w.key === u.key);
      const deal = u.steamDeal;
      const discountBadge = deal && deal.isOnSale === "1" && Number(deal.savings) >= 1
        ? `<span class="corner-badge discount">-${Math.round(Number(deal.savings))}%</span>`
        : "";
      const storeBadges = [];
      if (u.steamAppId || u.steamUrl) storeBadges.push(`<span class="tag steam">Steam</span>`);
      if (u.epicUrl) storeBadges.push(`<span class="tag epic">Epic</span>`);

      let priceHtml = `<span class="price-sub">點進詳情查看 Steam / Epic 即時價格</span>`;
      if (deal) {
        priceHtml = `<span class="price-now">${formatMoney(deal.salePrice)}</span>`;
        if (deal.isOnSale === "1" && Number(deal.normalPrice) > Number(deal.salePrice)) {
          priceHtml += `<span class="price-old">${formatMoney(deal.normalPrice)}</span>`;
        }
        priceHtml += `<span class="price-sub">Steam</span>`;
      } else if (u.steamAppId && state.steamDealsByAppId.has(u.steamAppId)) {
        priceHtml = `<span class="price-sub">CheapShark 暫無 Steam 報價</span>`;
      }

      return `<article class="card">
        <div class="card-cover-wrap" data-open="${escapeHtml(u.key)}">
          ${u.cover
            ? `<img src="${escapeHtml(u.cover)}" alt="${escapeHtml(u.name)}" loading="lazy" />`
            : `<div class="card-cover-placeholder">${escapeHtml(u.name)}</div>`}
          ${u.releaseDate ? `<span class="corner-badge">${escapeHtml(u.releaseDate.slice(0, 4))}</span>` : ""}
          ${discountBadge}
        </div>
        <div class="card-body">
          <h3 class="card-title" data-open="${escapeHtml(u.key)}" title="${escapeHtml(u.name)}">${escapeHtml(u.nameZh || u.name)}</h3>
          <div class="stars-row">
            <span class="stars">${renderStarsText(stars5)}</span>
            <span>${stars5 !== null ? stars5.toFixed(1) : "無"}</span>
            ${renderReviewBadgeHtml(u)}
          </div>
          <div class="meta-tags">
            ${u.hasDemo === true ? `<span class="tag demo">有 Demo</span>` : ""}
            ${u.platforms.map((os) => `<span class="tag os">${formatOsLabel(os)}</span>`).join("")}
            ${hrs !== null ? `<span class="tag time">約 ${hrs}h</span>` : ""}
            ${storeBadges.join("")}
          </div>
          <div class="meta-tags">
            ${u.genres.slice(0, 2).map((gn) => `<span class="tag">${escapeHtml(gn)}</span>`).join("")}
          </div>
          <div class="price-box">${priceHtml}</div>
          <div class="card-actions">
            <button class="btn ${inCompare ? "btn-primary" : ""}" data-compare="${escapeHtml(u.key)}">
              ${inCompare ? "✓ 比較中" : "比較"}
            </button>
            <button class="btn ${inWish ? "btn-accent" : ""}" data-wish="${escapeHtml(u.key)}">
              ${inWish ? "♥ 已收藏" : "♡ 清單"}
            </button>
          </div>
        </div>
      </article>`;
    }).join("");

    bindCardEvents(grid);

    if (pag) {
      pag.innerHTML = `
        <button class="btn btn-sm" id="catPrev" ${state.catalogPage === 0 ? "disabled" : ""}>← 上一頁</button>
        <span>第 ${state.catalogPage + 1} / ${totalPages} 頁</span>
        <button class="btn btn-sm" id="catNext" ${state.catalogPage >= totalPages - 1 ? "disabled" : ""}>下一頁 →</button>
      `;
      document.getElementById("catPrev")?.addEventListener("click", () => {
        state.catalogPage--;
        renderCatalog();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
      document.getElementById("catNext")?.addEventListener("click", () => {
        state.catalogPage++;
        renderCatalog();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    }
  }

  function renderDeals() {
    const grid = document.getElementById("dealsGrid");
    const info = document.getElementById("dealsCount");
    const pag = document.getElementById("dealsPagination");
    if (!grid || !info) return;

    if (state.dealsLoading) {
      info.textContent = "向 CheapShark API 查詢 Steam / Epic 最新價格中...";
      grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">載入即時特價資料中...</div>`;
      if (pag) pag.innerHTML = "";
      return;
    }

    if (state.dealsError) {
      info.textContent = "查詢發生錯誤";
      grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">${escapeHtml(state.dealsError)}</div>`;
      if (pag) pag.innerHTML = "";
      return;
    }

    if (!state.deals.length) {
      info.textContent = "查無符合條件的特價項目";
      grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">沒有符合目前篩選條件的特價，可以試著放寬價格上限或取消「只看特價中」。</div>`;
      if (pag) pag.innerHTML = "";
      return;
    }

    info.textContent = `即時特價：顯示第 ${state.dealsPage + 1} / ${state.dealsTotalPages} 頁（本頁 ${state.deals.length} 筆）`;

    grid.innerHTML = state.deals.map((deal) => {
      const u = dealToUnified(deal);
      const stars5 = scoreToStars(u.steamReviewPct ?? u.rating100);
      const inCompare = state.compareList.includes(u.key);
      const inWish = state.wishlist.some((w) => w.key === u.key);
      const discount = u.savings >= 1 ? `<span class="corner-badge discount">-${Math.round(u.savings)}%</span>` : "";
      const goLabel = u.storeId === "1" ? "前往 Steam" : u.storeId === "25" ? "前往 Epic" : "前往商店";

      return `<article class="card">
        <div class="card-cover-wrap landscape" data-open="${escapeHtml(u.key)}">
          ${u.thumb
            ? `<img src="${escapeHtml(u.thumb)}" alt="${escapeHtml(u.name)}" loading="lazy" />`
            : `<div class="card-cover-placeholder">${escapeHtml(u.name)}</div>`}
          <span class="corner-badge">${escapeHtml(u.storeName)}</span>
          ${discount}
        </div>
        <div class="card-body">
          <h3 class="card-title" data-open="${escapeHtml(u.key)}" title="${escapeHtml(u.name)}">${escapeHtml(u.nameZh || u.name)}</h3>
          <div class="stars-row">
            <span class="stars">${renderStarsText(stars5)}</span>
            <span>${u.steamRatingPercent ? `${u.steamRatingPercent}%` : u.metacriticScore ? `MC ${u.metacriticScore}` : "無"}</span>
            ${renderReviewBadgeHtml(u)}
          </div>
          <div class="meta-tags">
            ${u.hasDemo === true ? `<span class="tag demo">有 Demo</span>` : ""}
            <span class="tag ${u.storeId === "1" ? "steam" : "epic"}">${escapeHtml(u.storeName)}</span>
            <span class="tag time">划算 ${u.dealRating.toFixed(1)}/10</span>
            ${u.metacriticScore ? `<span class="tag">MC ${u.metacriticScore}</span>` : ""}
          </div>
          <div class="price-box">
            <span class="price-now">${formatMoney(u.salePrice)}</span>
            ${u.isOnSale && u.normalPrice > u.salePrice ? `<span class="price-old">${formatMoney(u.normalPrice)}</span>` : ""}
          </div>
          <div class="card-actions">
            <button class="btn ${inCompare ? "btn-primary" : ""}" data-compare="${escapeHtml(u.key)}">
              ${inCompare ? "✓ 比較中" : "比較"}
            </button>
            <button class="btn ${inWish ? "btn-accent" : ""}" data-wish="${escapeHtml(u.key)}">
              ${inWish ? "♥ 已收藏" : "♡ 清單"}
            </button>
            <a class="btn btn-primary" href="${escapeHtml(safeHttpUrl(u.storeUrl || u.redirectUrl))}" target="_blank" rel="noopener noreferrer">${goLabel}</a>
          </div>
        </div>
      </article>`;
    }).join("");

    bindCardEvents(grid);

    if (pag) {
      pag.innerHTML = `
        <button class="btn btn-sm" id="dealPrev" ${state.dealsPage === 0 ? "disabled" : ""}>← 上一頁</button>
        <span>第 ${state.dealsPage + 1} / ${state.dealsTotalPages} 頁</span>
        <button class="btn btn-sm" id="dealNext" ${state.dealsPage >= state.dealsTotalPages - 1 ? "disabled" : ""}>下一頁 →</button>
      `;
      document.getElementById("dealPrev")?.addEventListener("click", () => {
        fetchLiveDeals(state.dealsPage - 1);
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
      document.getElementById("dealNext")?.addEventListener("click", () => {
        fetchLiveDeals(state.dealsPage + 1);
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    }
  }

  function bindCardEvents(container) {
    container.querySelectorAll("[data-open]").forEach((el) => {
      el.addEventListener("click", () => openDetailModal(el.dataset.open));
    });
    container.querySelectorAll("button[data-compare]").forEach((btn) => {
      btn.addEventListener("click", () => toggleCompare(btn.dataset.compare));
    });
    container.querySelectorAll("button[data-wish]").forEach((btn) => {
      btn.addEventListener("click", () => toggleWishlist(btn.dataset.wish));
    });
  }

  function renderCharts() {
    const notice = document.getElementById("chartNotice");
    if (typeof window.Chart === "undefined") {
      if (notice) notice.textContent = "圖表套件 Chart.js 暫時無法載入（可能受到網路或防火牆限制），其他功能仍可正常使用。";
      return;
    }
    if (notice) notice.textContent = "圖表會依據你目前的「遊戲庫篩選結果」即時重繪。";

    const filtered = getFilteredCatalog();
    const genreCounts = new Map();
    filtered.forEach((g) => {
      (g.genres || []).forEach((gn) => genreCounts.set(gn, (genreCounts.get(gn) || 0) + 1));
    });
    const topGenres = [...genreCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);

    const canvasA = document.getElementById("genreChart");
    if (canvasA) {
      if (state.chartA) state.chartA.destroy();
      state.chartA = new window.Chart(canvasA.getContext("2d"), {
        type: "bar",
        data: {
          labels: topGenres.map(([k]) => k),
          datasets: [{
            label: "遊戲數量",
            data: topGenres.map(([, v]) => v),
            backgroundColor: "rgba(56, 189, 248, 0.72)",
            borderRadius: 6,
          }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { display: false } },
          scales: {
            x: { ticks: { color: "#cbd5e1" }, grid: { color: "rgba(148,163,184,0.12)" } },
            y: { ticks: { color: "#cbd5e1" }, grid: { color: "rgba(148,163,184,0.12)" }, beginAtZero: true },
          },
        },
      });
    }

    const scatterPoints = filtered
      .map((g) => {
        const hrs = getPlaytimeHours(g);
        const score = g.steam_review_pct ?? g.total_rating;
        if (hrs === null || typeof score !== "number") return null;
        return { x: hrs, y: score, label: g.name_zh || g.name };
      })
      .filter(Boolean)
      .slice(0, 120);

    const canvasB = document.getElementById("scatterChart");
    if (canvasB) {
      if (state.chartB) state.chartB.destroy();
      state.chartB = new window.Chart(canvasB.getContext("2d"), {
        type: "scatter",
        data: {
          datasets: [{
            label: "遊戲（破關時數 vs 綜合評分）",
            data: scatterPoints,
            backgroundColor: "rgba(16, 185, 129, 0.75)",
            pointRadius: 5,
          }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { labels: { color: "#cbd5e1" } },
            tooltip: {
              callbacks: {
                label(ctx) {
                  const p = ctx.raw;
                  return `${p.label}：約 ${p.x}h，評分 ${p.y}`;
                },
              },
            },
          },
          scales: {
            x: { title: { display: true, text: "預計破關時間（小時）", color: "#94a3b8" }, ticks: { color: "#cbd5e1" }, grid: { color: "rgba(148,163,184,0.12)" } },
            y: { title: { display: true, text: "綜合評分（0–100）", color: "#94a3b8" }, ticks: { color: "#cbd5e1" }, grid: { color: "rgba(148,163,184,0.12)" }, min: 0, max: 100 },
          },
        },
      });
    }
  }

  // ---------- PART 2/3 END ----------
  // ---------- Compare & Wishlist ----------
  function toggleCompare(key) {
    const idx = state.compareList.indexOf(key);
    if (idx >= 0) {
      state.compareList.splice(idx, 1);
    } else {
      if (state.compareList.length >= MAX_COMPARE) {
        showToast(`最多同時比較 ${MAX_COMPARE} 款遊戲，請先移除一款。`);
        return;
      }
      state.compareList.push(key);
    }
    updateCompareDock();
    renderCurrentTab();
  }

  function updateCompareDock() {
    const dock = document.getElementById("compareDock");
    const countEl = document.getElementById("compareDockCount");
    const namesEl = document.getElementById("compareDockNames");
    if (!dock || !countEl || !namesEl) return;
    if (!state.compareList.length) {
      dock.classList.add("hidden");
      return;
    }
    dock.classList.remove("hidden");
    countEl.textContent = String(state.compareList.length);
    namesEl.textContent = state.compareList
      .map((k) => {
        const it = resolveUnifiedByKey(k);
        return it ? (it.nameZh || it.name) : k;
      })
      .join(" / ");
  }

  function toggleWishlist(key) {
    const idx = state.wishlist.findIndex((w) => w.key === key);
    if (idx >= 0) {
      state.wishlist.splice(idx, 1);
      saveWishlist();
      showToast("已從待買清單移除");
    } else {
      const item = resolveUnifiedByKey(key);
      if (!item) return;
      const priceUsd = item.type === "deal"
        ? item.salePrice
        : (item.steamDeal ? Number(item.steamDeal.salePrice) : null);
      let buyUrl = "";
      if (item.type === "deal") {
        buyUrl = item.storeUrl || item.redirectUrl || "";
      } else if (item.steamDeal) {
        buyUrl = getDirectStoreUrl({
          storeId: "1",
          steamAppId: item.steamDeal.steamAppID || item.steamAppId,
          name: item.name,
          steamUrl: item.steamUrl,
        });
      } else if (item.epicDeal) {
        buyUrl = getDirectStoreUrl({
          storeId: "25",
          name: item.name,
          epicUrl: item.epicUrl,
        });
      } else {
        buyUrl = item.steamUrl || item.epicUrl || "";
      }
      state.wishlist.push({
        key: item.key,
        type: item.type,
        name: item.name,
        nameZh: item.nameZh || "",
        cover: item.cover || "",
        priceUsd: Number.isFinite(priceUsd) ? priceUsd : null,
        storeName: item.type === "deal"
          ? item.storeName
          : (item.steamDeal ? "Steam" : item.epicDeal ? "Epic Games Store" : ""),
        url: safeHttpUrl(buyUrl),
      });
      saveWishlist();
      showToast(`已加入待買清單：${item.nameZh || item.name}`);
    }
    renderCurrentTab();
  }

  // ---------- Modals ----------
  function openModal(id) {
    document.getElementById(id)?.classList.remove("hidden");
  }

  function closeModal(id) {
    document.getElementById(id)?.classList.add("hidden");
  }

  function closeAllModals() {
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.classList.add("hidden"));
  }

  async function openDetailModal(key) {
    const item = resolveUnifiedByKey(key);
    if (!item) return;
    state.currentDetailItem = item;
    const body = document.getElementById("detailBody");
    const title = document.getElementById("detailTitle");
    if (!body || !title) return;

    title.textContent = item.nameZh && item.nameZh !== item.name
      ? `${item.nameZh}（${item.name}）`
      : item.name;

    const platforms = Array.isArray(item.platforms) ? item.platforms : [];
    const genres = Array.isArray(item.genres) ? item.genres : [];
    const stars5 = scoreToStars(item.steamReviewPct ?? item.rating100);
    const revBadge = getReviewBadge(item);
    const ttb = item.ttb;
    const ttbHtml = ttb
      ? `主線速通 ${ttb.hastily ?? "—"}h ／ 一般遊玩 ${ttb.normally ?? "—"}h ／ 全收集 ${ttb.completely ?? "—"}h`
      : "暫無破關時數資料";

    let demoBoxHtml = "";
    if (item.hasDemo === true) {
      demoBoxHtml = `<div class="demo-box">
        <span>🎮 <strong>提供 Steam 試玩版（Demo）！</strong>先試玩再決定要不要買。</span>
        ${item.demoUrl ? `<a class="btn btn-accent btn-sm" href="${escapeHtml(item.demoUrl)}" target="_blank" rel="noopener noreferrer">下載 Demo</a>` : ""}
      </div>`;
    } else if (item.hasDemo === false) {
      demoBoxHtml = `<p style="font-size:12px;color:var(--muted);margin:6px 0;"><strong>試玩版：</strong>目前未偵測到 Steam Demo（實際以商店頁為準）。</p>`;
    } else {
      demoBoxHtml = `<p style="font-size:12px;color:var(--muted);margin:6px 0;"><strong>試玩版：</strong>尚未檢查（新批次 Actions 會自動補抓，亦可點商店頁確認）。</p>`;
    }

    const hasZhSummary = Boolean(item.summaryZh);
    const rawSummary = item.summary || "";
    const summaryHtml = hasZhSummary
      ? `<p style="font-size:14px;color:#e2e8f0;margin:10px 0 4px;">${escapeHtml(item.summaryZh)}</p>
         <div class="tr-note"><span>來源：Steam 官方繁體中文簡介</span></div>`
      : `<p id="detailSummaryText" style="font-size:14px;color:#e2e8f0;margin:10px 0 4px;">${escapeHtml(rawSummary || "暫無遊戲簡介。")}</p>
         ${rawSummary && !hasChinese(rawSummary) ? `<div class="tr-note" id="detailSummaryNote">
           <button class="btn btn-sm" id="trSummaryBtn">🌐 翻譯簡介成繁中</button>
           <a href="${escapeHtml(googleTranslateUrl(rawSummary))}" target="_blank" rel="noopener noreferrer">用 Google 翻譯開啟</a>
         </div>` : ""}`;

    const reviews = Array.isArray(item.steamReviews) ? item.steamReviews : [];
    const reviewsHtml = reviews.length
      ? reviews.map((rv, idx) => `
          <div class="review-card">
            <div class="review-card-head">
              <span class="review-badge ${rv.voted_up ? "rev-pos" : "rev-neg"}">${rv.voted_up ? "👍 推薦" : "👎 不推薦"}</span>
              ${rv.hours ? `<span style="color:var(--muted);">遊玩 ${rv.hours} 小時</span>` : ""}
              <span class="tag">${rv.language === "tchinese" ? "繁中評論" : "英文評論"}</span>
            </div>
            <p class="review-card-text" id="rvText-${idx}">${escapeHtml(rv.text)}</p>
            ${rv.language !== "tchinese" && !hasChinese(rv.text) ? `
              <p class="review-card-orig hidden" id="rvOrig-${idx}">原文：${escapeHtml(rv.text)}</p>
              <div class="tr-note" id="rvNote-${idx}">
                <button class="btn btn-sm" data-tr-rv="${idx}">🌐 翻譯成繁中</button>
                <a href="${escapeHtml(googleTranslateUrl(rv.text))}" target="_blank" rel="noopener noreferrer">Google 翻譯</a>
              </div>` : ""}
          </div>`).join("")
      : `<p style="font-size:13px;color:var(--muted);margin:0;">尚未收錄此遊戲的玩家評論文字（可直接點上方商店按鈕查看 Steam 評論）。</p>`;

    const similarGames = (item.similarIds || [])
      .map((sid) => state.gamesById.get(sid))
      .filter(Boolean);

    const similarHtml = similarGames.length
      ? similarGames.map((sg) => `
          <div class="similar-card" data-open="${escapeHtml(catalogKey(sg.id))}">
            ${sg.cover_url ? `<img src="${escapeHtml(safeHttpUrl(sg.cover_url))}" alt="${escapeHtml(sg.name)}" loading="lazy" />` : ""}
            <div>${escapeHtml(sg.name_zh || sg.name)}</div>
          </div>`).join("")
      : `<div style="color:var(--muted);font-size:13px;">資料庫暫無對應相似作品。</div>`;

    const inWish = state.wishlist.some((w) => w.key === item.key);
    const inCmp = state.compareList.includes(item.key);

    body.innerHTML = `
      <div class="detail-layout">
        <div>
          ${item.cover
            ? `<img class="detail-cover" src="${escapeHtml(item.cover)}" alt="${escapeHtml(item.name)}" />`
            : `<div class="card-cover-placeholder" style="height:260px;border:1px solid var(--border);border-radius:12px;">${escapeHtml(item.name)}</div>`}
          <div style="display:flex;flex-direction:column;gap:8px;margin-top:12px;">
            <button class="btn ${inCmp ? "btn-primary" : ""}" id="detailCmpBtn">${inCmp ? "✓ 已在比較清單" : "＋ 加入比較差異"}</button>
            <button class="btn ${inWish ? "btn-accent" : ""}" id="detailWishBtn">${inWish ? "♥ 已在待買清單" : "♡ 加入待買清單"}</button>
          </div>
        </div>
        <div>
          <div class="stars-row" style="margin-bottom:8px;">
            <span class="stars" style="font-size:18px;">${renderStarsText(stars5)}</span>
            <strong>${stars5 !== null ? `${stars5.toFixed(1)} / 5.0` : "暫無評分"}</strong>
            ${renderReviewBadgeHtml(item)}
            ${revBadge.count ? `<span style="color:var(--muted);font-size:12px;">（${revBadge.pct ? `${revBadge.pct}% 好評・` : ""}${Number(revBadge.count).toLocaleString()} 則）</span>` : ""}
          </div>
          <div class="meta-tags" style="margin-bottom:8px;">
            ${item.releaseDate ? `<span class="tag">發售：${escapeHtml(item.releaseDate)}</span>` : ""}
            ${platforms.map((os) => `<span class="tag os">${formatOsLabel(os)}</span>`).join("")}
            ${genres.map((gn) => `<span class="tag">${escapeHtml(gn)}</span>`).join("")}
          </div>
          ${demoBoxHtml}
          <p style="font-size:13px;color:var(--muted);margin:6px 0;"><strong>預計破關時間：</strong>${escapeHtml(ttbHtml)}</p>
          ${summaryHtml}
          <h3 style="margin:14px 0 6px;font-size:15px;">Steam / Epic 即時價格比較</h3>
          <div id="detailStoreArea" class="store-cards">
            <div class="store-card">查詢雙平台最新價格中...</div>
          </div>
        </div>
      </div>
      <div style="margin-top:18px;">
        <h3 style="margin:0 0 8px;font-size:15px;">玩家評價精選（繁中優先／英文支援自動翻譯）</h3>
        ${reviewsHtml}
      </div>
      <div style="margin-top:18px;">
        <h3 style="margin:0 0 8px;font-size:15px;">相似作品推薦</h3>
        <div class="similar-grid">${similarHtml}</div>
      </div>
    `;

    document.getElementById("detailCmpBtn")?.addEventListener("click", () => {
      toggleCompare(item.key);
      openDetailModal(item.key);
    });
    document.getElementById("detailWishBtn")?.addEventListener("click", () => {
      toggleWishlist(item.key);
      openDetailModal(item.key);
    });
    body.querySelectorAll(".similar-card[data-open]").forEach((el) => {
      el.addEventListener("click", () => openDetailModal(el.dataset.open));
    });

    const runSummaryTranslate = async () => {
      const note = document.getElementById("detailSummaryNote");
      const target = document.getElementById("detailSummaryText");
      if (!target || !rawSummary) return;
      if (note) note.textContent = "翻譯中...";
      const zh = await translateToZhTw(rawSummary);
      if (state.currentDetailItem?.key !== item.key) return;
      if (zh) {
        target.textContent = zh;
        if (note) note.innerHTML = `<span>已由 MyMemory 自動翻譯</span><a href="${escapeHtml(googleTranslateUrl(rawSummary))}" target="_blank" rel="noopener noreferrer">對照 Google 翻譯</a>`;
      } else if (note) {
        note.innerHTML = `<span>免費翻譯額度暫滿或連線失敗</span><a href="${escapeHtml(googleTranslateUrl(rawSummary))}" target="_blank" rel="noopener noreferrer">點此用 Google 翻譯開啟</a>`;
      }
    };

    const runReviewTranslate = async (idx) => {
      const rv = reviews[idx];
      if (!rv) return;
      const textEl = document.getElementById(`rvText-${idx}`);
      const origEl = document.getElementById(`rvOrig-${idx}`);
      const noteEl = document.getElementById(`rvNote-${idx}`);
      if (!textEl) return;
      if (noteEl) noteEl.textContent = "翻譯中...";
      const zh = await translateToZhTw(rv.text);
      if (state.currentDetailItem?.key !== item.key) return;
      if (zh) {
        textEl.textContent = zh;
        origEl?.classList.remove("hidden");
        if (noteEl) noteEl.innerHTML = `<span>已由 MyMemory 自動翻譯</span><a href="${escapeHtml(googleTranslateUrl(rv.text))}" target="_blank" rel="noopener noreferrer">對照原文／Google 翻譯</a>`;
      } else if (noteEl) {
        noteEl.innerHTML = `<span>免費翻譯額度暫滿或失敗</span><a href="${escapeHtml(googleTranslateUrl(rv.text))}" target="_blank" rel="noopener noreferrer">點此用 Google 翻譯開啟</a>`;
      }
    };

    document.getElementById("trSummaryBtn")?.addEventListener("click", runSummaryTranslate);
    body.querySelectorAll("button[data-tr-rv]").forEach((btn) => {
      btn.addEventListener("click", () => runReviewTranslate(Number(btn.dataset.trRv)));
    });

    openModal("detailModal");

    // Auto-translate sequentially in the background if enabled
    if (state.autoTranslate) {
      (async () => {
        if (!hasZhSummary && rawSummary && !hasChinese(rawSummary)) {
          await runSummaryTranslate();
        }
        for (let i = 0; i < reviews.length; i++) {
          if (state.currentDetailItem?.key !== item.key) break;
          if (reviews[i].language !== "tchinese" && !hasChinese(reviews[i].text)) {
            await runReviewTranslate(i);
          }
        }
      })();
    }

    // Populate Steam & Epic live store cards
    const storeArea = document.getElementById("detailStoreArea");
    if (!storeArea) return;

    if (item.type === "deal" && item.dealID) {
      const storeUrl = safeHttpUrl(item.storeUrl || item.redirectUrl);
      const cheapSharkUrl = safeHttpUrl(item.redirectUrl);
      const otherStoreId = item.storeId === "1" ? "25" : "1";
      const otherStoreName = STORE_NAMES[otherStoreId];
      const dealRatingVal = Number(item.dealRating) || 0;
      storeArea.innerHTML = `
        <div class="store-card">
          <h4>${escapeHtml(item.storeName)}</h4>
          <div class="price-box">
            <span class="price-now">${formatMoney(item.salePrice)}</span>
            ${item.isOnSale && item.normalPrice > item.salePrice ? `<span class="price-old">${formatMoney(item.normalPrice)}</span>` : ""}
          </div>
          <p style="font-size:12px;color:var(--muted);margin:6px 0;">
            划算指數 ${dealRatingVal.toFixed(1)}/10
            ${item.steamRatingPercent ? ` ・ Steam 好評 ${item.steamRatingPercent}% (${Number(item.steamRatingCount || 0).toLocaleString()})` : ""}
            ${item.metacriticScore ? ` ・ Metacritic ${item.metacriticScore}` : ""}
          </p>
          <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
            <a class="btn btn-primary btn-sm" href="${escapeHtml(storeUrl)}" target="_blank" rel="noopener noreferrer">前往 ${escapeHtml(item.storeName)}</a>
            ${cheapSharkUrl ? `<a class="btn btn-ghost btn-sm" href="${escapeHtml(cheapSharkUrl)}" target="_blank" rel="noopener noreferrer">特價來源</a>` : ""}
          </div>
        </div>
        <div class="store-card" id="otherStoreCard"><h4>${otherStoreName}</h4><p style="font-size:12px;color:var(--muted);margin:0;">查詢 ${otherStoreName} 中...</p></div>
      `;
      try {
        const { data } = await fetchCheapSharkJson(
          `/deals?storeID=${otherStoreId}&title=${encodeURIComponent(item.name)}&pageSize=8`
        );
        const best = pickBestDealByTitle(data, item.name);
        const card = document.getElementById("otherStoreCard");
        if (card) {
          if (best) {
            const otherDirectUrl = safeHttpUrl(getDirectStoreUrl({
              storeId: otherStoreId,
              steamAppId: best.steamAppID || item.steamAppId,
              name: item.name,
              steamUrl: item.steamUrl,
              epicUrl: item.epicUrl,
            }));
            const otherCsUrl = `${CHEAPSHARK_REDIRECT}${encodeURIComponent(best.dealID)}`;
            card.innerHTML = `<h4>${otherStoreName}</h4>
              <div class="price-box">
                <span class="price-now">${formatMoney(best.salePrice)}</span>
                ${best.isOnSale === "1" && Number(best.normalPrice) > Number(best.salePrice) ? `<span class="price-old">${formatMoney(best.normalPrice)}</span>` : ""}
              </div>
              <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:8px;">
                <a class="btn btn-primary btn-sm" href="${escapeHtml(otherDirectUrl)}" target="_blank" rel="noopener noreferrer">前往 ${otherStoreName}</a>
                <a class="btn btn-ghost btn-sm" href="${escapeHtml(otherCsUrl)}" target="_blank" rel="noopener noreferrer">特價來源</a>
              </div>`;
          } else {
            card.innerHTML = `<h4>${otherStoreName}</h4><p style="font-size:12px;color:var(--muted);margin:0;">CheapShark 暫無完全相符的 ${otherStoreName} 價格。</p>`;
          }
        }
      } catch {
        const card = document.getElementById("otherStoreCard");
        if (card) card.innerHTML = `<h4>${otherStoreName}</h4><p style="font-size:12px;color:var(--muted);margin:0;">查詢失敗或冷卻中。</p>`;
      }
      return;
    }

    const game = item.type === "igdb" ? state.gamesById.get(item.id) : null;
    if (!game) {
      storeArea.innerHTML = `<div class="store-card">
        <h4>${escapeHtml(item.storeName || "已收藏參考價格")}</h4>
        <p style="font-size:12px;color:var(--muted);margin:4px 0 8px;">${Number.isFinite(item.priceUsd) ? formatMoney(item.priceUsd) : "暫無即時報價"}</p>
        ${item.url ? `<a class="btn btn-primary btn-sm" href="${escapeHtml(safeHttpUrl(item.url))}" target="_blank" rel="noopener noreferrer">前往商店</a>` : ""}
      </div>`;
      return;
    }

    const { steamDeal, epicDeal } = await lookupBothStoresForGame(game);
    if (state.currentDetailItem?.key !== item.key) return;

    const steamDirectUrl = safeHttpUrl(getDirectStoreUrl({
      storeId: "1",
      steamAppId: steamDeal?.steamAppID || item.steamAppId,
      name: item.name,
      steamUrl: item.steamUrl,
    }));
    const epicDirectUrl = safeHttpUrl(getDirectStoreUrl({
      storeId: "25",
      name: item.name,
      epicUrl: item.epicUrl,
    }));

    const steamHtml = steamDeal
      ? `<div class="price-box">
           <span class="price-now">${formatMoney(steamDeal.salePrice)}</span>
           ${steamDeal.isOnSale === "1" && Number(steamDeal.normalPrice) > Number(steamDeal.salePrice) ? `<span class="price-old">${formatMoney(steamDeal.normalPrice)}</span>` : ""}
         </div>
         <p style="font-size:12px;color:var(--muted);margin:6px 0;">
           ${steamDeal.steamRatingPercent ? `好評 ${steamDeal.steamRatingPercent}% (${Number(steamDeal.steamRatingCount).toLocaleString()})` : ""}
           ${steamDeal.metacriticScore > 0 ? ` ・ MC ${steamDeal.metacriticScore}` : ""}
         </p>
         <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
           <a class="btn btn-primary btn-sm" href="${escapeHtml(steamDirectUrl)}" target="_blank" rel="noopener noreferrer">前往 Steam 商店</a>
           <a class="btn btn-ghost btn-sm" href="${escapeHtml(`${CHEAPSHARK_REDIRECT}${encodeURIComponent(steamDeal.dealID)}`)}" target="_blank" rel="noopener noreferrer">特價來源</a>
         </div>`
      : (item.steamUrl
          ? `<p style="font-size:12px;color:var(--muted);margin:4px 0 8px;">CheapShark 暫無即時報價</p>
             <a class="btn btn-sm" href="${escapeHtml(item.steamUrl)}" target="_blank" rel="noopener noreferrer">開啟 Steam 商店頁</a>`
          : `<p style="font-size:12px;color:var(--muted);margin:0;">未收錄 Steam 商店資訊</p>`);

    const epicHtml = epicDeal
      ? `<div class="price-box">
           <span class="price-now">${formatMoney(epicDeal.salePrice)}</span>
           ${epicDeal.isOnSale === "1" && Number(epicDeal.normalPrice) > Number(epicDeal.salePrice) ? `<span class="price-old">${formatMoney(epicDeal.normalPrice)}</span>` : ""}
         </div>
         <p style="font-size:12px;color:var(--muted);margin:6px 0;">划算指數 ${Number(epicDeal.dealRating || 0).toFixed(1)}/10</p>
         <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
           <a class="btn btn-primary btn-sm" href="${escapeHtml(epicDirectUrl)}" target="_blank" rel="noopener noreferrer">前往 Epic 商店</a>
           <a class="btn btn-ghost btn-sm" href="${escapeHtml(`${CHEAPSHARK_REDIRECT}${encodeURIComponent(epicDeal.dealID)}`)}" target="_blank" rel="noopener noreferrer">特價來源</a>
         </div>`
      : (item.epicUrl
          ? `<p style="font-size:12px;color:var(--muted);margin:4px 0 8px;">CheapShark 暫無即時報價</p>
             <a class="btn btn-sm" href="${escapeHtml(item.epicUrl)}" target="_blank" rel="noopener noreferrer">開啟 Epic 商店頁</a>`
          : `<p style="font-size:12px;color:var(--muted);margin:0;">CheapShark 暫無 Epic 報價</p>`);

    storeArea.innerHTML = `
      <div class="store-card"><h4 style="color:var(--steam);">Steam</h4>${steamHtml}</div>
      <div class="store-card"><h4 style="color:var(--epic);">Epic Games Store</h4>${epicHtml}</div>
    `;
  }

  async function openCompareModal() {
    if (!state.compareList.length) return;
    const body = document.getElementById("compareBody");
    if (!body) return;
    body.innerHTML = `<p style="color:var(--muted);">正在同步各遊戲 Steam / Epic 最新價格...</p>`;
    openModal("compareModal");

    const items = [];
    for (const k of state.compareList) {
      const it = resolveUnifiedByKey(k);
      if (!it) continue;
      if (it.type === "igdb") {
        const g = state.gamesById.get(it.id);
        if (g) {
          await lookupBothStoresForGame(g);
          items.push(gameToUnified(g));
        }
      } else {
        items.push(it);
      }
    }
    if (!items.length) return;

    const bestRating = Math.max(0, ...items.map((x) => x.steamReviewPct ?? x.rating100 ?? 0));
    const ttbVals = items.map((x) => (x.ttb?.normally ?? x.ttb?.hastily ?? null)).filter((v) => v !== null);
    const shortestTtb = ttbVals.length ? Math.min(...ttbVals) : null;
    const priceVals = items.map((x) => {
      if (x.type === "deal") return x.salePrice;
      const p1 = x.steamDeal ? Number(x.steamDeal.salePrice) : null;
      const p2 = x.epicDeal ? Number(x.epicDeal.salePrice) : null;
      const avail = [p1, p2].filter((v) => Number.isFinite(v));
      return avail.length ? Math.min(...avail) : null;
    });
    const finitePrices = priceVals.filter((v) => Number.isFinite(v));
    const lowestPrice = finitePrices.length ? Math.min(...finitePrices) : null;

    const headCols = items.map((it) => `
      <td>
        ${it.cover ? `<img src="${escapeHtml(it.cover)}" alt="${escapeHtml(it.name)}" style="width:90px;border-radius:8px;display:block;margin-bottom:6px;" />` : ""}
        <strong title="${escapeHtml(it.name)}">${escapeHtml(it.nameZh || it.name)}</strong>
        <div><button class="btn btn-ghost btn-sm" data-rm-cmp="${escapeHtml(it.key)}">移除</button></div>
      </td>`).join("");

    body.innerHTML = `<div class="table-scroll"><table class="compare-table">
      <tbody>
        <tr><th>遊戲</th>${headCols}</tr>
        <tr><th>發售日期</th>${items.map((x) => `<td>${escapeHtml(x.releaseDate || "未知")}</td>`).join("")}</tr>
        <tr><th>推薦星數 / 整體評價</th>${items.map((x) => {
          const val = x.steamReviewPct ?? x.rating100 ?? 0;
          const s = scoreToStars(val);
          const isBest = bestRating > 0 && val === bestRating;
          return `<td class="${isBest ? "highlight-best" : ""}">${s !== null ? `${renderStarsText(s)} ${s.toFixed(1)}` : "暫無"}<div style="margin-top:4px;">${renderReviewBadgeHtml(x)}</div></td>`;
        }).join("")}</tr>
        <tr><th>Demo 試玩版</th>${items.map((x) => `<td>${x.hasDemo === true ? `<span class="tag demo">有試玩版</span>` : x.hasDemo === false ? "未偵測到" : "尚未檢查"}</td>`).join("")}</tr>
        <tr><th>作業系統</th>${items.map((x) => {
          const p = Array.isArray(x.platforms) ? x.platforms : [];
          return `<td>${p.length ? p.map(formatOsLabel).join(" / ") : "未知"}</td>`;
        }).join("")}</tr>
        <tr><th>遊戲類型</th>${items.map((x) => {
          const gn = Array.isArray(x.genres) ? x.genres : [];
          return `<td>${escapeHtml(gn.join("、") || "未知")}</td>`;
        }).join("")}</tr>
        <tr><th>預計破關時間</th>${items.map((x) => {
          const hrs = x.ttb?.normally ?? x.ttb?.hastily ?? null;
          const isBest = shortestTtb !== null && hrs === shortestTtb;
          return `<td class="${isBest ? "highlight-best" : ""}">${hrs !== null ? `約 ${hrs} 小時` : "暫無資料"}</td>`;
        }).join("")}</tr>
        <tr><th>Steam 價格</th>${items.map((x) => {
          if (x.type === "deal" && x.storeId === "1") return `<td>${formatMoney(x.salePrice)}</td>`;
          if (x.steamDeal) return `<td>${formatMoney(x.steamDeal.salePrice)} ${x.steamDeal.isOnSale === "1" ? `(-${Math.round(Number(x.steamDeal.savings))}%)` : ""}</td>`;
          return `<td>暫無即時報價</td>`;
        }).join("")}</tr>
        <tr><th>Epic 價格</th>${items.map((x) => {
          if (x.type === "deal" && x.storeId === "25") return `<td>${formatMoney(x.salePrice)}</td>`;
          if (x.epicDeal) return `<td>${formatMoney(x.epicDeal.salePrice)} ${x.epicDeal.isOnSale === "1" ? `(-${Math.round(Number(x.epicDeal.savings))}%)` : ""}</td>`;
          return `<td>暫無即時報價</td>`;
        }).join("")}</tr>
        <tr><th>目前最低價</th>${priceVals.map((p) => {
          const isBest = lowestPrice !== null && p === lowestPrice;
          return `<td class="${isBest ? "highlight-best" : ""}">${Number.isFinite(p) ? formatMoney(p) : "暫無資料"}</td>`;
        }).join("")}</tr>
      </tbody>
    </table></div>`;

    body.querySelectorAll("button[data-rm-cmp]").forEach((btn) => {
      btn.addEventListener("click", () => {
        toggleCompare(btn.dataset.rmCmp);
        if (state.compareList.length) openCompareModal();
        else closeModal("compareModal");
      });
    });
  }

  function openWishlistModal() {
    const body = document.getElementById("wishlistBody");
    if (!body) return;
    const totalUsd = state.wishlist.reduce((sum, w) => sum + (Number.isFinite(w.priceUsd) ? w.priceUsd : 0), 0);
    const pct = Math.min(100, (totalUsd / Math.max(1, state.budgetUsd)) * 100);
    const over = totalUsd > state.budgetUsd;
    const unknownCount = state.wishlist.filter((w) => !Number.isFinite(w.priceUsd)).length;

    const rowsHtml = state.wishlist.length
      ? state.wishlist.map((w) => `
          <div class="wishlist-row">
            <div>
              <strong>${escapeHtml(w.nameZh || w.name)}</strong>
              <div style="font-size:12px;color:var(--muted);">
                ${Number.isFinite(w.priceUsd) ? `${escapeHtml(w.storeName || "參考價")}：${formatMoney(w.priceUsd)}` : "尚未同步即時價格（點進遊戲詳情查價）"}
              </div>
            </div>
            <div style="display:flex;gap:6px;">
              ${w.url ? `<a class="btn btn-primary btn-sm" href="${escapeHtml(safeHttpUrl(w.url))}" target="_blank" rel="noopener noreferrer">前往</a>` : ""}
              <button class="btn btn-sm" data-rm-wish="${escapeHtml(w.key)}">移除</button>
            </div>
          </div>`).join("")
      : `<div class="empty-state">目前待買清單是空的，去挑幾款喜歡的遊戲加入吧！</div>`;

    const storageWarn = !state.storageOk
      ? `<p style="color:var(--amber);font-size:12px;margin:0 0 10px;">提醒：目前瀏覽環境（例如 Google Sites 沙盒）無法寫入本地儲存，請使用下方 JSON 匯出／貼上代碼來備份清單。</p>`
      : "";

    body.innerHTML = `
      ${storageWarn}
      <div class="budget-meter">
        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;">
          <div>
            <strong>總計參考金額：${formatMoney(totalUsd)}</strong>
            <span style="font-size:12px;color:${over ? "var(--rose)" : "var(--green)"};margin-left:8px;">
              ${over ? `已超出預算 ${formatMoney(totalUsd - state.budgetUsd)}` : `剩餘預算 ${formatMoney(state.budgetUsd - totalUsd)}`}
            </span>
            ${unknownCount ? `<div style="font-size:11px;color:var(--muted);">另有 ${unknownCount} 款尚未同步價格，暫不計入總額。</div>` : ""}
          </div>
          <label style="font-size:12px;display:flex;align-items:center;gap:6px;">
            預算上限（USD）：
            <input type="number" id="budgetInput" min="1" step="5" value="${state.budgetUsd}" style="width:90px;padding:5px 8px;border-radius:8px;border:1px solid var(--border);background:var(--bg-soft);" />
          </label>
        </div>
        <div class="progress-track"><div class="progress-fill ${over ? "over" : ""}" style="width:${pct}%;"></div></div>
      </div>
      ${rowsHtml}
      <div style="margin-top:16px;padding-top:12px;border-top:1px solid var(--border);">
        <h4 style="margin:0 0 6px;font-size:13px;">備份 / 還原清單（JSON 代碼）</h4>
        <textarea class="json-box" id="wishlistJsonBox" placeholder="可在此貼上匯出的 JSON 代碼進行還原"></textarea>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;">
          <button class="btn btn-sm" id="exportWishBtn">產生匯出 JSON</button>
          <button class="btn btn-primary btn-sm" id="importWishBtn">從 JSON 還原</button>
          <button class="btn btn-sm" id="clearWishBtn">清空清單</button>
        </div>
      </div>
    `;

    document.getElementById("budgetInput")?.addEventListener("change", (e) => {
      const val = Number(e.target.value);
      if (Number.isFinite(val) && val > 0) {
        state.budgetUsd = val;
        safeStorageSet(STORAGE_KEY_BUDGET, String(val));
        openWishlistModal();
      }
    });
    body.querySelectorAll("button[data-rm-wish]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.wishlist = state.wishlist.filter((w) => w.key !== btn.dataset.rmWish);
        saveWishlist();
        openWishlistModal();
        renderCurrentTab();
      });
    });
    document.getElementById("exportWishBtn")?.addEventListener("click", () => {
      const box = document.getElementById("wishlistJsonBox");
      if (!box) return;
      box.value = JSON.stringify({ budgetUsd: state.budgetUsd, wishlist: state.wishlist });
      box.select();
      showToast("已產生 JSON，全選複製即可保存！");
    });
    document.getElementById("importWishBtn")?.addEventListener("click", () => {
      try {
        const raw = JSON.parse(document.getElementById("wishlistJsonBox").value.trim());
        if (Array.isArray(raw)) state.wishlist = raw;
        else if (raw && Array.isArray(raw.wishlist)) {
          state.wishlist = raw.wishlist;
          if (Number.isFinite(Number(raw.budgetUsd))) state.budgetUsd = Number(raw.budgetUsd);
        } else throw new Error("格式不正確");
        saveWishlist();
        openWishlistModal();
        renderCurrentTab();
        showToast("已成功還原待買清單！");
      } catch {
        showToast("JSON 格式錯誤，請確認完整貼上。");
      }
    });
    document.getElementById("clearWishBtn")?.addEventListener("click", () => {
      state.wishlist = [];
      saveWishlist();
      openWishlistModal();
      renderCurrentTab();
    });

    openModal("wishlistModal");
  }

  function runQuizRecommend() {
    const mood = document.getElementById("quizMood")?.value || "any";
    const length = document.getElementById("quizLength")?.value || "any";
    const os = document.getElementById("quizOs")?.value || "any";
    const store = document.getElementById("quizStore")?.value || "all";

    const moodGenres = {
      any: [],
      story: ["Role-playing (RPG)", "Adventure"],
      action: ["Shooter", "Hack and slash/Beat 'em up", "Fighting", "Platform"],
      brain: ["Strategy", "Turn-based strategy (TBS)", "Puzzle", "Tactical"],
      chill: ["Indie", "Simulator", "Point-and-click"],
    };
    const targets = moodGenres[mood] || [];

    const scored = state.games.map((g) => {
      let score = (g.total_rating || 50) * 0.5 + Math.min(30, (g.total_rating_count || 0) / 20);
      const reasons = [];
      if (targets.length && (g.genres || []).some((gn) => targets.includes(gn))) {
        score += 35;
        reasons.push("符合今天想玩的類型");
      }
      const hrs = getPlaytimeHours(g);
      if (length === "short") {
        if (hrs !== null && hrs <= 12) { score += 30; reasons.push(`約 ${hrs}h 好上手`); }
        else if (hrs !== null && hrs > 30) score -= 25;
      } else if (length === "medium") {
        if (hrs !== null && hrs >= 10 && hrs <= 35) { score += 30; reasons.push(`約 ${hrs}h 份量剛好`); }
      } else if (length === "long") {
        if (hrs !== null && hrs >= 30) { score += 30; reasons.push(`約 ${hrs}h 耐玩長篇`); }
      }
      if (os !== "any") {
        if ((g.platforms || []).includes(os)) { score += 20; reasons.push(`支援 ${formatOsLabel(os)}`); }
        else score -= 80;
      }
      if (store === "steam" && !g.steam_app_id && !g.steam_url) score -= 60;
      if (store === "epic" && !g.epic_url) score -= 60;
      return { game: g, score, reasons };
    }).sort((a, b) => b.score - a.score).slice(0, 3);

    const out = document.getElementById("quizResults");
    if (!out) return;
    out.innerHTML = scored.map(({ game, reasons }) => {
      const u = gameToUnified(game);
      const s = scoreToStars(u.steamReviewPct ?? u.rating100);
      return `<div class="card">
        <div class="card-cover-wrap" data-open="${escapeHtml(u.key)}">
          ${u.cover ? `<img src="${escapeHtml(u.cover)}" alt="${escapeHtml(u.name)}" />` : ""}
        </div>
        <div class="card-body">
          <h3 class="card-title" data-open="${escapeHtml(u.key)}">${escapeHtml(u.nameZh || u.name)}</h3>
          <div class="stars-row">
            <span class="stars">${renderStarsText(s)}</span>
            <span>${s !== null ? s.toFixed(1) : "—"}</span>
            ${renderReviewBadgeHtml(u)}
          </div>
          <div class="meta-tags">
            ${u.hasDemo === true ? `<span class="tag demo">有 Demo</span>` : ""}
            ${reasons.map((r) => `<span class="tag os">${escapeHtml(r)}</span>`).join("")}
          </div>
          <button class="btn btn-primary btn-sm" data-open="${escapeHtml(u.key)}">查看詳情與價格</button>
        </div>
      </div>`;
    }).join("");

    out.querySelectorAll("[data-open]").forEach((el) => {
      el.addEventListener("click", () => {
        closeModal("quizModal");
        openDetailModal(el.dataset.open);
      });
    });
  }

  function pickRandomGame() {
    if (state.tab === "deals" && state.deals.length) {
      const pick = state.deals[Math.floor(Math.random() * state.deals.length)];
      showToast(`🎲 隨機抽中：${pick.title}`);
      openDetailModal(dealKey(pick.dealID));
      return;
    }
    const pool = getFilteredCatalog();
    if (!pool.length) {
      showToast("目前篩選條件沒有可抽選的遊戲。");
      return;
    }
    const pick = pool[Math.floor(Math.random() * pool.length)];
    showToast(`🎲 隨機抽中：${pick.name_zh || pick.name}`);
    openDetailModal(catalogKey(pick.id));
  }

  function switchToLiveSearch(keyword) {
    state.tab = "deals";
    state.dealsSearch = keyword;
    state.dealsOnSale = false;
    const input = document.getElementById("dealSearchInput");
    const chk = document.getElementById("dealOnSale");
    if (input) input.value = keyword;
    if (chk) chk.checked = false;
    renderCurrentTab();
    fetchLiveDeals(0);
  }

  // ---------- Event Wiring ----------
  function bindUI() {
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.tab = btn.dataset.tab;
        renderCurrentTab();
      });
    });

    document.getElementById("currencyToggle")?.addEventListener("click", () => {
      if (!state.fxRate) return;
      state.currency = state.currency === "USD" ? "TWD" : "USD";
      safeStorageSet(STORAGE_KEY_CURRENCY, state.currency);
      syncCurrencyButton();
      renderCurrentTab();
    });

    document.getElementById("openQuizBtn")?.addEventListener("click", () => openModal("quizModal"));
    document.getElementById("heroQuizBtn")?.addEventListener("click", () => openModal("quizModal"));
    document.getElementById("heroDealsBtn")?.addEventListener("click", () => {
      state.tab = "deals";
      renderCurrentTab();
    });
    document.getElementById("runQuizBtn")?.addEventListener("click", runQuizRecommend);
    document.getElementById("randomBtn")?.addEventListener("click", pickRandomGame);
    document.getElementById("openWishlistBtn")?.addEventListener("click", openWishlistModal);
    document.getElementById("openCompareDockBtn")?.addEventListener("click", openCompareModal);
    document.getElementById("clearCompareBtn")?.addEventListener("click", () => {
      state.compareList = [];
      updateCompareDock();
      renderCurrentTab();
    });

    document.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll(".modal-backdrop").forEach((bd) => {
      bd.addEventListener("click", (e) => {
        if (e.target === bd) bd.classList.add("hidden");
      });
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeAllModals();
    });

    const catSearch = document.getElementById("catalogSearch");
    catSearch?.addEventListener("input", () => {
      state.search = catSearch.value;
      state.catalogPage = 0;
      renderCatalog();
    });
    catSearch?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && catSearch.value.trim()) {
        switchToLiveSearch(catSearch.value.trim());
      }
    });
    document.getElementById("liveSearchJumpBtn")?.addEventListener("click", () => {
      switchToLiveSearch(catSearch ? catSearch.value.trim() : "");
    });
    document.getElementById("preferredStore")?.addEventListener("change", (e) => {
      state.preferredStore = e.target.value;
      state.catalogPage = 0;
      renderCatalog();
    });
    document.getElementById("timeFilter")?.addEventListener("change", (e) => {
      state.timeFilter = e.target.value;
      state.catalogPage = 0;
      renderCatalog();
    });
    document.getElementById("releaseFilter")?.addEventListener("change", (e) => {
      state.releaseFilter = e.target.value;
      state.catalogPage = 0;
      renderCatalog();
    });
    document.getElementById("minStarsFilter")?.addEventListener("change", (e) => {
      state.minStars = Number(e.target.value) || 0;
      state.catalogPage = 0;
      renderCatalog();
    });
    document.getElementById("catalogSort")?.addEventListener("change", (e) => {
      state.catalogSort = e.target.value;
      state.catalogPage = 0;
      renderCatalog();
    });
    document.querySelectorAll("#osChips button[data-os]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const os = btn.dataset.os;
        if (state.selectedOS.has(os)) state.selectedOS.delete(os);
        else state.selectedOS.add(os);
        btn.classList.toggle("os-active");
        state.catalogPage = 0;
        renderCatalog();
      });
    });
    document.getElementById("demoOnlyChip")?.addEventListener("click", (e) => {
      state.demoOnly = !state.demoOnly;
      e.currentTarget.classList.toggle("demo-active", state.demoOnly);
      state.catalogPage = 0;
      renderCatalog();
    });
    const autoTrEl = document.getElementById("autoTranslateToggle");
    if (autoTrEl) {
      state.autoTranslate = autoTrEl.checked;
      autoTrEl.addEventListener("change", (e) => {
        state.autoTranslate = e.target.checked;
        showToast(state.autoTranslate ? "已開啟詳情自動翻譯" : "已關閉自動翻譯（仍可手動翻譯）");
      });
    }
    document.getElementById("resetCatalogBtn")?.addEventListener("click", () => {
      state.search = "";
      state.preferredStore = "all";
      state.selectedOS.clear();
      state.selectedGenres.clear();
      state.timeFilter = "all";
      state.releaseFilter = "all";
      state.minStars = 0;
      state.demoOnly = false;
      state.catalogSort = "popular";
      state.catalogPage = 0;
      if (catSearch) catSearch.value = "";
      document.getElementById("preferredStore").value = "all";
      document.getElementById("timeFilter").value = "all";
      document.getElementById("releaseFilter").value = "all";
      document.getElementById("minStarsFilter").value = "0";
      document.getElementById("catalogSort").value = "popular";
      document.querySelectorAll("#osChips .chip").forEach((c) => c.classList.remove("os-active"));
      document.querySelectorAll("#genreChips .chip").forEach((c) => c.classList.remove("active"));
      document.getElementById("demoOnlyChip")?.classList.remove("demo-active");
      renderCatalog();
    });
    document.getElementById("loadPricesBtn")?.addEventListener("click", () => {
      const filtered = getFilteredCatalog();
      const start = state.catalogPage * PAGE_SIZE;
      hydrateSteamPricesForVisible(filtered.slice(start, start + PAGE_SIZE));
    });

    // Live Deals controls
    document.getElementById("fetchDealsBtn")?.addEventListener("click", () => {
      state.dealsSearch = document.getElementById("dealSearchInput").value;
      state.dealsStore = document.getElementById("dealStore").value;
      state.dealsSort = document.getElementById("dealSort").value;
      state.dealsUpperPrice = document.getElementById("dealUpperPrice").value;
      state.dealsMinSteam = document.getElementById("dealMinSteam").value;
      state.dealsMinMeta = document.getElementById("dealMinMeta").value;
      state.dealsMaxAge = document.getElementById("dealMaxAge").value;
      state.dealsOnSale = document.getElementById("dealOnSale").checked;
      state.dealsAAA = document.getElementById("dealAAA").checked;
      fetchLiveDeals(0);
    });
    document.getElementById("dealSearchInput")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") document.getElementById("fetchDealsBtn")?.click();
    });
  }

  // ---------- Boot ----------
  loadLocalPrefs();
  bindUI();
  syncCurrencyButton();
  loadGamesData();
  loadFxRate();
})();
