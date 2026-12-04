"""Scrape the 2022 Sight and Sound Greatest Films of All Time ballots from bfi.org.uk.

Source: https://www.bfi.org.uk/sight-and-sound/greatest-films-all-time/all-voters
Every page on that site embeds its data as `var initialPageState = {...}`:
  - the index page holds componentState.allVoters (name, type, job title, country)
  - each voter page holds componentState.voter.votes (the voter's 10 films)

Politeness: one request at a time, REQUEST_DELAY_SECONDS between requests,
backoff on 429/5xx. Every fetched page is cached in data/raw/ (gitignored),
so re-running never re-downloads unless you pass --refresh. A full first run
is about 2,100 requests (~1 hour at the default delay).

Voter `remarks` (their own commentary) are NOT extracted: that is the voters'
writing, not poll data.

Outputs (data/):
  voters.csv   one row per voter
  ballots.csv  one row per (voter, film) vote
  films.csv    one row per film, with critic and director vote counts
  build_log.txt  anomalies: missing pages, ballots without 10 films,
                 films without a BFI uuid and how they were matched

Usage:
  python scrape_ballots.py              # fetch what's missing, then build CSVs
  python scrape_ballots.py --limit 5    # only the first 5 voters (smoke test)
  python scrape_ballots.py --offline    # build CSVs from the cache, no network
  python scrape_ballots.py --refresh    # re-download everything

Stdlib only.
"""

import argparse
import collections
import csv
import json
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.request
from pathlib import Path

BASE_URL = "https://www.bfi.org.uk"
INDEX_PATH = "/sight-and-sound/greatest-films-all-time/all-voters"
USER_AGENT = "SightSoundNetwork research script (non-commercial; one-time cached crawl)"
REQUEST_DELAY_SECONDS = 1.5
MAX_RETRIES = 4

# Published totals from BFI's 2022 poll write-up, used only as a sanity check.
EXPECTED_CRITICS = 1639
EXPECTED_DIRECTORS = 480

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
RAW_DIR = DATA_DIR / "raw"
INDEX_CACHE = RAW_DIR / "all-voters.html"
VOTER_CACHE_DIR = RAW_DIR / "voters"  # one JSON file per voter (extracted state)
FAILED_DIR = RAW_DIR / "failed"  # raw HTML of pages we could not parse

STATE_MARKER = "var initialPageState = "

log_lines = []


def log(msg):
    print(msg)
    log_lines.append(msg)


# --------------------------------------------------------------------------- fetch

_last_request = 0.0


def fetch(url):
    """GET url politely; return decoded text, or None on a permanent failure."""
    global _last_request
    for attempt in range(MAX_RETRIES):
        wait = REQUEST_DELAY_SECONDS - (time.monotonic() - _last_request)
        if wait > 0:
            time.sleep(wait)
        _last_request = time.monotonic()
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                return resp.read().decode("utf-8")
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            if e.code in (429, 500, 502, 503, 504) and attempt < MAX_RETRIES - 1:
                backoff = 30 * (2 ** attempt)
                retry_after = e.headers.get("Retry-After")
                if retry_after and retry_after.isdigit():
                    backoff = max(backoff, int(retry_after))
                print(f"  HTTP {e.code} on {url}; waiting {backoff}s")
                time.sleep(backoff)
                continue
            raise
        except urllib.error.URLError as e:
            if attempt < MAX_RETRIES - 1:
                print(f"  network error {e.reason} on {url}; retrying")
                time.sleep(30)
                continue
            raise
    return None


def extract_state(html):
    """Pull the initialPageState JSON object out of a BFI page."""
    start = html.find(STATE_MARKER)
    if start < 0:
        raise ValueError("initialPageState not found")
    start += len(STATE_MARKER)
    end = html.find("</script>", start)
    return json.loads(html[start:end].rstrip().rstrip(";"))


# --------------------------------------------------------------------------- voters

