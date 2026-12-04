"use strict";
// Possession player: data from scripts/export_site.py (open Sportec DFL data).

const PARAMS = new URLSearchParams(location.search);
// Language: ?lang=en|es, else the page's own <html lang> (English on the public site). Static text is
// in the HTML twice (lang="en" / lang="es", style.css shows one); text written by script goes through tr().
const LANG_DEFAULT = document.documentElement.lang;
let LANG = ["en", "es"].includes(PARAMS.get("lang")) ? PARAMS.get("lang") : LANG_DEFAULT;
const tr = (en, es) => (LANG === "es" ? es : en);
const TITLE_EN = document.title;
// Data files change on every export: revalidate them (cheap 304s) so a cached old JSON never meets new code.
const NO_CACHE = { cache: "no-cache" };
const H = 0, A = 1, D = 2, MISSING = -32768;
const VIDEO_MATCHES = ["J03WMX", "J03WN1"];
const MARGIN = 3;            // metres of grass drawn around the pitch
const DETAIL_S = 90;         // width of the detail timeline
let GUTTER = 118;            // label column of the timelines, css px (narrower on phones)
const MIN_MISS = 25;         // disagreements shorter than 1 s are skipped by the jump buttons
const MISS = "#e09a00";      // amber: must not clash with any team colour
const VIDEO = "#6d7f91";     // stretches of the match covered by the highlights video
const LOST = "#8a6fb8";      // model's input: ball not tracked
const INK = "#1c1d1f";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";  // clock digits must not jitter
const LINK = 18;             // px of the band joining the overview window to the detail timeline

// Local SVG logo paths (site/logos/) for the match switcher.
const CLUBS = {
  "1. FC Köln":            { logo: "logos/koe.svg" },
  "FC Bayern München":     { logo: "logos/bay.svg" },
  "VfL Bochum 1848":       { logo: "logos/boc.svg" },
  "Bayer 04 Leverkusen":   { logo: "logos/b04.svg" },
  "Fortuna Düsseldorf":    { logo: "logos/f95.svg" },
  "1. FC Kaiserslautern":  { logo: "logos/fck.svg" },
  "FC St. Pauli":          { logo: "logos/stp.svg" },
  "1. FC Nürnberg":        { logo: "logos/fcn.svg" },
  "F.C. Hansa Rostock":    { logo: "logos/fch.svg" },
  "SSV Jahn Regensburg":   { logo: "logos/ssv.svg" },
};

const $ = (s) => document.querySelector(s);
let INDEX = [], MODE = "video", MATCH = "J03WMX";
let M, pos, row, labels, missRuns, colors;
let t = 0, playing = false, speed = 1, last = null;
let videoRuns = [];          // [first frame, end frame, 0], set by video.js
// "clean": the DFL tracking. "seen": the degraded copy the model's predictions were made on
// (<mid>.seen.bin, extra slots after the players are duplicate tracks, alternating home/away).
let view = PARAMS.get("view") === "seen" ? "seen" : "clean", clean = null, seen = null, lostRuns = [];

function clubMeta(name) {
  return CLUBS[name] || { logo: "" };
}

function badgeImg(name) {
  const { logo } = clubMeta(name);
  return logo ? `<img class="badge" src="${logo}" alt="" width="22" height="22" loading="eager">` : "";
}

function updateUrl() {
  const u = new URL(location.href);
  u.searchParams.set("mode", MODE);
  if (MODE !== "tech") u.searchParams.set("match", MATCH);
  if (LANG === LANG_DEFAULT) u.searchParams.delete("lang"); else u.searchParams.set("lang", LANG);
  u.searchParams.delete("view");   // ?view=seen is read once on load, never written: no link or history entry opens the noisy view by accident
  history.replaceState(null, "", u);
}

function renderPills() {
  const list = MODE === "video" ? INDEX.filter((m) => VIDEO_MATCHES.includes(m.id)) : INDEX;
  const wrap = $("#match-pills");
  wrap.innerHTML = list.map((m) => {
    const [hg, ag] = m.result.split(":");
    const active = m.id === MATCH ? " on" : "";
    const tip = `${m.home} ${hg}–${ag} ${m.away} · ${m.competition}, ${m.date}`;
    return `<button type="button" class="match-pill${active}" data-match="${m.id}" title="${tip}" aria-label="${tip}" aria-pressed="${m.id === MATCH}">`
      + `${badgeImg(m.home)}<span class="score-txt">${hg}–${ag}</span>${badgeImg(m.away)}`
      + `</button>`;
  }).join("");
}

