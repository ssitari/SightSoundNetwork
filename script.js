// Sight and Sound Greatest Films 2022 network — script.js
//
// Bipartite network: ranked films (orange, sized by votes) linked to the
// voters who chose them: critics (blue) and directors (pink). BFI ran these as
// two separate polls; with both shown, films are ranked by combined votes.
// Selecting a voter also reveals the picks that fall outside the ranking, and
// anyone else on screen who shared them.

const BALLOT_URL = "https://www.bfi.org.uk/sight-and-sound/greatest-films-all-time/all-voters/";
const POLL = {
  c: { key: "cv", rank: "rcv", noun: "critic", nouns: "critics", Noun: "Critic" },
  d: { key: "dv", rank: "rdv", noun: "director", nouns: "directors", Noun: "Director" },
  b: { key: "tv", rank: "rtv", noun: "voter", nouns: "voters", Noun: "Voter" }, // both
};
const VOTER_COLOR = { c: "#4dabf7", d: "#f06292" };

const svg = d3.select("svg");
const root = svg.append("g");
const linkLayer = root.append("g").attr("class", "vote-links");
const extraLinkLayer = root.append("g").attr("class", "extra-links");
const nodeLayer = root.append("g").attr("class", "nodes");
const extraNodeLayer = root.append("g").attr("class", "extra-nodes");
const labelLayer = root.append("g").attr("class", "labels");
const extraLabelLayer = root.append("g").attr("class", "labels extra-labels");

const tooltip = d3.select("body").append("div").attr("class", "tt").attr("aria-hidden", "true").style("opacity", 0);
const statusEl = document.getElementById("status");
const card = document.getElementById("card");
const announceEl = document.getElementById("announce");
const narrow = window.matchMedia("(max-width: 640px)");
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const dur = (ms) => (reduceMotion.matches ? 0 : ms);

// The circles are drawn for sighted users; assistive technology gets the
// keyboard walk-through (announced via #announce) and the hidden film table.
root.attr("aria-hidden", "true");
svg.attr("tabindex", 0)
  .attr("role", "application")
  .attr("aria-label", "Network chart of films and the voters who chose them")
  .attr("aria-describedby", "chartHelp");

let width = window.innerWidth;
let height = window.innerHeight;

let currentZoom = 1;
const zoom = d3.zoom()
  .scaleExtent([0.05, 12])
  .on("zoom", (event) => {
    root.attr("transform", event.transform);
    root.style("--k", event.transform.k);
    currentZoom = event.transform.k;
    updateLabels();
    if (kbd.on) placeKbdTooltip();
  });
svg.call(zoom).on("dblclick.zoom", null);

const state = { poll: "b", topN: 100, selected: null };
const kbd = { on: false, film: null }; // keyboard focus: index into films, shown while the chart has focus // poll: "c" | "d" | "b" (both) // selected: {kind, i}
let films = [], voters = [];
let graph = null; // { nodes, links, nodeById, rankedSet, simulation, sel }
const positions = new Map(); // node id -> {x, y}, kept across re-renders
const fmt = d3.format(",");

const votesOf = (f) => f[POLL[state.poll].key];
const rankOf = (f) => f[POLL[state.poll].rank];
const inView = (v) => state.poll === "b" || v.ty === state.poll;
const filmLabel = (f) => `${f.t}${f.y ? ` (${f.y})` : ""}`;
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ── Load ─────────────────────────────────────────────────────────────────────
d3.json("network.json").then((data) => {
  films = data.films.map((f, i) => ({ ...f, tv: f.cv + f.dv, i, vs: [] }));
  voters = data.voters.map((v, i) => ({ ...v, i }));
  voters.forEach((v) => v.f.forEach((fi) => films[fi].vs.push(v.i)));
  for (const key of ["cv", "dv", "tv"]) {
    const sorted = films.filter((f) => f[key] > 0).sort((a, b) => b[key] - a[key]);
    let prev = -1, rank = 0;
    sorted.forEach((f, idx) => {
      if (f[key] !== prev) { rank = idx + 1; prev = f[key]; }
      f["r" + key] = rank;
    });
    films.forEach((f) => { if (!f[key]) f["r" + key] = Infinity; });
  }
  buildSearch();
  wireControls();
  render();
}).catch((err) => {
  console.error("Could not load network.json:", err);
  d3.selectAll("#panel, #hint").style("display", "none");
  statusEl.innerHTML =
    "The ballot data could not be loaded.<br>" +
    "If you are running this locally, serve it over HTTP: opening the file directly does not work.";
});

