import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

TWITCH_TOKEN_URL = "https://id.twitch.tv/oauth2/token"
IGDB_BASE_URL = "https://api.igdb.com/v4"
STEAM_APPDETAILS_URL = "https://store.steampowered.com/api/appdetails"
STEAM_APPREVIEWS_URL = "https://store.steampowered.com/appreviews"
USER_AGENT = "PC-Game-Finder/1.1 (GitHub Actions)"

REQUEST_INTERVAL = 0.35   # 低於 IGDB 每秒 4 次限制
STEAM_INTERVAL = 0.7      # 避免連續請求 Steam 商店端點過快
MAX_STEAM_ENRICH = 50     # 每次執行最多補抓 50 款未快取/過期的 Steam 遊戲
STEAM_CACHE_TTL = 7 * 86400  # 快取保留 7 天

PLATFORM_MAP = {
    6: "windows",
    14: "mac",
    3: "linux",
}

STEAM_EXTRA_KEYS = (
    "has_demo",
    "demo_appid",
    "demo_url",
    "header_image",
    "summary_zh",
    "name_zh",
    "steam_review_desc",
    "steam_review_pct",
    "steam_review_count",
    "steam_reviews",
    "steam_checked_at",
)

OUTPUT_PATH = Path("data/games.json")


class SteamRateLimitError(RuntimeError):
    pass


def get_env_required(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        print(f"錯誤：找不到環境變數 {name}，請確認 GitHub Secrets 已設定。", file=sys.stderr)
        sys.exit(1)
    return value


def has_cjk(text: str) -> bool:
    return bool(re.search(r"[\u4e00-\u9fff]", text or ""))


def clean_text(raw: str, limit: int = 380) -> str:
    if not raw:
        return ""
    text = re.sub(r"<br\s*/?>|</p>", " ", str(raw), flags=re.IGNORECASE)
    text = re.sub(r"<[^>]+>", " ", text)
    text = html.unescape(text)
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) > limit:
        return text[:limit].rstrip() + "..."
    return text


def safe_http_url(url) -> str | None:
    if isinstance(url, str) and url.startswith(("https://", "http://")):
        return url
    return None