// ---------- data ----------
async function loadIndex() {
  INDEX = await fetch("data/matches.json", NO_CACHE).then((r) => r.json());
  const reqMatch = PARAMS.get("match");
  const reqMode = PARAMS.get("mode");
  if (reqMode === "video" || reqMode === "tracking" || reqMode === "tech") {
    MODE = reqMode;
  } else if (reqMatch && !VIDEO_MATCHES.includes(reqMatch) && INDEX.some((m) => m.id === reqMatch)) {
    MODE = "tracking";
  } else {
    MODE = "video";
  }
  const allowed = MODE === "video" ? INDEX.filter((m) => VIDEO_MATCHES.includes(m.id)) : INDEX;
  MATCH = allowed.some((m) => m.id === reqMatch) ? reqMatch : allowed[0].id;
}

async function loadMatch(id) {
  setPlaying(false);
  if (typeof pauseVideo === "function") pauseVideo();
  MATCH = id;
  videoRuns = [];
  const [meta, buf] = await Promise.all([
    fetch(`data/${MATCH}.json`, NO_CACHE).then((r) => r.json()),
    fetch(`data/${MATCH}.bin`, NO_CACHE).then((r) => r.arrayBuffer()),
  ]);
  M = meta;
  clean = new Int16Array(buf);
  seen = null;
  await setView(view, false);
  labels = { truth: expand(M.truth), model: expand(M.model) };
  const miss = new Int8Array(M.frames);
  for (let i = 0; i < M.frames; i++) {
    const a = labels.truth[i], b = labels.model[i];
    miss[i] = a <= D && b <= D && a !== b ? 1 : 0;
  }
  missRuns = runsOf(miss).filter((r) => r[2] === 1);
  let both = 0, same = 0;
  for (let i = 0; i < M.frames; i++) {
    const a = labels.truth[i], b = labels.model[i];
    if (a <= D && b <= D) { both++; same += a === b; }
  }
  M.agree = same / both;
  scoreLine();
  const home = laneColor(M.home);
  colors = {
    [H]: home, [A]: awayColor(home), [D]: getComputedStyle(document.body).getPropertyValue("--dead").trim(),
  };
  renderPills();
  header();
  updateUrl();
  if (MODE !== "tech") {
    layoutPitch();
    layoutTimelines();
    const goal = (M.events || []).find((e) => e[1] === "goal");
    seek(goal ? goal[0] - 10 * M.fps : M.halves[0][0]);
    draw();
  }
  if (typeof syncVideoMatch === "function") await syncVideoMatch();
}

async function setView(next, redraw = true) {
  if (next === "seen" && !seen) {
    const id = MATCH;
    const buf = await fetch(`data/${id}.seen.bin`, NO_CACHE).then((r) => r.arrayBuffer());
    if (id !== MATCH) return;                        // another match was picked meanwhile
    seen = new Int16Array(buf);
    const r = M.seen.slots * 2 + 3, lost = new Int8Array(M.frames);
    for (let i = 0; i * r < seen.length; i++) {
      if (seen[i * r + M.seen.slots * 2] === MISSING) lost.fill(1, i * M.step, (i + 1) * M.step);
    }
    lostRuns = runsOf(lost).filter((x) => x[2] === 1);
  }
  view = next;
  pos = view === "seen" ? seen : clean;
  row = (view === "seen" ? M.seen.slots : M.players.length) * 2 + 3;
  document.querySelectorAll(".views button").forEach((b) => b.classList.toggle("on", b.dataset.view === view));
  $("#seen-note").hidden = view !== "seen";
  seenNote();
  if (redraw) { updateUrl(); legend(); layoutTimelines(); draw(); }
}

function scoreLine() {
  const pct = `<b>${Math.round(100 * M.agree)}%</b>`, f1 = M.score.spell_f1.toFixed(2);
  $("#score-line").innerHTML = tr(`This match: the model agrees ${pct} of the time (possession spellF1 ${f1}).`,
    `En este partido el modelo coincide el ${pct} del tiempo (spellF1 de posesión ${f1}).`);
}

function seenNote() {
  const s = M.seen, ball = Math.round(100 * s.ball_missing), pl = Math.round(100 * s.player_missing);
  $("#seen-note").textContent = tr(`The model's input for this match: the ball is missing in ${ball}% of frames `
    + `and has no height, ${pl}% of player positions are dropped, positions carry `
    + `${s.noise_player_m} m of noise, and "?" discs are duplicate tracks. Trained and predicted on data like this, `
    + `to resemble automatic tracking.`,
  `Lo que recibe el modelo en este partido: el balón falta en el ${ball}% de los fotogramas y no tiene altura, `
    + `se descarta el ${pl}% de las posiciones de los jugadores, las posiciones llevan ${s.noise_player_m} m de ruido `
    + `y los discos "?" son detecciones duplicadas. Se entrenó y se predijo con datos así, para parecerse al tracking automático.`);
}