// ── Build and lay out the graph for the current poll / top N ────────────────
function render() {
  const keepSel = state.selected;
  clearSelection();
  statusEl.textContent = "Laying out the network…";
  statusEl.style.display = "block";
  // Let the status message paint before the synchronous layout runs.
  setTimeout(() => {
    build();
    statusEl.style.display = "none";
    if (keepSel && (keepSel.kind === "film" || inView(voters[keepSel.i]))) {
      select(keepSel.kind, keepSel.i, false);
    }
  }, 30);
}

function build() {
  if (graph) graph.simulation.stop();
  const poll = POLL[state.poll];
  const ranked = films.filter((f) => votesOf(f) > 0 && rankOf(f) <= state.topN);
  const rankedSet = new Set(ranked.map((f) => f.i));
  const inPoll = voters.filter(inView);

  const maxVotes = d3.max(films, votesOf);
  const rScale = d3.scaleSqrt().domain([1, maxVotes]).range([3, 26]);

  const nodes = [
    ...ranked.map((f) => ({ id: "f" + f.i, kind: "film", f, r: rScale(votesOf(f)) })),
    ...inPoll.map((v) => ({ id: "v" + v.i, kind: "voter", v, r: 3 })),
  ];
  const links = [];
  inPoll.forEach((v) => v.f.forEach((fi) => {
    if (rankedSet.has(fi)) links.push({ source: "v" + v.i, target: "f" + fi });
  }));

  let fresh = 0;
  nodes.forEach((n) => {
    const p = positions.get(n.id);
    if (p) { n.x = p.x; n.y = p.y; }
    else { fresh++; n.x = (Math.random() - 0.5) * 600; n.y = (Math.random() - 0.5) * 600; }
  });

  const simulation = d3.forceSimulation(nodes)
    .force("link", d3.forceLink(links).id((d) => d.id).distance(36))
    .force("charge", d3.forceManyBody().strength(-22).distanceMax(320))
    .force("x", d3.forceX(0).strength(0.035))
    .force("y", d3.forceY(0).strength(0.035))
    .force("collide", d3.forceCollide((d) => d.r + 1.5))
    .stop();
  // Pre-settle off screen: animating ~2,000 nodes and ~9,000 lines from a
  // random start is slow and not informative. A re-render from cached
  // positions only needs a short top-up.
  const ticks = fresh > nodes.length / 2 ? 320 : 120;
  if (ticks === 120) simulation.alpha(0.3);
  for (let i = 0; i < ticks; i++) simulation.tick();
  nodes.forEach((n) => positions.set(n.id, { x: n.x, y: n.y }));

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  // Keyboard order: films by rank, then title.
  const navFilms = nodes.filter((n) => n.kind === "film")
    .sort((a, b) => rankOf(a.f) - rankOf(b.f) || a.f.t.localeCompare(b.f.t));
  graph = { nodes, links, nodeById, rankedSet, simulation, rScale, navFilms };

  linkLayer.selectAll("line").data(links).join("line");
  nodeLayer.selectAll("circle")
    .data(nodes, (d) => d.id)
    .join("circle")
    .attr("r", (d) => d.r)
    .attr("fill", (d) => (d.kind === "film" ? "#fe9929" : VOTER_COLOR[d.v.ty]))
    .attr("fill-opacity", (d) => (d.kind === "film" ? 1 : 0.75))
    .attr("stroke", (d) => (d.kind === "film" ? "#cc6600" : "none"))
    .attr("stroke-width", (d) => (d.kind === "film" ? 1.2 : 0))
    .on("mouseover", showTooltip)
    .on("mousemove", positionTooltip)
    .on("mouseout", hideTooltip)
    .on("click", (event, d) => {
      event.stopPropagation();
      if (d.kind === "film") select("film", d.f.i);
      else select("voter", d.v.i);
    })
    .call(drag(simulation));
  labelLayer.selectAll("text")
    .data(nodes.filter((n) => n.kind === "film"), (d) => d.id)
    .join("text")
    .text((d) => d.f.t)
    .attr("paint-order", "stroke")
    .attr("stroke", "#0d0d12")
    .attr("stroke-linejoin", "round");

  simulation.on("tick", draw);
  draw();
  updateLabels();
  updateStats(ranked, inPoll, links);
  document.getElementById("legCritic").style.display = state.poll === "d" ? "none" : "";
  document.getElementById("legDirector").style.display = state.poll === "c" ? "none" : "";
  document.getElementById("legSize").textContent =
    state.poll === "b" ? "Size = critics' + directors' votes" : `Size = votes in the ${poll.nouns}' poll`;
  updateFilmTable(navFilms);
  fitTo(nodes, 0.9, 1.2, 0);
  if (kbd.on) setKbd(Math.max(0, navFilms.findIndex((n) => n.f.i === kbd.film)), false);
}

