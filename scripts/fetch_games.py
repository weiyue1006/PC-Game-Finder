import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

TWITCH_TOKEN_URL = "https://id.twitch.tv/oauth2/token"
IGDB_BASE_URL = "https://api.igdb.com/v4"
USER_AGENT = "PC-Game-Finder/1.0 (GitHub Actions)"
REQUEST_INTERVAL = 0.35  # 保持低於 IGDB 每秒 4 次請求上限

PLATFORM_MAP = {
    6: "windows",
    14: "mac",
    3: "linux",
}

OUTPUT_PATH = Path("data/games.json")


def get_env_required(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        print(f"錯誤：找不到環境變數 {name}，請確認 GitHub Secrets 已設定。", file=sys.stderr)
        sys.exit(1)
    return value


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
        steam_ids.add(1)  # 備援：Steam 常見 source ID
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


def fetch_games_slice(
    where_clause: str,
    pages: int,
    client_id: str,
    token: str,
) -> list:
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

    print("1/5 取得 Twitch OAuth Token...")
    token = get_twitch_token(client_id, client_secret)

    print("2/5 偵測商店來源與遊戲類型...")
    steam_ids, epic_ids = detect_external_sources(client_id, token)
    playable_types = detect_playable_game_types(client_id, token)

    base_filter = "platforms = (6,14,3) & version_parent = null & cover != null"
    if playable_types:
        type_str = ",".join(str(t) for t in playable_types)
        base_filter += f" & game_type = ({type_str})"

    now_ts = int(time.time())
    three_years_ago_ts = now_ts - (3 * 365 * 86400)

    print("3/5 抓取熱門與近期 PC 遊戲...")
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

    print("4/5 抓取破關時數與 Steam / Epic 關聯...")
    ttb_map = fetch_time_to_beats(game_ids, client_id, token)
    links_map = fetch_external_links(game_ids, steam_ids, epic_ids, client_id, token)

    print("5/5 整理並輸出 data/games.json...")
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
        total_rating = g.get("total_rating")
        user_rating = g.get("rating")
        critic_rating = g.get("aggregated_rating")

        records.append(
            {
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
        )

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