// Static text: the CSS shows the lang="…" copies; attributes swap from data-es-*, keeping the English in data-en-*.
function applyLang() {
  document.documentElement.lang = LANG;
  document.title = tr(TITLE_EN, $("title").dataset.es);
  for (const a of ["title", "aria-label", "alt"]) {
    document.querySelectorAll(`[data-es-${a}]`).forEach((el) => {
      if (!el.hasAttribute(`data-en-${a}`)) el.setAttribute(`data-en-${a}`, el.getAttribute(a));
      el.setAttribute(a, el.getAttribute(`data-${LANG}-${a}`));
    });
  }
  document.querySelectorAll(".langs button").forEach((b) => {
    b.classList.toggle("on", b.dataset.lang === LANG);
    b.setAttribute("aria-pressed", String(b.dataset.lang === LANG));
  });
  $("#play").setAttribute("aria-label", playLabel());
}

function setLang(next) {
  if (next === LANG) return;
  LANG = next;
  applyLang();
  updateUrl();
  if (M) { scoreLine(); seenNote(); header(); layoutTimelines(); draw(); }   // the last two skip the tech view
  if (MODE === "tech" && typeof drawInsights === "function") drawInsights();
}

async function setMode(next) {
  if (next === MODE && M) return;
  if (playing) setPlaying(false);
  if (typeof pauseVideo === "function") pauseVideo();
  MODE = next;
  document.body.className = "mode-" + MODE;
  document.querySelectorAll(".mode-tabs button").forEach((b) => {
    const on = b.dataset.mode === MODE;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on));
  });
  $("#tech-view").hidden = MODE !== "tech";
  $("#player-view").hidden = MODE === "tech";

  if (MODE === "video" && !VIDEO_MATCHES.includes(MATCH)) {
    await loadMatch(VIDEO_MATCHES[0]);
    return;
  }
  renderPills();
  updateUrl();
  legend();
  if (MODE === "tech" && typeof drawInsights === "function") drawInsights();
  if (MODE !== "tech" && M) {
    if (typeof syncVideoMatch === "function") await syncVideoMatch();
    layoutPitch();
    layoutTimelines();
    draw();
  }
}

function expand(runs) {
  const out = new Int8Array(M.frames).fill(3);
  for (const [a, b, c] of runs) out.fill(c, a, b);
  return out;
}

function runsOf(arr) {
  const out = [];
  let start = 0;
  for (let i = 1; i <= arr.length; i++) {
    if (i === arr.length || arr[i] !== arr[start]) { out.push([start, i, arr[start]]); start = i; }
  }
  return out;
}

function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
}

// A white shirt is invisible on the page, so the timeline uses the team's accent instead.
const laneColor = (team) => (luminance(team.shirt) > 0.6 ? team.accent : team.shirt);

function rgbDist(a, b) {
  const x = parseInt(a.slice(1), 16), y = parseInt(b.slice(1), 16);
  return Math.hypot((x >> 16) - (y >> 16), ((x >> 8) & 255) - ((y >> 8) & 255), (x & 255) - (y & 255));
}

// Two red clubs would share a lane colour: the away side takes its first readable colour that is
// clearly different from the home one, else a neutral.
function awayColor(home, away = M.away) {
  const ok = (c) => luminance(c) < 0.6 && rgbDist(c, home) > 120;
  return [laneColor(away), away.shirt, away.accent, away.number, "#2b2d30", "#2f6fd0"].find(ok);
}

// ---------- time ----------
function clockOf(f) {
  const [h1, h2] = M.halves;
  const second = f >= h2[0];
  const s = (second ? f - h2[0] : f - h1[0]) / M.fps + (second ? 45 * 60 : 0);
  return { text: `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`, second };
}

function seek(f) {
  t = Math.max(0, Math.min(M.frames - 1, f));
  if (!playing) draw();
}

// ---------- canvases ----------
function fit(canvas, cssH) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  if (!w) return null;
  const h = cssH ?? w * canvas._ratio;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  canvas.style.height = h + "px";
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

// ---------- pitch ----------
const pitchEl = $("#pitch");
let P, pitchBg;