// Text alternative to the chart for screen readers: the ranked films on show.
function updateFilmTable(navFilms) {
  const both = state.poll === "b";
  const poll = POLL[state.poll];
  document.getElementById("filmTableCaption").textContent =
    `Films shown in the chart: the top ${state.topN} ` +
    (both ? "by critics' and directors' votes combined" : `in the ${poll.nouns}' poll`) +
    (navFilms.length > state.topN ? `, ${navFilms.length} films including ties` : "");
  document.getElementById("filmTableHead").innerHTML =
    `<tr><th scope="col">Rank</th><th scope="col">Film</th><th scope="col">Year</th><th scope="col">Director</th>` +
    `<th scope="col">Votes</th>${both ? '<th scope="col">Critics</th><th scope="col">Directors</th>' : ""}</tr>`;
  document.getElementById("filmTableBody").innerHTML = navFilms.map(({ f }) =>
    `<tr><td>${rankOf(f)}</td><th scope="row">${esc(f.t)}</th><td>${esc(f.y)}</td><td>${esc(f.d)}</td>` +
    `<td>${votesOf(f)}</td>${both ? `<td>${f.cv}</td><td>${f.dv}</td>` : ""}</tr>`).join("");
}

function draw() {
  linkLayer.selectAll("line")
    .attr("x1", (d) => d.source.x).attr("y1", (d) => d.source.y)
    .attr("x2", (d) => d.target.x).attr("y2", (d) => d.target.y);
  nodeLayer.selectAll("circle").attr("cx", (d) => d.x).attr("cy", (d) => d.y);
  // Labels sit on the side of the node facing away from the centre.
  labelLayer.selectAll("text")
    .attr("x", (d) => d.x + (d.x < 0 ? -1 : 1) * (d.r + 4))
    .attr("y", (d) => d.y)
    .attr("text-anchor", (d) => (d.x < 0 ? "end" : "start"))
    .attr("dominant-baseline", "middle");
}

function updateLabels() {
  // More film titles appear as you zoom in; the top-ranked first.
  const shown = Math.round(14 * currentZoom * currentZoom);
  labelLayer.selectAll("text").style("opacity", (d) => (rankOf(d.f) <= shown ? 0.92 : 0));
}

function updateStats(ranked, inPoll, links) {
  const poll = POLL[state.poll];
  const minVotes = d3.min(ranked, votesOf);
  const connected = new Set(links.map((l) => (typeof l.source === "object" ? l.source.id : l.source))).size;
  const ties = ranked.length > state.topN
    ? ` (ties at #${state.topN} included: every film with ${minVotes}+ votes)` : "";
  const basis = state.poll === "b"
    ? "Ranked by combined votes; BFI publishes the two polls separately. " : "";
  document.getElementById("stats").textContent =
    `${basis}${fmt(ranked.length)} films${ties} · ${fmt(links.length)} votes · ` +
    `${fmt(connected)} of ${fmt(inPoll.length)} ${poll.nouns} picked at least one`;
}

// ── Selection ────────────────────────────────────────────────────────────────
function select(kind, i, zoomTo = true, focusCard = false) {
  clearSelection();
  state.selected = { kind, i };
  root.classed("focus", true);
  if (kind === "voter") selectVoter(voters[i], zoomTo);
  else selectFilm(films[i], zoomTo);
  if (kind === "film") {
    // Keep the keyboard position in step with the selected film.
    const k = graph.navFilms.findIndex((n) => n.f.i === i);
    if (k >= 0) kbd.film = i;
  }
  if (focusCard) card.querySelector("h2").focus();
}

function clearSelection() {
  state.selected = null;
  root.classed("focus", false);
  linkLayer.selectAll("line").classed("hi", false).classed("hi2", false);
  nodeLayer.selectAll("circle").classed("hi", false).classed("hi2", false).classed("sel", false);
  labelLayer.selectAll("text").classed("hi", false);
  extraLinkLayer.selectAll("*").remove();
  extraNodeLayer.selectAll("*").remove();
  extraLabelLayer.selectAll("*").remove();
  card.classList.remove("open");
}