def load_voter_index(refresh):
    if INDEX_CACHE.exists() and not refresh:
        html = INDEX_CACHE.read_text(encoding="utf-8")
    else:
        html = fetch(BASE_URL + INDEX_PATH)
        if html is None:
            sys.exit("Could not fetch the all-voters index page.")
        INDEX_CACHE.write_text(html, encoding="utf-8")
    return extract_state(html)["componentState"]["allVoters"]


def load_ballot(slug, refresh, offline):
    """Return the cached/fetched `voter` object for slug, or None."""
    cache = VOTER_CACHE_DIR / f"{slug}.json"
    if cache.exists() and not refresh:
        return json.loads(cache.read_text(encoding="utf-8"))
    if offline:
        return None
    url = f"{BASE_URL}{INDEX_PATH}/{slug}"
    html = fetch(url)
    if html is None:
        log(f"MISSING  {slug}: ballot page returned 404")
        return None
    try:
        voter = extract_state(html)["componentState"]["voter"]
    except (ValueError, KeyError, json.JSONDecodeError) as e:
        FAILED_DIR.mkdir(parents=True, exist_ok=True)
        (FAILED_DIR / f"{slug}.html").write_text(html, encoding="utf-8")
        log(f"UNPARSED {slug}: {e} (raw HTML saved to data/raw/failed/)")
        return None
    voter.pop("remarks", None)  # voters' own writing; not needed, not kept
    cache.write_text(json.dumps(voter, ensure_ascii=False), encoding="utf-8")
    return voter


# --------------------------------------------------------------------------- films
#
# Film identity. About 94% of votes carry a BFI catalogue `uuid`, which is the
# film id. The rest are free text typed by voters, so the same film appears
# under several spellings, languages and years. Those are reconciled in order:
#   1. automatic, logged: an entry joins another film when any of its title
#      parts (full title, or the parts in brackets / either side of a slash)
#      equals one of the other's, directors share a name (or one is blank),
#      and years are compatible (within 1, overlapping ranges, or blank).
#      uuid films win; otherwise no-uuid entries are clustered together.
#   2. curated: film_aliases.csv maps a film id to the id it should merge into.
#      status "merge" is applied; "keep" means reviewed and left separate;
#      anything else (e.g. "review") is logged as still undecided.

ALIASES_FILE = ROOT / "film_aliases.csv"

ARTICLES = r"^(the|a|an|la|le|les|l|el|los|las|il|lo|gli|i|der|die|das|den|det|o|os|as) "
DIRECTOR_STOPWORDS = {"and", "the", "von", "van", "der", "de", "del", "la", "le", "et", "und", "y"}


def fold(s):
    """Lowercase, strip accents, drop apostrophes, other punctuation -> space."""
    s = unicodedata.normalize("NFKD", s or "")
    s = "".join(c for c in s if not unicodedata.combining(c)).lower()
    s = re.sub(r"['’`\"]", "", s)
    return re.sub(r"[\W_]+", " ", s).strip()


def norm_title(s):
    return re.sub(ARTICLES, "", fold(s))


def title_keys(title):
    """The full title plus each bracketed / slash-separated part, normalized."""
    keys = {norm_title(title)}
    for part in re.split(r"[()\[\]/]| [–-] ", title or ""):
        k = norm_title(part)
        if len(k) >= 3:
            keys.add(k)
    keys.discard("")
    return keys


def director_tokens(s):
    return {w for w in fold(s).split() if len(w) > 2 and w not in DIRECTOR_STOPWORDS}


def year_span(s):
    """'1984-2016' -> (1984, 2016); '1973' -> (1973, 1973); junk/blank -> None."""
    years = [int(y) for y in re.findall(r"(?<!\d)(1[89]\d\d|20[0-2]\d)(?!\d)", s or "")]
    if not years:
        return None
    return (min(years), max(years))


def years_compatible(a, b):
    if a is None or b is None:
        return True
    return a[0] - 1 <= b[1] and b[0] - 1 <= a[1]


def directors_compatible(a, b):
    return not a or not b or bool(a & b)


def slug(s):
    return re.sub(r"[^a-z0-9]+", "-", fold(s)).strip("-") or "untitled"