function layoutPitch() {
  if (!M || MODE === "tech") return;
  const [L, W] = M.pitch;
  pitchEl._ratio = (W + 2 * MARGIN) / (L + 2 * MARGIN);
  P = fit(pitchEl);
  if (!P) return;
  P.k = P.w / (L + 2 * MARGIN);
  P.x = (x) => (x + MARGIN) * P.k;
  P.y = (y) => (W - y + MARGIN) * P.k;
  pitchBg = document.createElement("canvas");
  pitchBg.width = pitchEl.width;
  pitchBg.height = pitchEl.height;
  const g = pitchBg.getContext("2d");
  g.setTransform(pitchEl.width / P.w, 0, 0, pitchEl.height / P.h, 0, 0);
  drawLines(g, L, W);
}

function drawLines(g, L, W, geo = P) {
  const { x, y, k } = geo;
  g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--pitch").trim();
  g.fillRect(0, 0, geo.w, geo.h);
  for (let i = 0; i < 10; i += 2) {                   // mowing stripes
    g.fillStyle = "rgba(255,255,255,0.025)";
    g.fillRect(x((i * L) / 10), y(W), (L / 10) * k, W * k);
  }
  g.strokeStyle = "rgba(255,255,255,0.6)";
  g.lineWidth = Math.max(1, 0.12 * k);
  const rect = (x0, y0, x1, y1) => g.strokeRect(x(x0), y(y1), (x1 - x0) * k, (y1 - y0) * k);
  const circle = (cx, cy, r, a0 = 0, a1 = 2 * Math.PI) => {
    g.beginPath(); g.arc(x(cx), y(cy), r * k, a0, a1); g.stroke();
  };
  rect(0, 0, L, W);
  g.beginPath(); g.moveTo(x(L / 2), y(0)); g.lineTo(x(L / 2), y(W)); g.stroke();
  circle(L / 2, W / 2, 9.15);
  for (const side of [0, 1]) {
    const x0 = side ? L - 16.5 : 0, gx = side ? L - 5.5 : 0, spot = side ? L - 11 : 11;
    rect(x0, W / 2 - 20.16, x0 + 16.5, W / 2 + 20.16);
    rect(gx, W / 2 - 9.16, gx + 5.5, W / 2 + 9.16);
    rect(side ? L : -2, W / 2 - 3.66, side ? L + 2 : 0, W / 2 + 3.66);
    g.fillStyle = "rgba(255,255,255,0.6)";
    g.beginPath(); g.arc(x(spot), y(W / 2), Math.max(1.5, 0.2 * k), 0, 2 * Math.PI); g.fill();
    const a = Math.acos(5.5 / 9.15);                  // arc outside the box
    side ? circle(spot, W / 2, 9.15, Math.PI - a, Math.PI + a) : circle(spot, W / 2, 9.15, -a, a);
  }
  g.fillStyle = "rgba(255,255,255,0.6)";
  g.beginPath(); g.arc(x(L / 2), y(W / 2), Math.max(1.5, 0.2 * k), 0, 2 * Math.PI); g.fill();
}

// Position of slot j (players 0..n-1, ball = n) at frame f, linear between the 5 Hz samples.
function at(f, j, dims = 2) {
  const s = f / M.step, i0 = Math.floor(s), fr = s - i0;
  const i1 = Math.min(i0 + 1, pos.length / row - 1);
  const o0 = i0 * row + j * 2, o1 = i1 * row + j * 2;
  if (pos[o0] === MISSING) return null;
  const out = [];
  for (let d = 0; d < dims; d++) {
    const a = pos[o0 + d], b = pos[o1 + d] === MISSING ? a : pos[o1 + d];
    out.push((a + (b - a) * fr) / 100);
  }
  return out;
}

let shown = [];   // players drawn this frame, for the hover tooltip