function selectVoter(v, zoomTo) {
  const vNode = graph.nodeById.get("v" + v.i);
  const ranked = v.f.filter((fi) => graph.rankedSet.has(fi));
  const offList = v.f.filter((fi) => !graph.rankedSet.has(fi));

  // Picks outside the ranking get temporary nodes in a ring around the voter.
  const ringR = 46 + offList.length * 3;
  const extras = offList.map((fi, k) => {
    const a = -Math.PI / 2 + (2 * Math.PI * k) / Math.max(offList.length, 1);
    return {
      id: "x" + fi, kind: "film", f: films[fi], extra: true, a,
      x: vNode.x + ringR * Math.cos(a), y: vNode.y + ringR * Math.sin(a),
      r: graph.rScale(Math.max(1, votesOf(films[fi]))),
    };
  });
  // Others in this poll who share one of those off-list picks.
  const shared = [];
  const sharedVoters = new Set();
  extras.forEach((x) => x.f.vs.forEach((ui) => {
    const n = graph.nodeById.get("v" + ui);
    if (ui !== v.i && n) { shared.push({ source: n, target: x }); sharedVoters.add(n.id); }
  }));

  const hiNodes = new Set([vNode.id, ...ranked.map((fi) => "f" + fi)]);
  markGraph(hiNodes, sharedVoters, (l) => l.source.id === vNode.id);
  nodeLayer.selectAll("circle").classed("sel", (d) => d.id === vNode.id);

  drawExtras(
    extras,
    [...extras.map((x) => ({ source: vNode, target: x })), ...shared.map((s) => ({ ...s, shared: true }))],
    [{ node: vNode, text: v.n, cls: "sel-label" },
      ...[...sharedVoters].map((id) => voterLabel(graph.nodeById.get(id)))],
  );
  showVoterCard(v);
  if (zoomTo) fitTo([vNode, ...ranked.map((fi) => graph.nodeById.get("f" + fi)), ...extras], 0.7, 3, 600);
}

function selectFilm(f, zoomTo) {
  let fNode = graph.nodeById.get("f" + f.i);
  const vNodes = f.vs.map((ui) => graph.nodeById.get("v" + ui)).filter(Boolean);
  const extras = [];
  if (!fNode) {
    // Outside the ranking: place it among its voters for as long as it is selected.
    fNode = {
      id: "x" + f.i, kind: "film", f, extra: true,
      x: vNodes.length ? d3.mean(vNodes, (n) => n.x) : 0,
      y: vNodes.length ? d3.mean(vNodes, (n) => n.y) : 0,
      r: graph.rScale(Math.max(1, votesOf(f))),
    };
    extras.push(fNode);
  }
  const hiNodes = new Set([fNode.id, ...vNodes.map((n) => n.id)]);
  markGraph(hiNodes, new Set(), (l) => l.target.id === fNode.id);
  nodeLayer.selectAll("circle").classed("sel", (d) => d.id === fNode.id);
  // The selected film gets its own larger label below; don't draw it twice.
  labelLayer.selectAll("text").filter((d) => d.id === fNode.id).classed("hi", false);

  // Name the voters only when there are few enough to read.
  const voterLabels = vNodes.length <= 40
    ? vNodes.map(voterLabel) : [];
  drawExtras(
    extras,
    fNode.extra ? vNodes.map((n) => ({ source: n, target: fNode })) : [],
    [{ node: fNode, text: filmLabel(f), cls: "sel-label" }, ...voterLabels],
  );
  showFilmCard(f);
  if (zoomTo) fitTo([fNode, ...vNodes], 0.7, 3, 600);
}

function voterLabel(n) {
  return { node: n, text: n.v.n, cls: n.v.ty === "d" ? "voter-label dir" : "voter-label" };
}

function markGraph(hiNodes, hi2Nodes, isHiLink) {
  linkLayer.selectAll("line")
    .classed("hi", (l) => isHiLink(l))
    .classed("hi2", false);
  nodeLayer.selectAll("circle")
    .classed("hi", (d) => hiNodes.has(d.id))
    .classed("hi2", (d) => hi2Nodes.has(d.id));
  labelLayer.selectAll("text").classed("hi", (d) => hiNodes.has(d.id));
  // Highlighted links drawn last so they sit on top of the dimmed ones.
  linkLayer.selectAll("line.hi").raise();
}

