"""
Reads the latest public posts of the competitor accounts, always logged out. Run by learn.yml inside
a container that has no secrets (README, "Competitors").

  read.py instaloader <out.json> <posts> <handle>...
  read.py camoufox    <out.json> <posts> <handle>...   only the accounts out.json doesn't have yet
  read.py parse       <pages.json> <posts> <handle>    tests: saved pages, no network

Per account: the profile page (captions, followers), the Reels tab (play counts) and one page per
post (date, likes, comments). One try per page, a pause between pages, and the first refusal
(401, 403, 429, login page) ends the pass for every account.

The Actions log is public: only counts and the fixed reason codes below are printed. The posts go to
out.json, which stays on the runner. Only the standard library is imported at the top.
"""
import json
import os
import random
import re
import sys
import time

PAUSE = (4, 8)
BUDGET_S = 12 * 60  # stop by ourselves before the workflow step is cut off
STOP = {"login_wall", "http_401", "http_403", "http_429"}
MEDIA_TYPE = {1: "photo", 2: "reel", 8: "carousel"}
SCRIPT = re.compile(r'<script type="application/json"[^>]*>(.*?)</script>', re.S)


class ReadError(Exception):
    """code: login_wall | http_<status> | not_found | page_changed | private | network | timeout"""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


# --- Reading the pages (pure) ---


def embedded(obj):
    """The data of every query result a page of instagram.com carries."""
    if isinstance(obj, dict):
        box = obj.get("__bbox")
        result = box.get("result") if isinstance(box, dict) else None
        if isinstance(result, dict) and isinstance(result.get("data"), dict):
            yield result["data"]
        for v in obj.values():
            yield from embedded(v)
    elif isinstance(obj, list):
        for v in obj:
            yield from embedded(v)


def page_data(html):
    out = []
    for m in SCRIPT.finditer(html):
        try:
            out.extend(embedded(json.loads(m.group(1))))
        except ValueError:
            pass
    return out


def count(v):
    """A public number, or None when it is hidden or missing (never 0 for "unknown")."""
    return v if isinstance(v, int) and not isinstance(v, bool) and v >= 0 else None


def highest(*values):
    known = [v for v in map(count, values) if v is not None]
    return max(known) if known else None


def user_of(data):
    user = {}
    for d in data:
        user.update(d.get("xig_user_by_username") or {})
    return user


def nodes(connection):
    return [e["node"] for e in (connection or {}).get("edges") or [] if isinstance(e, dict) and isinstance(e.get("node"), dict)]


def profile_of(data):
    """(followers, shortcodes of the first posts) of a profile page."""
    user = user_of(data)
    if not user:
        raise ReadError("page_changed")
    if user.get("is_private"):
        raise ReadError("private")
    if "polaris_ordered_timeline_connection" not in user:
        raise ReadError("page_changed")
    codes = [n["code"] for n in nodes(user["polaris_ordered_timeline_connection"]) if n.get("code")]
    return count(user.get("follower_count")), codes


def reels_of(data):
    """shortcode -> the numbers on the Reels tab."""
    return {n["code"]: n for n in nodes(user_of(data).get("polaris_clips_connection")) if n.get("code")}


def media_of(data):
    for d in data:
        m = d.get("xig_polaris_media")
        if m:
            if not m.get("if_not_gated_logged_out"):
                raise ReadError("login_wall")
            return m["if_not_gated_logged_out"]
    raise ReadError("page_changed")


def to_post(media, reel=None):
    """The stored fields of one post. `reel`: its Reels tab entry."""
    reel = reel or {}
    kind = MEDIA_TYPE.get(media.get("media_type"))
    taken = media.get("taken_at")
    if not kind or not isinstance(taken, int) or not media.get("code"):
        raise ReadError("page_changed")
    caption = media.get("caption")
    text = (caption.get("text") if isinstance(caption, dict) else caption) or ""
    views = None
    if kind == "reel":
        views = highest(media.get("view_count"), media.get("play_count"), reel.get("view_count"), reel.get("play_count"))
    return {
        "shortcode": media["code"],
        "type": kind,
        "date": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(taken)),
        "caption": text,
        "views": views,
        "likes": highest(media.get("like_count"), reel.get("like_count")),
        "comments": highest(media.get("comment_count"), reel.get("comment_count")),
        "hashtags": list(dict.fromkeys(t.lower() for t in re.findall(r"#(\w+)", text))),
    }


# --- One pass over an account ---