function drawPitch() {
  if (!P || !pitchBg) return;
  const { ctx, k } = P;
  ctx.drawImage(pitchBg, 0, 0, P.w, P.h);
  // A disc is ~1 m across, at least 7 px; on a small pitch (big video) the floor shrinks with it, or the discs overlap.
  const r = Math.max(Math.min(7, 1.5 * k), 1.05 * k);
  ctx.font = `700 ${Math.round(r)}px system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  shown = [];
  const slots = (row - 3) / 2, n = M.players.length;
  for (let j = 0; j < slots; j++) {
    const p = j < n ? M.players[j] : { team: (j - n) % 2, number: "?", name: tr("duplicate track", "detección duplicada") };
    const xy = at(t, j);
    if (!xy) continue;
    const team = p.team === 0 ? M.home : M.away;
    const cx = P.x(xy[0]), cy = P.y(xy[1]);
    shown.push({ cx, cy, p });
    ctx.beginPath(); ctx.arc(cx, cy, r + 1.5, 0, 2 * Math.PI);
    ctx.fillStyle = "rgba(255,255,255,0.7)"; ctx.fill();   // halo: dark kits vanish on the grass otherwise
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI);
    ctx.fillStyle = team.shirt; ctx.fill();
    ctx.lineWidth = 1.5; ctx.strokeStyle = team.number; ctx.stroke();
    ctx.fillStyle = team.number;
    ctx.fillText(p.number, cx, cy + 0.5);
  }
  // ball: the slot after the players, with height
  const b = at(t, slots, 3);
  if (b) {
    const cx = P.x(b[0]), cy = P.y(b[1]), z = Math.max(0, b[2]);
    const rb = Math.max(3.5, 0.42 * k) * (1 + z / 12);
    ctx.fillStyle = "rgba(0,0,0,0.25)";
    ctx.beginPath(); ctx.ellipse(cx, cy, rb, rb * 0.6, 0, 0, 2 * Math.PI); ctx.fill();
    ctx.beginPath(); ctx.arc(cx, cy - z * k * 0.25, rb, 0, 2 * Math.PI);
    ctx.fillStyle = "#ffd23f"; ctx.fill();
    ctx.lineWidth = 1.2; ctx.strokeStyle = "#1c1d1f"; ctx.stroke();
  }
}

// ---------- timelines ----------
// Frames shown by the detail timeline: centred on t, but kept inside the match.
function detailRange() {
  const n = DETAIL_S * M.fps, t0 = Math.max(0, Math.min(M.frames - n, t - n / 2));
  return [t0, t0 + n];
}

const overEl = $("#overview"), detailEl = $("#detail");
let O, Dt, overBg;

function activeLanes() {
  const base = [[tr("Truth", "Real"), "truth", 16], [tr("Model", "Modelo"), "model", 16], [tr("Disagree", "Difieren"), "miss", 10]];
  if (MODE === "video") base.push(["Video", "video", 10]);
  if (view === "seen") base.push([tr("Ball lost", "Sin balón"), "lost", 10]);
  return base;
}

function layoutTimelines() {
  if (!M || MODE === "tech") return;
  GUTTER = overEl.clientWidth < 600 ? 98 : 118;
  $("#lane-key").style.paddingLeft = overEl.clientWidth < 600 ? "0" : GUTTER + "px";   // phones: use the width
  const overH = 24 + activeLanes().reduce((s, [, , h]) => s + h + 8, 0);
  const detH = overH + 118 + LINK;
  O = fit(overEl, overH);
  Dt = fit(detailEl, detH);
  if (!O || !Dt) return;
  overBg = document.createElement("canvas");
  overBg.width = overEl.width; overBg.height = overEl.height;
  const g = overBg.getContext("2d");
  g.setTransform(overEl.width / O.w, 0, 0, overEl.height / O.h, 0, 0);
  drawStrips(g, O.w, 0, M.frames, 18);
}

const xOf = (w, t0, t1, f) => GUTTER + ((f - t0) / (t1 - t0)) * (w - GUTTER);

function label(g, text, y, small = false) {
  g.fillStyle = small ? "#9a9b96" : "#6b6c68";
  g.font = small ? "10.5px system-ui, sans-serif" : "11.5px system-ui, sans-serif";
  g.textAlign = "left";
  g.textBaseline = "middle";
  g.fillText(text, 0, y);
}

function drawStrips(g, w, t0, t1, top) {
  let y = top;
  for (const [name, key, h] of activeLanes()) {
    label(g, name, y + h / 2);
    g.fillStyle = "rgba(28,29,31,0.05)";
    g.fillRect(GUTTER, y, w - GUTTER, h);
    const runs = { miss: missRuns, video: videoRuns, lost: lostRuns }[key] ?? M[key];
    for (const [a, b, c] of runs) {
      if (b < t0 || a > t1 || c > D) continue;
      const x0 = xOf(w, t0, t1, Math.max(a, t0)), x1 = xOf(w, t0, t1, Math.min(b, t1));
      g.fillStyle = { miss: MISS, video: VIDEO, lost: LOST }[key] ?? colors[c];
      g.fillRect(x0, y, Math.max(x1 - x0, 0.6), h);
    }
    y += h + 8;
  }
  return y;
}

function drawTicks(g, w, h, t0, t1, every, avoid = -1e9) {
  g.fillStyle = "#6b6c68";
  g.font = `11px ${MONO}`;
  g.textAlign = "center";
  g.textBaseline = "top";
  const [h1, h2] = M.halves;
  for (const [start, end, offset] of [[h1[0], h1[1], 0], [h2[0], h2[1], 45 * 60]]) {
    const first = Math.ceil(offset / every) * every;
    for (let s = first; ; s += every) {
      const f = start + (s - offset) * M.fps;
      if (f >= end || (every >= 60 && !offset && s >= 45 * 60)) break;  // stoppage would overprint 45'
      if (f < t0 || f > t1) continue;
      const x = xOf(w, t0, t1, f);
      if (x > w - 14) continue;                          // its label would be cut at the edge
      g.fillRect(x, 12, 1, 4);
      if (Math.abs(x - avoid) < 36) continue;            // under the playhead clock
      g.fillText(every < 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : `${s / 60}'`, x, 0);
    }
  }
  if (h2[0] > t0 && h2[0] < t1) {                     // half-time divider
    const x = xOf(w, t0, t1, h2[0]);
    g.fillStyle = "#1c1d1f";
    g.fillRect(x - 0.5, 14, 1.5, h - 14);
  }
}