function drawExtras(extraNodes, extraLinks, labels) {
  extraLinkLayer.selectAll("line").data(extraLinks).join("line")
    .classed("shared", (d) => !!d.shared)
    .attr("x1", (d) => d.source.x).attr("y1", (d) => d.source.y)
    .attr("x2", (d) => d.target.x).attr("y2", (d) => d.target.y);
  extraNodeLayer.selectAll("circle").data(extraNodes).join("circle")
    .attr("cx", (d) => d.x).attr("cy", (d) => d.y).attr("r", (d) => d.r)
    .on("mouseover", showTooltip).on("mousemove", positionTooltip).on("mouseout", hideTooltip)
    .on("click", (event, d) => { event.stopPropagation(); select("film", d.f.i); });
  const filmLabels = extraNodes
    .filter((x) => !labels.some((l) => l.node === x))
    .map((x) => ({ node: x, text: filmLabel(x.f), cls: "" }));
  // Ring nodes (which carry an angle `a`) label outward from the voter;
  // everything else labels away from the centre of the graph.
  const gap = (n) => n.r + 4;
  extraLabelLayer.selectAll("text").data([...labels, ...filmLabels]).join("text")
    .attr("class", (d) => `hi ${d.cls}`)
    .text((d) => d.text)
    .attr("x", (d) => d.node.x + (d.node.a !== undefined ? Math.cos(d.node.a) : d.node.x < 0 ? -1 : 1) * gap(d.node))
    .attr("y", (d) => d.node.y + (d.node.a !== undefined ? Math.sin(d.node.a) * gap(d.node) : 0))
    .attr("text-anchor", (d) => {
      if (d.node.a === undefined) return d.node.x < 0 ? "end" : "start";
      const c = Math.cos(d.node.a);
      return c < -0.25 ? "end" : c > 0.25 ? "start" : "middle";
    })
    .attr("dominant-baseline", (d) => {
      if (d.node.a === undefined) return "middle";
      const s = Math.sin(d.node.a);
      return s < -0.6 ? "auto" : s > 0.6 ? "hanging" : "middle";
    })
    .attr("paint-order", "stroke")
    .attr("stroke", "#0d0d12")
    .attr("stroke-linejoin", "round");
}

// ── Detail card ──────────────────────────────────────────────────────────────
function showVoterCard(v) {
  const poll = POLL[v.ty];
  const filmItems = v.f.map((fi) => {
    const f = films[fi];
    const others = f.vs.filter((ui) => ui !== v.i);
    const oc = others.filter((ui) => voters[ui].ty === "c").length;
    const od = others.filter((ui) => voters[ui].ty === "d").length;
    let note;
    if (graph.rankedSet.has(fi)) note = `<span class="rank">#${rankOf(f)}</span>`;
    else if (others.length) note = `<span class="sub">also ${[oc && `${oc} critic${oc > 1 ? "s" : ""}`, od && `${od} director${od > 1 ? "s" : ""}`].filter(Boolean).join(", ")}</span>`;
    else note = `<span class="only">no one else</span>`;
    return `<li><button class="linkish" data-film="${fi}">${esc(f.t)} <span class="sub">${esc(f.y)}${f.d ? " · " + esc(f.d) : ""}</span> ${note}</button></li>`;
  }).join("");

  // Voters on screen with the most films in common.
  const overlap = new Map();
  v.f.forEach((fi) => films[fi].vs.forEach((ui) => {
    if (ui !== v.i && inView(voters[ui])) overlap.set(ui, (overlap.get(ui) || 0) + 1);
  }));
  const best = [...overlap].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1] || voters[a[0]].n.localeCompare(voters[b[0]].n)).slice(0, 6);
  const bestItems = best.map(([ui, n]) =>
    `<li><button class="linkish" data-voter="${ui}">${esc(voters[ui].n)} <span class="sub">${n} in common${state.poll === "b" ? " · " + POLL[voters[ui].ty].noun : ""}${voters[ui].co ? " · " + esc(voters[ui].co) : ""}</span></button></li>`).join("");

  card.innerHTML =
    `<div class="card-head"><h2 tabindex="-1">${esc(v.n)}</h2><button class="icon-btn" data-close title="Close" aria-label="Close details">✕</button></div>` +
    `<div class="meta">${poll.Noun}${v.j && v.j.toLowerCase() !== poll.noun ? " · " + esc(v.j) : ""}` +
    `${v.co ? " · " + esc(v.co) : ""}<br><a href="${BALLOT_URL}${encodeURIComponent(v.s)}" target="_blank" rel="noopener">Ballot on BFI ↗</a></div>` +
    `<h3>Their ${v.f.length} film${v.f.length === 1 ? "" : "s"} <span style="text-transform:none;letter-spacing:0">(ballots are unranked)</span></h3><ol>${filmItems}</ol>` +
    (bestItems ? `<h3>Most in common (${POLL[state.poll].nouns})</h3><ul>${bestItems}</ul>` : "");
  openCard();
}