def clean(s):
    return re.sub(r"\s+", " ", (s or "")).strip()


def load_aliases():
    if not ALIASES_FILE.exists():
        return {}, []
    merges, reviews = {}, []
    with ALIASES_FILE.open(encoding="utf-8", newline="") as fh:
        for row in csv.DictReader(fh):
            status = row["status"].strip()
            if status == "merge":
                merges[row["from_id"].strip()] = row["to_id"].strip()
            elif status != "keep":  # keep = reviewed, deliberately left separate
                reviews.append(row)
    return merges, reviews


class UnionFind:
    def __init__(self):
        self.parent = {}

    def find(self, x):
        self.parent.setdefault(x, x)
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]
            x = self.parent[x]
        return x

    def union(self, a, b):
        self.parent[self.find(a)] = self.find(b)


def build_tables(voters, ballots):
    """Assign film ids and flatten to rows. ballots: slug -> voter object."""
    # Every vote as a flat record; drop placeholder entries like '---'.
    votes = []
    for voter in voters:
        b = ballots.get(voter["slug"])
        if b is None:
            continue
        raw = b.get("votes") or []
        if len(raw) != 10:
            log(f"COUNT    {voter['slug']} ({voter['type']}): {len(raw)} films on ballot")
        for i, v in enumerate(raw, 1):
            title = clean(v.get("name"))
            if not re.search(r"\w", title):
                log(f"DROP     {voter['slug']}: placeholder entry {title!r}")
                continue
            year = clean(v.get("year"))
            director = clean(v.get("director") or (v.get("credits") or {}).get("director"))
            if not year_span(year) and re.search(r"[^\W\d]", year) and re.fullmatch(r"[\d\s,/–-]+", director):
                log(f"SWAP     {voter['slug']}: {title!r} had year/director swapped ({year!r} / {director!r})")
                year, director = director, year
            votes.append({
                "voter_slug": voter["slug"], "voter_type": voter["type"], "list_order": i,
                "uuid": v.get("uuid"), "title": title, "year": year, "director": director,
                "countries": clean(v.get("productionCountries")),
            })

    # 1. Catalogue films (BFI uuid).
    films = {}
    for v in votes:
        if v["uuid"]:
            f = films.setdefault(v["uuid"], {
                "film_id": v["uuid"], "title": v["title"], "year": v["year"],
                "director": v["director"], "production_countries": v["countries"],
                "variants": set(),
            })
            f["variants"].add((v["title"], v["year"]))
    for uid, f in films.items():
        if len(f["variants"]) > 1:
            log(f"VARIANT  {uid}: one uuid, several spellings {sorted(f['variants'])}")

    uuid_by_key = collections.defaultdict(list)  # title key -> [uuid]
    for uid, f in films.items():
        for k in title_keys(f["title"]):
            uuid_by_key[k].append(uid)

    # 2. Free-text entries: group identical (title, year, director) first.
    entries = {}  # entry key -> info
    for v in votes:
        if v["uuid"]:
            continue
        ek = (v["title"], v["year"], v["director"])
        e = entries.setdefault(ek, {"title": v["title"], "year": v["year"], "director": v["director"],
                                    "keys": title_keys(v["title"]), "span": year_span(v["year"]),
                                    "dirs": director_tokens(v["director"]), "n": 0})
        e["n"] += 1

    def compatible(a_keys, a_span, a_dirs, b_keys, b_span, b_dirs):
        return (a_keys & b_keys and years_compatible(a_span, b_span)
                and directors_compatible(a_dirs, b_dirs))

    # 2a. Match free-text entries to catalogue films.
    entry_to_uuid = {}
    for ek, e in entries.items():
        cands = {uid for k in e["keys"] for uid in uuid_by_key.get(k, [])}
        hits = [uid for uid in cands
                if compatible(e["keys"], e["span"], e["dirs"],
                              title_keys(films[uid]["title"]), year_span(films[uid]["year"]),
                              director_tokens(films[uid]["director"]))]
        if len(hits) == 1:
            entry_to_uuid[ek] = hits[0]
            log(f"AUTO     {e['title']!r} ({e['year']}) -> catalogue {films[hits[0]]['title']!r} ({films[hits[0]]['year']}) x{e['n']}")
        elif len(hits) > 1:
            log(f"AMBIG    {e['title']!r} ({e['year']}) matches several catalogue films "
                f"{[films[h]['title'] + ' ' + films[h]['year'] for h in hits]}; left unmatched")

    # 2b. Cluster the remaining free-text entries with each other.
    rest = [ek for ek in entries if ek not in entry_to_uuid]
    uf = UnionFind()
    by_key = collections.defaultdict(list)
    for ek in rest:
        uf.find(ek)
        for k in entries[ek]["keys"]:
            by_key[k].append(ek)
    for group in by_key.values():
        for i, a in enumerate(group):
            for b in group[i + 1:]:
                ea, eb = entries[a], entries[b]
                if compatible(ea["keys"], ea["span"], ea["dirs"], eb["keys"], eb["span"], eb["dirs"]):
                    uf.union(a, b)
    clusters = collections.defaultdict(list)
    for ek in rest:
        clusters[uf.find(ek)].append(ek)

    entry_to_id = dict(entry_to_uuid)
    for members in clusters.values():
        # Canonical label: the most-voted spelling; year: most common single year.
        members.sort(key=lambda ek: (-entries[ek]["n"], ek))
        head = entries[members[0]]
        years = collections.Counter()
        for ek in members:
            sp = entries[ek]["span"]
            if sp and sp[0] == sp[1]:
                years[sp[0]] += entries[ek]["n"]
        year = str(years.most_common(1)[0][0]) if years else head["year"]
        directors = [entries[ek]["director"] for ek in members if entries[ek]["director"]]
        span = year_span(year)
        fid = "x-" + slug(head["title"]) + (f"-{span[0]}" if span else "")
        while fid in films:  # two different films with the same title and year
            fid += "-b"
        films[fid] = {"film_id": fid, "title": head["title"], "year": year,
                      "director": directors[0] if directors else "", "production_countries": "",
                      "variants": {(entries[ek]["title"], entries[ek]["year"]) for ek in members}}
        for ek in members:
            entry_to_id[ek] = fid
        if len(members) > 1:
            log(f"CLUSTER  {fid}: " + " | ".join(
                f"{entries[ek]['title']} ({entries[ek]['year']}; {entries[ek]['director']}) x{entries[ek]['n']}"
                for ek in members))

    # 3. Curated aliases.
    merges, reviews = load_aliases()
    for src, dst in merges.items():
        if src not in films:
            log(f"ALIAS?   film_aliases.csv: from_id {src} not found (ids changed?)")
        elif dst not in films:
            log(f"ALIAS?   film_aliases.csv: to_id {dst} not found (ids changed?)")
    for r in reviews:
        log(f"REVIEW   {r['from_id']} -> {r['to_id']}: {r['note']}")

    def final_id(fid):
        seen = set()
        while fid in merges and merges[fid] in films and fid not in seen:
            seen.add(fid)
            fid = merges[fid]
        return fid

    # 4. Ballot rows (one vote per voter per film) and per-film counts.
    ballot_rows = []
    seen = set()
    for v in votes:
        fid = v["uuid"] or entry_to_id[(v["title"], v["year"], v["director"])]
        fid = final_id(fid)
        if (v["voter_slug"], fid) in seen:
            log(f"DUP      {v['voter_slug']}: lists {films[fid]['title']!r} more than once; counted once")
            continue
        seen.add((v["voter_slug"], fid))
        ballot_rows.append({
            "voter_slug": v["voter_slug"], "voter_type": v["voter_type"],
            "list_order": v["list_order"],  # order shown on the page; ballots are unranked
            "film_id": fid, "title_as_listed": v["title"], "year_as_listed": v["year"],
        })

    counts = collections.defaultdict(collections.Counter)
    for r in ballot_rows:
        counts[r["film_id"]][r["voter_type"]] += 1
    film_rows = []
    for fid, f in films.items():
        c = counts[fid]
        if not c:
            continue
        film_rows.append({
            "film_id": fid, "title": f["title"], "year": f["year"], "director": f["director"],
            "production_countries": f["production_countries"],
            "critic_votes": c["critic"], "director_votes": c["director"],
            "has_bfi_uuid": not fid.startswith("x-"),
        })
    film_rows.sort(key=lambda r: (-r["critic_votes"], -r["director_votes"], r["title"]))
    return ballot_rows, film_rows