function drawOverview() {
  if (!O || !overBg) return;
  const { ctx, w, h } = O;
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(overBg, 0, 0, w, h);
  drawTicks(ctx, w, h, 0, M.frames, 15 * 60, xOf(w, 0, M.frames, t));
  const [x0, x1] = detailWindow(w);
  ctx.fillStyle = "rgba(28,29,31,0.12)";
  ctx.fillRect(x0, 14, x1 - x0, h - 14);
  ctx.strokeStyle = "rgba(28,29,31,0.55)";
  ctx.lineWidth = 1;
  ctx.strokeRect(x0 + 0.5, 14.5, Math.max(x1 - x0 - 1, 1), h - 15);
  playhead(ctx, w, h, xOf(w, 0, M.frames, t));
}

// Where the detail timeline's 90 s sit on the overview, in css px.
function detailWindow(w) {
  const [d0, d1] = detailRange();
  return [xOf(w, 0, M.frames, d0), xOf(w, 0, M.frames, d1)];
}

// Playhead line with the match clock on top, over the tick labels.
function playhead(g, w, h, x) {
  g.fillStyle = INK;
  g.fillRect(x - 1, 14, 2, h - 14);
  const text = clockOf(Math.floor(t)).text;
  g.font = `600 11px ${MONO}`;
  const tw = g.measureText(text).width + 10, lx = Math.max(GUTTER - 4, Math.min(w - tw, x - tw / 2));
  g.fillRect(lx, 0, tw, 15);
  g.fillStyle = "#fff";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(text, lx + tw / 2, 8);
}

function drawProb(g, w, t0, t1, y, h, arr, mid) {
  const step = M.step, i0 = Math.max(0, Math.floor(t0 / step)), i1 = Math.min(arr.length - 1, Math.ceil(t1 / step));
  const Y = (v) => y + h - (v / 255) * h;
  const path = new Path2D();
  path.moveTo(xOf(w, t0, t1, i0 * step), Y(mid ?? 0));
  for (let i = i0; i <= i1; i++) path.lineTo(xOf(w, t0, t1, i * step), Y(arr[i]));
  path.lineTo(xOf(w, t0, t1, i1 * step), Y(mid ?? 0));
  path.closePath();
  g.save();
  g.beginPath(); g.rect(GUTTER, y, w, h); g.clip();
  g.strokeStyle = "#dcdad2"; g.lineWidth = 1;
  g.strokeRect(GUTTER, y, w - GUTTER, h);
  if (mid === undefined) {
    g.fillStyle = "rgba(28,29,31,0.22)"; g.fill(path);
  } else {
    g.save(); g.beginPath(); g.rect(GUTTER, y, w, Y(mid) - y); g.clip();
    g.fillStyle = colors[H]; g.fill(path); g.restore();
    g.save(); g.beginPath(); g.rect(GUTTER, Y(mid), w, h); g.clip();
    g.fillStyle = colors[A]; g.fill(path); g.restore();
    g.fillStyle = "#6b6c68"; g.fillRect(GUTTER, Y(mid), w, 0.7);
  }
  g.restore();
}

function drawDetail() {
  if (!Dt) return;
  const { ctx, w, h } = Dt;
  const [t0, t1] = detailRange();
  ctx.clearRect(0, 0, w, h);
  const [x0, x1] = detailWindow(w);
  ctx.fillStyle = "rgba(28,29,31,0.07)";
  ctx.beginPath();
  ctx.moveTo(x0, 0); ctx.lineTo(x1, 0); ctx.lineTo(w, LINK - 2); ctx.lineTo(GUTTER, LINK - 2);
  ctx.fill();
  ctx.save();
  ctx.translate(0, LINK);
  drawTicks(ctx, w, 0, t0, t1, (w - GUTTER) / (DETAIL_S / 10) < 46 ? 30 : 10, xOf(w, t0, t1, t));  // phones: fewer labels
  let y = drawStrips(ctx, w, t0, t1, 18) + 6;
  label(ctx, tr("Ball in play?", "¿Balón en juego?"), y + 14);
  label(ctx, tr("model's estimate", "según el modelo"), y + 28, true);
  drawProb(ctx, w, t0, t1, y, 40, M.q);
  y += 48;
  label(ctx, tr("Who has it?", "¿Quién lo tiene?"), y + 24);
  label(ctx, tr("model's estimate", "según el modelo"), y + 38, true);
  drawProb(ctx, w, t0, t1, y, 60, M.r, 127.5);
  playhead(ctx, w, h - LINK, xOf(w, t0, t1, t));
  ctx.restore();
}