def read_account(handle, limit, load, pause):
    """`load(path)` returns a page's data or raises ReadError. A reel tab or post that can't be read
    costs only itself, unless Instagram refuses us: then what we have is kept and `error` says why."""
    followers, codes = profile_of(load(handle + "/"))
    acc = {"followers": followers, "posts": [], "error": None}
    reels = {}
    try:
        pause()
        reels = reels_of(load(handle + "/reels/"))
        if not reels:
            acc["error"] = "no_views"
    except ReadError as e:
        acc["error"] = e.code
    for code in codes[:limit]:
        if acc["error"] in STOP or acc["error"] == "timeout":
            break
        try:
            pause()
            acc["posts"].append(to_post(media_of(load("p/%s/" % code)), reels.get(code)))
        except ReadError as e:
            acc["error"] = e.code
    if codes and not acc["posts"]:
        raise ReadError(acc["error"] or "page_changed")
    return acc


def run(method, out_path, limit, handles, load):
    out = {}
    if os.path.exists(out_path):
        with open(out_path, encoding="utf-8") as f:
            out = json.load(f)
    started = time.monotonic()

    def pause():
        if time.monotonic() - started > BUDGET_S:
            raise ReadError("timeout")
        time.sleep(random.uniform(*PAUSE))

    refused = None
    for i, handle in enumerate(handles):
        old = out.get(handle) or {}
        if old.get("posts"):
            continue
        try:
            if refused:
                raise ReadError(refused)
            if i:
                pause()
            acc = read_account(handle, limit, load, pause)
        except ReadError as e:
            acc = {"followers": None, "posts": [], "error": e.code}
        except Exception as e:  # noqa: BLE001  the message may hold page text: only its type is shown
            acc = {"followers": None, "posts": [], "error": "error_" + type(e).__name__}
        if acc["error"] in STOP:
            refused = acc["error"]
        out[handle] = {**acc, "method": method, "tried": (old.get("tried") or []) + [method]}
        print("%s %s: %d posts%s" % (method, handle, len(acc["posts"]), ", " + acc["error"] if acc["error"] else ""))
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(out, f)


# --- The two ways to load a page ---


def with_instaloader(out_path, limit, handles):
    import instaloader
    from instaloader import exceptions as ex

    # Anonymous, one try per page, no waiting out a rate limit.
    ctx = instaloader.Instaloader(quiet=True, sleep=False, max_connection_attempts=1, request_timeout=30, iphone_support=False).context

    def load(path):
        try:
            return ctx.get_page_data(path)
        except ex.LoginRequiredException:
            raise ReadError("login_wall") from None
        except ex.QueryReturnedNotFoundException:
            raise ReadError("not_found") from None
        except ex.InstaloaderException as e:
            m = re.match(r"(\d{3}) ", str(e))
            raise ReadError("http_" + m.group(1) if m else "network") from None

    run("instaloader", out_path, limit, handles, load)


def with_camoufox(out_path, limit, handles):
    from camoufox.sync_api import Camoufox
    from playwright.sync_api import Error

    with Camoufox(headless="virtual") as browser:
        page = browser.new_page()
        # Only the page itself: no pictures, videos or fonts.
        page.route("**/*", lambda r: r.abort() if r.request.resource_type in ("image", "media", "font") else r.continue_())

        def load(path):
            try:
                res = page.goto("https://www.instagram.com/" + path, wait_until="domcontentloaded", timeout=45_000)
                if "/accounts/login" in page.url or "/challenge" in page.url:
                    raise ReadError("login_wall")
                if res is None:
                    raise ReadError("network")
                if res.status == 404:
                    raise ReadError("not_found")
                if res.status != 200:
                    raise ReadError("http_%d" % res.status)
                return page_data(res.text())
            except Error:
                raise ReadError("network") from None

        run("camoufox", out_path, limit, handles, load)


def parse(pages_path, limit, handle):
    with open(pages_path, encoding="utf-8") as f:
        pages = json.load(f)

    def load(path):
        page = pages.get(path)
        if not isinstance(page, str):
            raise ReadError(page["error"] if page else "not_found")
        return page_data(page)

    try:
        acc = read_account(handle, limit, load, lambda: None)
    except ReadError as e:
        acc = {"followers": None, "posts": [], "error": e.code}
    print(json.dumps(acc))


if __name__ == "__main__":
    mode, path, n, *names = sys.argv[1:]
    if mode == "parse":
        parse(path, int(n), names[0])
    else:
        {"instaloader": with_instaloader, "camoufox": with_camoufox}[mode](path, int(n), names)