function showFilmCard(f) {
  const poll = POLL[state.poll];
  const inPoll = f.vs.filter((ui) => inView(voters[ui]))
    .sort((a, b) => voters[a].n.localeCompare(voters[b].n));
  const nc = inPoll.filter((ui) => voters[ui].ty === "c").length;
  const nd = inPoll.length - nc;
  const chosenBy = state.poll === "b"
    ? [nc && `${nc} critic${nc === 1 ? "" : "s"}`, nd && `${nd} director${nd === 1 ? "" : "s"}`].filter(Boolean).join(" and ")
    : `${inPoll.length} ${inPoll.length === 1 ? poll.noun : poll.nouns}`;
  const rc = f.rcv === Infinity ? "unranked" : `#${f.rcv}`;
  const rd = f.rdv === Infinity ? "unranked" : `#${f.rdv}`;
  const items = inPoll.map((ui) =>
    `<li><button class="linkish" data-voter="${ui}">${esc(voters[ui].n)}${voters[ui].co || state.poll === "b" ? ` <span class="sub">${[state.poll === "b" && POLL[voters[ui].ty].noun, voters[ui].co].filter(Boolean).map(esc).join(" · ")}</span>` : ""}</button></li>`).join("");
  card.innerHTML =
    `<div class="card-head"><h2 tabindex="-1">${esc(f.t)}</h2><button class="icon-btn" data-close title="Close" aria-label="Close details">✕</button></div>` +
    `<div class="meta">${[f.y, f.d].filter(Boolean).map(esc).join(" · ")}</div>` +
    `<ul><li>Critics' poll: <span class="rank">${rc}</span> <span class="sub">${f.cv} vote${f.cv === 1 ? "" : "s"}</span></li>` +
    `<li>Directors' poll: <span class="rank">${rd}</span> <span class="sub">${f.dv} vote${f.dv === 1 ? "" : "s"}</span></li>` +
    (state.poll === "b" ? `<li>Combined: <span class="rank">${f.rtv === Infinity ? "unranked" : "#" + f.rtv}</span> <span class="sub">${f.tv} vote${f.tv === 1 ? "" : "s"}</span></li>` : "") +
    `</ul>` +
    (items ? `<h3>Chosen by ${chosenBy}</h3><ul>${items}</ul>` : "");
  openCard();
}

function openCard() {
  card.classList.add("open");
  card.scrollTop = 0;
  // On a phone the controls and the card would overlap: tuck the controls away.
  if (narrow.matches) setPanelCollapsed(true);
}

card.addEventListener("click", (e) => {
  const el = e.target.closest("[data-film], [data-voter], [data-close]");
  if (!el) return;
  // detail 0 = activated from the keyboard: move focus with the content.
  const fromKeys = e.detail === 0;
  if (el.hasAttribute("data-close")) { clearSelection(); if (fromKeys) svg.node().focus(); return; }
  if (el.dataset.film !== undefined) select("film", +el.dataset.film, true, fromKeys);
  else select("voter", +el.dataset.voter, true, fromKeys);
});
card.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { clearSelection(); svg.node().focus(); }
});

// ── Keyboard ─────────────────────────────────────────────────────────────────
// The chart is one tab stop. Arrow keys step through the films on show by
// rank; Enter opens the detail card (whose names are buttons, so voters are
// reached from there); Escape clears; + / - / 0 zoom.
function describeFilm(f, pos, total) {
  const r = rankOf(f);
  const votes = votesOf(f);
  return `${f.t}${f.y ? ", " + f.y : ""}${f.d ? ", " + f.d : ""}. ` +
    `${r === Infinity ? "Unranked" : "Number " + r}, ${votes} vote${votes === 1 ? "" : "s"}` +
    `${state.poll === "b" ? `: ${f.cv} from critics, ${f.dv} from directors` : ""}. ` +
    `Film ${pos + 1} of ${total}.`;
}

function setKbd(pos, announce = true) {
  const list = graph.navFilms;
  if (!list.length) return;
  pos = Math.max(0, Math.min(list.length - 1, pos));
  const n = list[pos];
  kbd.on = true;
  kbd.film = n.f.i;
  nodeLayer.selectAll("circle").classed("kbd", (d) => d === n);
  // Bring it into view if it is off screen.
  const t = d3.zoomTransform(svg.node());
  const [sx, sy] = t.apply([n.x, n.y]);
  const m = 60;
  if (sx < m || sx > width - m || sy < m || sy > height - m) {
    svg.transition().duration(dur(300)).call(zoom.translateTo, n.x, n.y);
  }
  placeKbdTooltip();
  if (announce) announceEl.textContent = describeFilm(n.f, pos, list.length);
}

function kbdNode() {
  return graph && graph.navFilms.find((n) => n.f.i === kbd.film);
}

function placeKbdTooltip() {
  const n = kbdNode();
  if (!n) return;
  const [sx, sy] = d3.zoomTransform(svg.node()).apply([n.x, n.y]);
  showTooltip({ pageX: sx + n.r * currentZoom, pageY: sy }, n);
}

function clearKbd() {
  kbd.on = false;
  nodeLayer.selectAll("circle").classed("kbd", false);
  hideTooltip();
}