// ---------- panel ----------
function teamName(c) {
  return c === H ? M.home.name : c === A ? M.away.name : c === D ? tr("Dead ball", "Juego detenido") : "–";
}

function setChip(el, c) {
  el.textContent = teamName(c);
  el.style.background = colors[c] ?? "";
  el.style.color = c === H || c === A ? (luminance(colors[c]) > 0.6 ? "#1c1d1f" : "#fff") : "";
}

function drawPanel() {
  if (!M) return;
  const f = Math.floor(t);
  const c = clockOf(f);
  $("#clock").textContent = c.text;
  $("#half").textContent = c.second ? tr("2nd half", "2.º tiempo") : tr("1st half", "1.er tiempo");
  const a = labels.truth[f], b = labels.model[f];
  setChip($("#now-truth"), a);
  setChip($("#now-model"), b);
  const el = $("#agree");
  el.className = "status" + (a !== b ? " miss" : "");
  el.textContent = a === b ? tr("● Agree", "● Coinciden") : tr("▲ Disagree", "▲ Difieren");
}

function draw() {
  if (!M || MODE === "tech") return;
  drawPitch();
  drawOverview();
  drawDetail();
  drawPanel();
  if (typeof drawVideo === "function") drawVideo();
}

// ---------- playback & input ----------
function tick(now) {
  if (!playing) return;
  if (last !== null) seek(t + ((now - last) / 1000) * M.fps * speed);
  last = now;
  if (t >= M.frames - 1) setPlaying(false);
  draw();
  requestAnimationFrame(tick);
}

const playLabel = () => (playing ? tr("Pause", "Pausa") : tr("Play", "Reproducir"));

function setPlaying(on) {
  playing = on;
  last = null;
  $("#play").textContent = on ? "❚❚" : "▶";
  $("#play").setAttribute("aria-label", playLabel());
  if (on) {
    if (typeof pauseVideo === "function") pauseVideo();
    requestAnimationFrame(tick);
  }
}

function scrub(canvas, rangeOf) {
  const go = (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (x < GUTTER) return;
    const [t0, t1] = rangeOf();
    seek(t0 + ((x - GUTTER) / (rect.width - GUTTER)) * (t1 - t0));
  };
  const tip = $("#ttip");
  const hover = (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    tip.hidden = x < GUTTER;
    if (tip.hidden) return;
    const [t0, t1] = rangeOf();
    const f = Math.floor(t0 + ((x - GUTTER) / (rect.width - GUTTER)) * (t1 - t0));
    const a = labels.truth[f], b = labels.model[f];
    tip.textContent = `${clockOf(f).text} · ${tr("Truth", "Real")}: ${teamName(a)} · ${tr("Model", "Modelo")}: ${teamName(b)}`
      + (a !== b && a <= D && b <= D ? " ▲" : "");
    tip.style.left = canvas.offsetLeft + x + "px";
    tip.style.top = canvas.offsetTop + e.clientY - rect.top + "px";
  };
  canvas.addEventListener("pointerdown", (e) => { canvas.setPointerCapture(e.pointerId); go(e); });
  canvas.addEventListener("pointermove", (e) => { if (canvas.hasPointerCapture(e.pointerId)) go(e); hover(e); });
  canvas.addEventListener("pointerleave", () => { tip.hidden = true; });
}

function jumpMiss(dir) {
  const long = missRuns.filter((r) => r[1] - r[0] >= MIN_MISS);
  const hit = dir > 0 ? long.find((r) => r[0] > t + 1) : [...long].reverse().find((r) => r[0] < t - M.fps);
  if (hit) seek(hit[0] - 2 * M.fps);                 // land 2 s before, to see it coming
}

