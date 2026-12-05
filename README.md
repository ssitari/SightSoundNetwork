# Sight and Sound Greatest Films of All Time 2022 — Network Visualization

In 2022 *Sight and Sound* asked 1,639 critics, programmers and academics, and separately 480 film directors, for the ten greatest films ever made, and published every individual ballot. This project turns those ballots into a force-directed network linking each voter to the films they chose. A companion project does the same for the magazine's annual best-films-of-the-year polls ([SightSoundAnnualPolls](https://github.com/ssitari/SightSoundAnnualPolls)).

Built with [D3.js](https://d3js.org). No build step for the page: plain HTML, CSS and JavaScript.

## Live demo

[View on GitHub Pages](https://ssitari.github.io/SightSoundNetwork/)

---

## What it does

- **Both polls together, or either alone.** Critics (blue) and directors (pink) start out together, with films ranked and sized by their combined votes. BFI publishes the two polls separately, so the combined ranking is this project's, not BFI's. The Critics and Directors buttons switch to either poll on its own, with BFI's own counts.
- **Top 100 or top 250.** 4,456 different films received at least one vote, and 2,484 of them only one, far too many to draw. The page draws the top 100 films (or, at the press of a button, the top 250, with ties at the cut-off included) and every voter who chose at least one of them.
- **Click a voter** to light up their ballot. Their picks outside the top 100/250 appear as a pale ring around them, with dashed links to other voters who shared one. The detail card lists their films, the voters on screen they have most in common with, and a link to their ballot on the BFI site.
- **Click a film** to see its rank and votes in each poll and everyone who chose it.
- **Search** for any voter, or any film that received a vote, by name.

| Action | Effect |
|---|---|
| Click a voter or film | Highlight its connections, open the detail card, zoom to it |
| Click a name in the card | Jump to that voter or film |
| Click the background or ✕ | Clear the selection |
| Scroll / drag | Zoom / pan (labels appear as you zoom in) |

### Keyboard and screen readers

The chart is a single Tab stop. Arrow keys step through the films on show in rank order (Page Up / Page Down by ten, Home / End to the ends), with a focus ring and tooltip on the current film; each step is announced to screen readers ("Vertigo, 1958, Alfred Hitchcock. Number 2, 245 votes: 208 from critics, 37 from directors"). Enter opens the film's card and moves focus to it. The names in a card are buttons, so voters and their ballots are reached from there. Escape clears the selection and returns to the chart; + / − / 0 zoom.

The individual circles are hidden from assistive technology. The films on show are also listed in a visually hidden table (rank, title, year, director, votes) that follows the chart.

On phones the controls start collapsed (the legend is collapsible too) and tuck away again when a card opens.

---

## Data

All data comes from BFI's [all-voters index](https://www.bfi.org.uk/sight-and-sound/greatest-films-all-time/all-voters) for the 2022 poll and the individual ballot page each one links to.

| | Critics | Directors |
|---|---|---|
| Voters (index) | 1,635 | 480 |
| Voters (BFI's stated total) | 1,639 | 480 |
| #1 film | *Jeanne Dielman, 23 Quai du Commerce, 1080 Bruxelles* (215 votes) | *2001: A Space Odyssey* (62 votes) |

In all: 2,115 voters, 21,081 votes, 4,456 films.

The vote data belongs to BFI / *Sight and Sound* and is **not** covered by this repository's licence. Each voter's card links back to their ballot on the BFI site. The repository holds only the derived network file the page needs (`network.json`); there is no separate downloadable dataset.

Voters' remarks on their ballots are their own writing and are not kept.

### How the ballots are read

[`scrape_ballots.py`](scrape_ballots.py) (Python standard library only) fetches the index and each of the 2,115 ballot pages once, one request at a time with a pause between requests, and caches them in `data/raw/`. Every BFI page embeds its content as JSON (`var initialPageState = {...}`), so nothing is scraped from the page layout. The script writes voter, ballot and film tables to `data/` and every irregularity to [`data/build_log.txt`](data/build_log.txt). [`build_network.py`](build_network.py) then turns the tables into `network.json`. The cache and the tables are not committed.

Most votes are for a film in BFI's database, identified by its BFI id. About 6% are free text typed in by the voter. These are grouped with each other and with database films when the title (including alternate titles in brackets or after a slash) and the director match and the years are within one of each other. Year and director typed into each other's fields are swapped back.

The rest are hand decisions in [`film_aliases.csv`](film_aliases.csv): 32 merges (translated or alternate titles with the same director and year, and parts of a work merged into the whole, such as reels of *Five Year Diary*) and one deliberate non-merge (the *Twin Peaks* pilot stays separate from the series). Each row gives its reason.

### Checks

- **Voters.** BFI's index lists 1,635 critics against the 1,639 it reports; the four missing critics' ballots cannot be reached and are not included.
- **Ballot length.** A few ballots have fewer than ten films (several have under five), and one has placeholder entries ("---"), which are dropped. All are listed in the build log.
- **Vote counts.** Critics' vote counts were compared with the film-level 2022 counts in Donia's database of all eight *Sight and Sound* polls ([bondie00/parcel-react](https://github.com/bondie00/parcel-react)): 99.0% of films match exactly and 99.8% within one vote. Of the top 100, 96 match and four (*Citizen Kane*, *Tokyo Story*, *The Passion of Joan of Arc*, *Pather Panchali*) are one vote short, consistent with the four critics missing from the index.

To rebuild from the cache: `python scrape_ballots.py --offline` then `python build_network.py`. A first run without a cache makes about 2,100 requests and takes about an hour.

---

## Running locally

The page loads its data with `fetch()`, so it must be served over HTTP rather than opened as a file:

```bash
python -m http.server 8000
```

Then open `http://localhost:8000`.

---

## Libraries

| Library | Use | License |
|---|---|---|
| [D3.js v7](https://d3js.org) | Visualization, force simulation | ISC |

---

## Acknowledgements

Ballots from *Sight and Sound* / BFI:

> Sight and Sound. (2022). *The Greatest Films of All Time 2022: All voters*. British Film Institute. https://www.bfi.org.uk/sight-and-sound/greatest-films-all-time/all-voters

The visual style follows my [Guardian Top 100 Novels network](https://github.com/ssitari/GuardianBookNetwork).

Most of the code written with assistance from [Claude](https://claude.ai) (Anthropic).

---

## License

Visualization and build code is MIT (see [LICENSE](LICENSE)) — free to use, adapt, and redistribute with attribution. The underlying vote data is not covered by that licence; see **Data** above.
