"""Writes pages.json: Instagram's logged-out page structure (seen 2026-12-24) with invented posts."""
import json
from pathlib import Path

POSTS = [
    # code, media_type, taken_at, caption, likes, comments, plays on the Reels tab
    ("AAAAAAAAAA1", 2, 1798000000, "ZebraKit draws purple maps from plain spreadsheets while you sleep tonight.\n\nRepo: https://github.com/acme/ZebraKit\n\n#OpenSource #maps #opensource", 900, 12, 50000),
    ("AAAAAAAAAA2", 2, 1797900000, "Stop paying for quokka trackers. #github", 40, 0, 4000),
    ("AAAAAAAAAA3", 8, 1797800000, "5 lantern tools for tidy desks", 120, 3, None),
    ("AAAAAAAAAA4", 1, 1797700000, None, -1, 2, None),
]


def page(*datas):
    blob = json.dumps({"require": [["x", {"__bbox": {"result": {"data": d}}}] for d in datas]})
    return '<html><script type="application/json" data-sjs>%s</script><script type="application/json">{broken</script></html>' % blob


def conn(nodes):
    return {"edges": [{"node": n, "cursor": "c"} for n in nodes], "page_info": {"has_next_page": True}}


pages = {
    "acme.demo/": page(
        {"xig_user_by_username": {"pk": "1", "username": "acme.demo", "is_private": False, "follower_count": 2000}},
        {"xig_user_by_username": {"pk": "1", "polaris_ordered_timeline_connection": conn([{"code": p[0], "media_type": p[1]} for p in POSTS])}},
    ),
    "acme.demo/reels/": page({"xig_user_by_username": {"pk": "1", "polaris_clips_connection": conn([{"code": p[0], "play_count": p[6], "like_count": p[4], "comment_count": p[5]} for p in POSTS if p[6]])}}),
}
for code, kind, taken, caption, likes, comments, _ in POSTS:
    media = {"code": code, "media_type": kind, "taken_at": taken, "caption": {"text": caption} if caption else None, "like_count": likes, "comment_count": comments}
    if code.endswith("1"):
        media["view_count"] = 47000  # lower than the plays
    if code.endswith("3"):
        media["play_count"] = 999  # carousels never get views
    pages["p/%s/" % code] = page({"xig_logged_out_dynamic_dialog_info": {}}, {"xig_polaris_media": {"code": code, "if_not_gated_logged_out": media}})
Path(__file__).with_name("pages.json").write_text(json.dumps(pages, indent=1) + "\n")