svg.on("focus", () => {
  // Only for keyboard focus; a mouse click on the chart shouldn't light a node.
  if (!graph || !svg.node().matches(":focus-visible")) return;
  const pos = graph.navFilms.findIndex((n) => n.f.i === kbd.film);
  setKbd(pos < 0 ? 0 : pos);
});
svg.on("blur", clearKbd);
svg.on("pointerdown.kbd", clearKbd); // the mouse takes over; arrow keys bring the ring back
svg.on("keydown", (e) => {
  if (!graph) return;
  const list = graph.navFilms;
  const cur = Math.max(0, list.findIndex((n) => n.f.i === kbd.film));
  let pos = null;
  switch (e.key) {
    case "ArrowDown": case "ArrowRight": pos = kbd.on ? cur + 1 : cur; break;
    case "ArrowUp": case "ArrowLeft": pos = kbd.on ? cur - 1 : cur; break;
    case "PageDown": pos = cur + 10; break;
    case "PageUp": pos = cur - 10; break;
    case "Home": pos = 0; break;
    case "End": pos = list.length - 1; break;
    case "Enter": case " ":
      if (kbd.on) { e.preventDefault(); select("film", kbd.film, true, true); }
      return;
    case "Escape":
      if (state.selected) { clearSelection(); announceEl.textContent = "Selection cleared."; }
      return;
    case "+": case "=": svg.transition().duration(dur(250)).call(zoom.scaleBy, 1.5); break;
    case "-": case "_": svg.transition().duration(dur(250)).call(zoom.scaleBy, 1 / 1.5); break;
    case "0": fitTo(graph.nodes, 0.9, 1.2, 400); break;
    default: return;
  }
  e.preventDefault();
  if (pos !== null) setKbd(pos);
});

