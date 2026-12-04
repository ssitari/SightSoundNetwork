"""Build network.json (the file the web page loads) from the scraped CSVs.

Run scrape_ballots.py first. This keeps every voter and every film that
received a vote; the page itself decides which films make the "top N".

network.json layout (short keys keep the file small):
  films:  [{t: title, y: year, d: director, cv: critic votes, dv: director votes}]
  voters: [{s: BFI slug, n: name, ty: "c"|"d", co: country, j: job title,
            f: [indices into films, in the order shown on the ballot]}]

Stdlib only.
"""

import csv
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
OUT = ROOT / "network.json"


def read(name):
    with (DATA / name).open(encoding="utf-8", newline="") as fh:
        return list(csv.DictReader(fh))


def main():
    films = read("films.csv")
    voters = read("voters.csv")
    ballots = read("ballots.csv")

    film_index = {f["film_id"]: i for i, f in enumerate(films)}
    picks = {}
    for b in sorted(ballots, key=lambda b: (b["voter_slug"], int(b["list_order"]))):
        picks.setdefault(b["voter_slug"], []).append(film_index[b["film_id"]])

    out = {
        "source": "https://www.bfi.org.uk/sight-and-sound/greatest-films-all-time/all-voters",
        "films": [{
            "t": f["title"], "y": f["year"], "d": f["director"],
            "cv": int(f["critic_votes"]), "dv": int(f["director_votes"]),
        } for f in films],
        "voters": [{
            "s": v["slug"], "n": v["name"], "ty": "c" if v["type"] == "critic" else "d",
            "co": v["country"], "j": v["job_title"], "f": picks.get(v["slug"], []),
        } for v in voters],
    }
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"{OUT.name}: {len(out['films'])} films, {len(out['voters'])} voters, "
          f"{sum(len(v['f']) for v in out['voters'])} votes, {OUT.stat().st_size / 1024:.0f} KB")


if __name__ == "__main__":
    main()