function bind() {
  document.querySelectorAll(".mode-tabs button").forEach((b) => {
    b.onclick = () => setMode(b.dataset.mode);
  });
  $("#match-pills").onclick = (e) => {
    const btn = e.target.closest("[data-match]");
    if (btn && btn.dataset.match !== MATCH) loadMatch(btn.dataset.match);
  };
  $("#play").onclick = () => setPlaying(!playing);
  document.querySelectorAll(".speeds button").forEach((b) => {
    b.onclick = () => {
      speed = +b.dataset.speed;
      document.querySelectorAll(".speeds button").forEach((o) => o.classList.toggle("on", o === b));
    };
  });
  document.querySelectorAll(".views button").forEach((b) => { b.onclick = () => setView(b.dataset.view); });
  document.querySelectorAll(".langs button").forEach((b) => { b.onclick = () => setLang(b.dataset.lang); });
  $("#next-miss").onclick = () => jumpMiss(1);
  $("#prev-miss").onclick = () => jumpMiss(-1);
  scrub(overEl, () => [0, M.frames]);
  scrub(detailEl, detailRange);
  document.addEventListener("keydown", (e) => {
    if (MODE === "tech") return;
    if (e.target.tagName === "BUTTON" && e.key === " ") return;   // the button handles it
    if (["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;
    const jump = (e.shiftKey ? 30 : 5) * M.fps;
    if (e.key === " ") { e.preventDefault(); setPlaying(!playing); }
    else if (e.key === "ArrowRight") seek(t + jump);
    else if (e.key === "ArrowLeft") seek(t - jump);
  });
  const tip = $("#tip");
  pitchEl.addEventListener("mousemove", (e) => {
    const rect = pitchEl.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    const near = shown.find((s) => Math.hypot(s.cx - mx, s.cy - my) < Math.max(8, 1.2 * P.k));
    tip.hidden = !near;
    if (near) {
      tip.textContent = `${near.p.number} ${near.p.name}`;
      tip.style.left = near.cx + "px";
      tip.style.top = near.cy + "px";
    }
  });
  pitchEl.addEventListener("mouseleave", () => { tip.hidden = true; });
  let pending;
  window.addEventListener("resize", () => {
    clearTimeout(pending);
    pending = setTimeout(() => {
      if (MODE === "tech") { if (typeof drawInsights === "function") drawInsights(); return; }
      layoutPitch(); layoutTimelines(); draw();
    }, 100);
  });
}

function header() {
  const [hg, ag] = M.result.split(":");
  $("#title").textContent = `${M.home.name} ${hg}–${ag} ${M.away.name}`;
  const date = new Date(M.date + "T12:00:00Z").toLocaleDateString(tr("en-GB", "es-ES"), { day: "numeric", month: "short", year: "numeric" });
  $("#subtitle").textContent = `${M.competition} ${M.season} · ${tr("Matchday", "Jornada")} ${M.matchday} · ${date}`;
  legend();
}

// Two keys, each next to what it explains: discs under the pitch, colours above the timelines.
function legend() {
  if (!M || !colors) return;
  const disc = (team) => `<i class="disc" style="background:${team.shirt};border-color:${team.number}"></i>`;
  const bar = (c) => `<i class="bar" style="background:${c}"></i>`;
  $("#pitch-key").innerHTML = [[disc(M.home), M.home.name], [disc(M.away), M.away.name],
    [`<i class="disc ball"></i>`, tr("Ball (drawn bigger when in the air)", "Balón (más grande cuando va por el aire)")]]
    .concat(view === "seen" ? [[`<i class="disc dup">?</i>`, tr("Duplicate track", "Detección duplicada")]] : [])
    .map(([i, n]) => `<span>${i}${n}</span>`).join("");
  const lanes = [[colors[H], M.home.name], [colors[A], M.away.name], [colors[D], tr("Dead ball", "Juego detenido")], [MISS, tr("Disagree", "Difieren")]];
  if (MODE === "video") lanes.push([VIDEO, tr("In the video", "En el video")]);
  if (view === "seen") lanes.push([LOST, tr("Ball lost (what the model sees)", "Sin balón (lo que ve el modelo)")]);
  $("#lane-key").innerHTML = lanes.map(([c, n]) => `<span>${bar(c)}${n}</span>`).join("");
}

applyLang();
loadIndex().then(async () => {
  bind();
  if (typeof initVideo === "function") await initVideo();
  document.body.className = "mode-" + MODE;
  document.querySelectorAll(".mode-tabs button").forEach((b) => {
    const on = b.dataset.mode === MODE;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on));
  });
  $("#tech-view").hidden = MODE !== "tech";
  $("#player-view").hidden = MODE === "tech";
  if (MODE === "tech" && typeof drawInsights === "function") drawInsights();
  await loadMatch(MATCH);
}).catch((err) => {
  $("#title").textContent = tr("Could not load the match data", "No se pudieron cargar los datos del partido");
  console.error(err);
});