// ── Tooltip ──────────────────────────────────────────────────────────────────
function showTooltip(event, d) {
  if (d.kind === "film") {
    const f = d.f;
    const r = rankOf(f);
    tooltip.html(
      `<div class="tt-title">${esc(f.t)}</div>` +
      `<div class="tt-sub">${[f.y, f.d].filter(Boolean).map(esc).join(" · ")}</div>` +
      `<div class="tt-votes">${votesOf(f)} vote${votesOf(f) === 1 ? "" : "s"}` +
      `${state.poll === "b" ? ` (${f.cv} critics, ${f.dv} directors)` : ""}${r !== Infinity ? ` · #${r}` : ""}</div>`);
  } else {
    const v = d.v;
    const inRank = v.f.filter((fi) => graph.rankedSet.has(fi)).length;
    tooltip.html(
      `<div class="tt-title">${esc(v.n)}</div>` +
      `<div class="tt-sub">${POLL[v.ty].Noun}${v.co ? " · " + esc(v.co) : ""}</div>` +
      `<div class="tt-votes">${inRank} of ${v.f.length} picks in the top ${state.topN}</div>`);
  }
  positionTooltip(event);
  tooltip.style("opacity", 1);
}

function positionTooltip(event) {
  const pad = 12;
  const box = tooltip.node().getBoundingClientRect();
  let x = event.pageX + 14;
  let y = event.pageY - 10;
  if (x + box.width + pad > window.innerWidth) x = event.pageX - box.width - 14;
  if (y + box.height + pad > window.innerHeight) y = window.innerHeight - box.height - pad;
  tooltip.style("left", Math.max(pad, x) + "px").style("top", Math.max(pad, y) + "px");
}

function hideTooltip() { tooltip.style("opacity", 0); }

// ── Zoom helpers ─────────────────────────────────────────────────────────────
function fitTo(nodes, fill, maxK, duration) {
  if (!nodes.length) return;
  const x0 = d3.min(nodes, (n) => n.x - n.r), x1 = d3.max(nodes, (n) => n.x + n.r);
  const y0 = d3.min(nodes, (n) => n.y - n.r), y1 = d3.max(nodes, (n) => n.y + n.r);
  // Fit to the part of the screen the panels leave free: on wide screens the
  // open card covers the right side; on phones the panel header sits on top
  // and the open card covers the bottom half.
  const open = card.classList.contains("open");
  let top = 0, bottom = height;
  if (narrow.matches) {
    top = document.getElementById("panel").getBoundingClientRect().bottom + 8;
    if (open) bottom = card.getBoundingClientRect().top - 8;
    if (bottom - top < 120) { top = 0; bottom = height; } // panel expanded: don't squeeze
  }
  const w = open && !narrow.matches ? width - card.offsetWidth - 36 : width;
  const h = bottom - top;
  const k = Math.min(maxK, fill * Math.min(w / Math.max(x1 - x0, 1), h / Math.max(y1 - y0, 1)));
  const t = d3.zoomIdentity.translate(w / 2, top + h / 2).scale(k).translate(-(x0 + x1) / 2, -(y0 + y1) / 2);
  (dur(duration) ? svg.transition().duration(dur(duration)) : svg).call(zoom.transform, t);
}

// ── Drag ─────────────────────────────────────────────────────────────────────
function drag(simulation) {
  return d3.drag()
    .on("start", (event, d) => {
      if (!event.active) simulation.alphaTarget(0.2).restart();
      d.fx = d.x; d.fy = d.y;
    })
    .on("drag", (event, d) => { d.fx = event.x; d.fy = event.y; })
    .on("end", (event, d) => {
      if (!event.active) simulation.alphaTarget(0);
      d.fx = null; d.fy = null;
      graph.nodes.forEach((n) => positions.set(n.id, { x: n.x, y: n.y }));
      // Re-place the temporary off-list nodes around the moved layout.
      if (state.selected) select(state.selected.kind, state.selected.i, false);
    });
}

// ── Controls ─────────────────────────────────────────────────────────────────
function buildSearch() {
  const list = document.getElementById("searchList");
  const index = new Map();
  const opts = [];
  voters.forEach((v) => {
    const label = `${v.n} (${POLL[v.ty].noun}${v.co ? ", " + v.co : ""})`;
    index.set(label, { kind: "voter", i: v.i });
    opts.push(label);
  });
  films.forEach((f) => {
    if (!f.vs.length) return;
    const label = `${f.t} (${[f.y, f.d].filter(Boolean).join(", ")})`;
    if (!index.has(label)) { index.set(label, { kind: "film", i: f.i }); opts.push(label); }
  });
  opts.sort((a, b) => a.localeCompare(b));
  list.innerHTML = opts.map((o) => `<option value="${esc(o)}"></option>`).join("");

  const input = document.getElementById("search");
  input.addEventListener("change", () => {
    const hit = index.get(input.value);
    if (!hit) return;
    input.value = "";
    if (hit.kind === "voter" && !inView(voters[hit.i])) {
      // Turn their poll back on, then select them.
      state.poll = "b";
      setPollButtons();
      state.selected = hit;
      const keep = hit;
      clearSelection();
      statusEl.textContent = "Laying out the network…";
      statusEl.style.display = "block";
      setTimeout(() => { build(); statusEl.style.display = "none"; select(keep.kind, keep.i, true, true); }, 30);
      return;
    }
    select(hit.kind, hit.i, true, true);
  });
}

function setSeg(id, value) {
  document.querySelectorAll(`#${id} button`).forEach((b) => {
    const on = b.dataset.v === String(value);
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", on);
  });
}

function setPollButtons() {
  document.querySelectorAll("#pollSeg button").forEach((b) => {
    const on = state.poll === "b" || state.poll === b.dataset.v;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", on);
  });
}

function setPanelCollapsed(collapsed) {
  const toggle = document.getElementById("panelToggle");
  document.getElementById("panel").classList.toggle("collapsed", collapsed);
  toggle.textContent = collapsed ? "▸" : "▾";
  toggle.setAttribute("aria-expanded", !collapsed);
  toggle.setAttribute("aria-label", collapsed ? "Show controls" : "Hide controls");
  toggle.title = collapsed ? "Expand" : "Collapse";
}

function wireControls() {
  // Critics and Directors are independent toggles; at least one stays on.
  document.querySelectorAll("#pollSeg button").forEach((b) => b.addEventListener("click", () => {
    if (state.poll === b.dataset.v) return;           // the last one on stays on
    const other = b.dataset.v === "c" ? "d" : "c";
    state.poll = state.poll === "b" ? other : "b";    // turn this one off, or back on
    setPollButtons();
    render();
  }));
  document.querySelectorAll("#topSeg button").forEach((b) => b.addEventListener("click", () => {
    if (state.topN === +b.dataset.v) return;
    state.topN = +b.dataset.v;
    setSeg("topSeg", state.topN);
    render();
  }));
  document.getElementById("clearSel").addEventListener("click", clearSelection);
  document.getElementById("resetZoom").addEventListener("click", () => fitTo(graph.nodes, 0.9, 1.2, 500));
  svg.on("click", clearSelection);

  document.getElementById("panelToggle").addEventListener("click", () =>
    setPanelCollapsed(!document.getElementById("panel").classList.contains("collapsed")));

  // On phones the controls start tucked away (and the legend closed inside
  // them) so the network gets the screen.
  if (narrow.matches) {
    setPanelCollapsed(true);
    document.getElementById("legend").open = false;
  }

  window.addEventListener("resize", () => {
    width = window.innerWidth;
    height = window.innerHeight;
  });
}
