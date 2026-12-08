"""Fetch the PrizePicks NBA board and save a small JSON file for the app.

Runs on a schedule in GitHub Actions (see .github/workflows/pages.yml). Uses only the
standard library. Keeps just the fields the app needs.
"""
import json
import sys
import time
import urllib.request

URL = "https://partner-api.prizepicks.com/projections?league_id=7&per_page=1000"
OUT = sys.argv[1] if len(sys.argv) > 1 else "data/prizepicks-nba.json"

STATS = {
    "Points": "pts", "Rebounds": "reb", "Assists": "ast", "Pts+Rebs+Asts": "pra",
    "Pts+Rebs": "pr", "Pts+Asts": "pa", "Rebs+Asts": "ra", "3-PT Made": "fg3m",
    "Fantasy Score": "fantasy", "Blks+Stls": "bs", "Steals": "stl", "Blocked Shots": "blk",
    "Turnovers": "to", "FG Attempted": "fga", "Free Throws Made": "ftm",
}


def fetch():
    req = urllib.request.Request(URL, headers={"User-Agent": "MyPicks/1.0 (personal stats app)", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def main():
    raw = fetch()
    players = {x["id"]: x["attributes"] for x in raw.get("included", []) if x["type"] == "new_player"}
    out = []
    for p in raw.get("data", []):
        a = p["attributes"]
        stat = STATS.get(a.get("stat_type"))
        if not stat or a.get("event_type") != "team" or a.get("projection_type") != "Single Stat":
            continue
        pid = (p["relationships"].get("new_player") or {}).get("data", {}).get("id")
        pl = players.get(pid)
        if not pl or pl.get("combo"):
            continue
        out.append({
            "id": p["id"],
            "player": pl.get("display_name") or pl.get("name"),
            "team": pl.get("team"),
            "stat": stat,
            "line": a.get("line_score"),
            "type": a.get("odds_type") or "standard",  # standard | goblin | demon
            "sides": "both" if a.get("allowed_wager_types") == "under_or_over" else "more",
            "start": a.get("start_time"),
            "status": a.get("status"),
            "opp": a.get("description"),
        })
    data = {"updated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "count": len(out), "projections": out}
    with open(OUT, "w") as f:
        json.dump(data, f, separators=(",", ":"))
    print(f"saved {len(out)} projections")


if __name__ == "__main__":
    main()