def write_csv(path, rows, fields):
    with path.open("w", newline="", encoding="utf-8") as fh:
        w = csv.DictWriter(fh, fieldnames=fields)
        w.writeheader()
        w.writerows(rows)


# --------------------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--limit", type=int, help="only process the first N voters")
    ap.add_argument("--refresh", action="store_true", help="ignore the cache and re-download")
    ap.add_argument("--offline", action="store_true", help="use the cache only; no network")
    args = ap.parse_args()

    # Titles and names include accents; Windows consoles/redirects default to cp1252.
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    VOTER_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    voters = load_voter_index(args.refresh and not args.offline)
    if args.limit:
        voters = voters[: args.limit]

    kinds = collections.Counter(v["type"] for v in voters)
    log(f"INDEX    {len(voters)} voters: {dict(kinds)}")
    if not args.limit:
        if kinds["critic"] != EXPECTED_CRITICS or kinds["director"] != EXPECTED_DIRECTORS:
            log(f"INDEX    BFI reports {EXPECTED_CRITICS} critics / {EXPECTED_DIRECTORS} directors; "
                f"the index lists {kinds['critic']} / {kinds['director']}")

    ballots = {}
    to_fetch = sum(1 for v in voters
                   if args.refresh or not (VOTER_CACHE_DIR / f"{v['slug']}.json").exists())
    if to_fetch and not args.offline:
        mins = to_fetch * REQUEST_DELAY_SECONDS / 60
        print(f"Fetching {to_fetch} ballot pages (~{mins:.0f} min at {REQUEST_DELAY_SECONDS}s/request)")
    done = 0
    for v in voters:
        b = load_ballot(v["slug"], args.refresh, args.offline)
        if b is not None:
            ballots[v["slug"]] = b
        done += 1
        if done % 100 == 0:
            print(f"  {done}/{len(voters)}")
    missing = [v["slug"] for v in voters if v["slug"] not in ballots]
    if missing:
        log(f"MISSING  {len(missing)} voters have no ballot in the cache"
            + (" (run without --offline to fetch)" if args.offline else ""))

    voter_rows = [{
        "slug": v["slug"],
        "name": clean(v.get("name")),
        "sort_name": clean(v.get("sortName")),
        "type": v.get("type"),
        "job_title": clean(v.get("jobTitle")),
        "country": clean(v.get("country")),  # as published; may be compound, e.g. "Iran/UK"
        "bfi_url": BASE_URL + v.get("url", f"{INDEX_PATH}/{v['slug']}"),
        "has_ballot": v["slug"] in ballots,
    } for v in voters]
    no_country = [r["slug"] for r in voter_rows if not r["country"]]
    if no_country:
        log(f"COUNTRY  {len(no_country)} voters have no country: {', '.join(no_country)}")

    ballot_rows, film_rows = build_tables(voters, ballots)

    write_csv(DATA_DIR / "voters.csv", voter_rows, list(voter_rows[0]))
    write_csv(DATA_DIR / "ballots.csv", ballot_rows,
              ["voter_slug", "voter_type", "list_order", "film_id", "title_as_listed", "year_as_listed"])
    write_csv(DATA_DIR / "films.csv", film_rows,
              ["film_id", "title", "year", "director", "production_countries",
               "critic_votes", "director_votes", "has_bfi_uuid"])

    log(f"DONE     {len(voter_rows)} voters, {len(ballot_rows)} votes, {len(film_rows)} films")
    (DATA_DIR / "build_log.txt").write_text("\n".join(log_lines) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