def get_twitch_token(client_id: str, client_secret: str) -> str:
    payload = urllib.parse.urlencode(
        {
            "client_id": client_id,
            "client_secret": client_secret,
            "grant_type": "client_credentials",
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        TWITCH_TOKEN_URL,
        data=payload,
        headers={
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": USER_AGENT,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    token = data.get("access_token")
    if not token:
        raise RuntimeError(f"Twitch Token 回應異常：{data}")
    return token


def igdb_post(endpoint: str, query: str, client_id: str, token: str) -> list:
    url = f"{IGDB_BASE_URL}/{endpoint}"
    body = query.encode("utf-8")
    headers = {
        "Client-ID": client_id,
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
        "Content-Type": "text/plain",
        "User-Agent": USER_AGENT,
    }
    for attempt in range(4):
        time.sleep(REQUEST_INTERVAL)
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            err_text = err.read().decode("utf-8", errors="ignore")
            if err.code == 429 and attempt < 3:
                retry_after = err.headers.get("Retry-After")
                wait_sec = float(retry_after) if retry_after and retry_after.isdigit() else 2.0 * (attempt + 1)
                print(f"觸發 429 限流，等待 {wait_sec:.1f} 秒後重試（{endpoint}）...")
                time.sleep(wait_sec)
                continue
            if 500 <= err.code < 600 and attempt < 3:
                time.sleep(2.0 * (attempt + 1))
                continue
            raise RuntimeError(f"IGDB API 錯誤 {err.code}（{endpoint}）：{err_text}") from err
        except urllib.error.URLError:
            if attempt < 3:
                time.sleep(2.0 * (attempt + 1))
                continue
            raise
    return []


def steam_get_json(url: str) -> dict | None:
    time.sleep(STEAM_INTERVAL)
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (compatible; PC-Game-Finder/1.1)",
            "Accept": "application/json",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        if err.code in (429, 403):
            raise SteamRateLimitError(f"Steam 回傳 HTTP {err.code}") from err
        return None
    except (urllib.error.URLError, json.JSONDecodeError, TimeoutError):
        return None


def load_previous_steam_cache() -> dict[int, dict]:
    if not OUTPUT_PATH.exists():
        return {}
    try:
        old = json.loads(OUTPUT_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    cache: dict[int, dict] = {}
    for g in old.get("games", []):
        gid = g.get("id")
        if isinstance(gid, int) and g.get("steam_checked_at"):
            cache[gid] = {k: g.get(k) for k in STEAM_EXTRA_KEYS}
    print(f"已載入既有 Steam 快取：{len(cache)} 筆。")
    return cache


def parse_reviews(payload: dict | None, language: str, max_items: int) -> list[dict]:
    if not isinstance(payload, dict) or payload.get("success") != 1:
        return []
    items = []
    for r in payload.get("reviews") or []:
        text = clean_text(r.get("review", ""), limit=340)
        if not text:
            continue
        author = r.get("author") or {}
        playtime_min = author.get("playtime_forever")
        hours = round(playtime_min / 60, 1) if isinstance(playtime_min, (int, float)) and playtime_min > 0 else None
        items.append(
            {
                "text": text,
                "voted_up": bool(r.get("voted_up", True)),
                "language": language,
                "hours": hours,
            }
        )
        if len(items) >= max_items:
            break
    return items


def fetch_steam_extra(app_id: str) -> dict:
    result = {k: None for k in STEAM_EXTRA_KEYS}
    result["steam_reviews"] = []

    details_url = f"{STEAM_APPDETAILS_URL}?appids={urllib.parse.quote(app_id)}&l=tchinese"
    details_payload = steam_get_json(details_url)
    app_block = details_payload.get(app_id) if isinstance(details_payload, dict) else None
    if isinstance(app_block, dict) and app_block.get("success") and isinstance(app_block.get("data"), dict):
        d = app_block["data"]
        demos = d.get("demos")
        if isinstance(demos, list) and demos:
            result["has_demo"] = True
            first_demo_id = str(demos[0].get("appid", "")).strip()
            if first_demo_id.isdigit():
                result["demo_appid"] = first_demo_id
                result["demo_url"] = f"https://store.steampowered.com/app/{first_demo_id}/"
        else:
            result["has_demo"] = False

        result["header_image"] = safe_http_url(d.get("header_image"))
        short_desc = clean_text(d.get("short_description", ""), limit=380)
        if short_desc and has_cjk(short_desc):
            result["summary_zh"] = short_desc
        localized_name = clean_text(d.get("name", ""), limit=120)
        if localized_name and has_cjk(localized_name):
            result["name_zh"] = localized_name

    # Overall Steam review summary across all languages
    summary_url = f"{STEAM_APPREVIEWS_URL}/{urllib.parse.quote(app_id)}?json=1&language=all&purchase_type=all&num_per_page=0"
    summary_payload = steam_get_json(summary_url)
    if isinstance(summary_payload, dict) and isinstance(summary_payload.get("query_summary"), dict):
        qs = summary_payload["query_summary"]
        total_reviews = qs.get("total_reviews") or 0
        total_pos = qs.get("total_positive") or 0
        desc = str(qs.get("review_score_desc") or "").strip()
        if desc:
            result["steam_review_desc"] = desc
        if isinstance(total_reviews, int) and total_reviews > 0:
            result["steam_review_count"] = total_reviews
            result["steam_review_pct"] = round((total_pos / total_reviews) * 100)

    # Prefer Traditional Chinese reviews, fall back to English if fewer than 2
    tc_url = f"{STEAM_APPREVIEWS_URL}/{urllib.parse.quote(app_id)}?json=1&language=tchinese&purchase_type=all&num_per_page=3&filter=all"
    reviews = parse_reviews(steam_get_json(tc_url), "tchinese", 3)
    if len(reviews) < 2:
        en_url = f"{STEAM_APPREVIEWS_URL}/{urllib.parse.quote(app_id)}?json=1&language=english&purchase_type=all&num_per_page=3&filter=all"
        reviews.extend(parse_reviews(steam_get_json(en_url), "english", 3 - len(reviews)))
    result["steam_reviews"] = reviews
    result["steam_checked_at"] = int(time.time())
    return result


def enrich_steam_games(
    merged_by_id: dict[int, dict],
    links_map: dict[int, dict],
    previous_cache: dict[int, dict],
    three_years_ago_ts: int,
) -> dict[int, dict]:
    steam_map = dict(previous_cache)
    now_ts = int(time.time())

    candidates = []
    for gid, g in merged_by_id.items():
        app_id = str(links_map.get(gid, {}).get("steam_app_id") or "").strip()
        if app_id.isdigit():
            candidates.append((gid, app_id, g))

    # Prioritize recent releases and high review count games (matches Featured carousel)
    candidates.sort(
        key=lambda item: (
            1 if (isinstance(item[2].get("first_release_date"), (int, float)) and item[2]["first_release_date"] >= three_years_ago_ts) else 0,
            item[2].get("total_rating_count") or 0,
        ),
        reverse=True,
    )

    fetched = 0
    for gid, app_id, g in candidates:
        cached = steam_map.get(gid)
        if cached and isinstance(cached.get("steam_checked_at"), int):
            if now_ts - cached["steam_checked_at"] < STEAM_CACHE_TTL:
                continue
        if fetched >= MAX_STEAM_ENRICH:
            break
        try:
            print(f"  Steam 補抓 ({fetched + 1}/{MAX_STEAM_ENRICH})：{g.get('name')} (appID={app_id})")
            steam_map[gid] = fetch_steam_extra(app_id)
            fetched += 1
        except SteamRateLimitError as err:
            print(f"  偵測到限流，暫停後續 Steam 補抓（保留已取得與快取資料）：{err}")
            break

    print(f"本次 Steam 補抓完成：新更新 {fetched} 款。")
    return steam_map


def fetch_all_rows(endpoint: str, fields: str, client_id: str, token: str, max_pages: int = 10) -> list:
    rows = []
    for page in range(max_pages):
        offset = page * 50
        batch = igdb_post(endpoint, f"fields {fields}; limit 50; offset {offset};", client_id, token)
        if not batch:
            break
        rows.extend(batch)
        if len(batch) < 50:
            break
    return rows


def detect_external_sources(client_id: str, token: str) -> tuple[set[int], set[int]]:
    sources = fetch_all_rows("external_game_sources", "id,name", client_id, token)
    steam_ids: set[int] = set()
    epic_ids: set[int] = set()
    for s in sources:
        sid = s.get("id")
        name = str(s.get("name", "")).strip().lower()
        if not isinstance(sid, int):
            continue
        if name == "steam":
            steam_ids.add(sid)
        elif name in ("epic game store", "epic games store", "epic games"):
            epic_ids.add(sid)
    if not steam_ids:
        steam_ids.add(1)
    print(f"偵測到商店來源 ID — Steam: {sorted(steam_ids)}, Epic: {sorted(epic_ids)}")
    return steam_ids, epic_ids


def detect_playable_game_types(client_id: str, token: str) -> list[int]:
    try:
        types = fetch_all_rows("game_types", "*", client_id, token, max_pages=3)
    except RuntimeError:
        return []
    keep_keywords = {"main game", "remake", "remaster", "standalone expansion"}
    matched = []
    for t in types:
        tid = t.get("id")
        label = str(t.get("type") or t.get("name") or "").strip().lower()
        if isinstance(tid, int) and label in keep_keywords:
            matched.append(tid)
    print(f"篩選遊戲類型 ID：{matched}")
    return matched


def fetch_games_slice(where_clause: str, pages: int, client_id: str, token: str) -> list:
    fields = (
        "id,name,summary,cover.image_id,genres.name,"
        "platforms.id,platforms.name,first_release_date,"
        "rating,aggregated_rating,total_rating,total_rating_count,"
        "similar_games,slug"
    )
    results = []
    for page in range(pages):
        offset = page * 50
        query = (
            f"fields {fields}; "
            f"where {where_clause}; "
            f"sort total_rating_count desc; "
            f"limit 50; offset {offset};"
        )
        batch = igdb_post("games", query, client_id, token)
        if not batch:
            break
        results.extend(batch)
        if len(batch) < 50:
            break
    return results


def fetch_time_to_beats(game_ids: list[int], client_id: str, token: str) -> dict[int, dict]:
    ttb_map: dict[int, dict] = {}
    for i in range(0, len(game_ids), 50):
        chunk = game_ids[i : i + 50]
        ids_str = ",".join(str(gid) for gid in chunk)
        query = (
            f"fields game_id,hastily,normally,completely,count; "
            f"where game_id = ({ids_str}); limit 50;"
        )
        rows = igdb_post("game_time_to_beats", query, client_id, token)
        for row in rows:
            gid = row.get("game_id")
            if not isinstance(gid, int):
                continue
            entry = {}
            for key in ("hastily", "normally", "completely"):
                val = row.get(key)
                if isinstance(val, (int, float)) and val > 0:
                    entry[key] = round(val / 3600, 1)
            if entry:
                ttb_map[gid] = entry
    return ttb_map


def fetch_external_links(
    game_ids: list[int],
    steam_ids: set[int],
    epic_ids: set[int],
    client_id: str,
    token: str,
) -> dict[int, dict]:
    target_sources = sorted(steam_ids | epic_ids)
    if not target_sources:
        return {}
    src_str = ",".join(str(s) for s in target_sources)
    links_map: dict[int, dict] = {}
    for i in range(0, len(game_ids), 15):
        chunk = game_ids[i : i + 15]
        ids_str = ",".join(str(gid) for gid in chunk)
        query = (
            f"fields game,uid,url,external_game_source; "
            f"where game = ({ids_str}) & external_game_source = ({src_str}); "
            f"limit 50;"
        )
        rows = igdb_post("external_games", query, client_id, token)
        for row in rows:
            gid = row.get("game")
            src = row.get("external_game_source")
            if not isinstance(gid, int):
                continue
            info = links_map.setdefault(gid, {})
            uid = str(row.get("uid", "")).strip()
            url = str(row.get("url", "")).strip()
            if src in steam_ids:
                if uid and "steam_app_id" not in info:
                    info["steam_app_id"] = uid
                if url and "steam_url" not in info:
                    info["steam_url"] = url
            elif src in epic_ids:
                if url and "epic_url" not in info:
                    info["epic_url"] = url
    return links_map


def format_release_date(ts) -> str | None:
    if not isinstance(ts, (int, float)):
        return None
    try:
        return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%d")
    except (OSError, OverflowError, ValueError):
        return None


def main() -> None:
    client_id = get_env_required("IGDB_CLIENT_ID")
    client_secret = get_env_required("IGDB_CLIENT_SECRET")

    previous_steam_cache = load_previous_steam_cache()

    print("1/6 取得 Twitch OAuth Token...")
    token = get_twitch_token(client_id, client_secret)

    print("2/6 偵測商店來源與遊戲類型...")
    steam_ids, epic_ids = detect_external_sources(client_id, token)
    playable_types = detect_playable_game_types(client_id, token)

    base_filter = "platforms = (6,14,3) & version_parent = null & cover != null"
    if playable_types:
        type_str = ",".join(str(t) for t in playable_types)
        base_filter += f" & game_type = ({type_str})"

    now_ts = int(time.time())
    three_years_ago_ts = now_ts - (3 * 365 * 86400)

    print("3/6 抓取熱門與近期 PC 遊戲...")
    popular_games = fetch_games_slice(f"{base_filter} & total_rating_count >= 20", 4, client_id, token)
    recent_games = fetch_games_slice(
        f"{base_filter} & first_release_date >= {three_years_ago_ts} "
        f"& first_release_date <= {now_ts} & total_rating_count >= 5",
        2,
        client_id,
        token,
    )

    merged_by_id: dict[int, dict] = {}
    for g in popular_games + recent_games:
        gid = g.get("id")
        if isinstance(gid, int) and gid not in merged_by_id:
            merged_by_id[gid] = g

    game_ids = list(merged_by_id.keys())
    print(f"合併去重後共 {len(game_ids)} 款 PC 遊戲。")
    if not game_ids:
        raise RuntimeError("未抓到任何遊戲資料，請檢查 IGDB 篩選條件或憑證。")

    print("4/6 抓取破關時數與 Steam / Epic 關聯...")
    ttb_map = fetch_time_to_beats(game_ids, client_id, token)
    links_map = fetch_external_links(game_ids, steam_ids, epic_ids, client_id, token)

    print("5/6 補抓 Steam Demo、橫版封面、繁中簡介與玩家評論...")
    steam_map = enrich_steam_games(merged_by_id, links_map, previous_steam_cache, three_years_ago_ts)

    print("6/6 整理並輸出 data/games.json...")
    valid_ids = set(game_ids)
    records = []
    for gid in game_ids:
        g = merged_by_id[gid]
        cover_obj = g.get("cover") or {}
        image_id = cover_obj.get("image_id") if isinstance(cover_obj, dict) else None
        cover_url = (
            f"https://images.igdb.com/igdb/image/upload/t_cover_big/{image_id}.jpg"
            if image_id
            else None
        )

        os_list = []
        for p in g.get("platforms") or []:
            pid = p.get("id") if isinstance(p, dict) else None
            if pid in PLATFORM_MAP and PLATFORM_MAP[pid] not in os_list:
                os_list.append(PLATFORM_MAP[pid])

        genres = [
            g_item["name"]
            for g_item in (g.get("genres") or [])
            if isinstance(g_item, dict) and g_item.get("name")
        ]

        sim_ids = [
            sid for sid in (g.get("similar_games") or []) if isinstance(sid, int) and sid in valid_ids
        ][:6]

        ext = links_map.get(gid, {})
        st = steam_map.get(gid, {})
        total_rating = g.get("total_rating")
        user_rating = g.get("rating")
        critic_rating = g.get("aggregated_rating")

        record = {
            "id": gid,
            "name": g.get("name"),
            "slug": g.get("slug"),
            "summary": g.get("summary") or "",
            "cover_url": cover_url,
            "genres": genres,
            "platforms": os_list,
            "release_date": format_release_date(g.get("first_release_date")),
            "release_ts": g.get("first_release_date"),
            "rating": round(user_rating, 1) if isinstance(user_rating, (int, float)) else None,
            "critic_rating": round(critic_rating, 1) if isinstance(critic_rating, (int, float)) else None,
            "total_rating": round(total_rating, 1) if isinstance(total_rating, (int, float)) else None,
            "total_rating_count": g.get("total_rating_count") or 0,
            "time_to_beat_hours": ttb_map.get(gid),
            "similar_ids": sim_ids,
            "steam_app_id": ext.get("steam_app_id"),
            "steam_url": ext.get("steam_url"),
            "epic_url": ext.get("epic_url"),
        }
        for k in STEAM_EXTRA_KEYS:
            record[k] = st.get(k) if k != "steam_reviews" else (st.get("steam_reviews") or [])
        records.append(record)

    records.sort(key=lambda x: x["total_rating_count"], reverse=True)

    output = {
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "count": len(records),
        "games": records,
    }
    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT_PATH.write_text(json.dumps(output, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"完成！已寫入 {OUTPUT_PATH}（共 {len(records)} 款遊戲）。")


if __name__ == "__main__":
    main()
