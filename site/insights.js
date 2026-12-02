"use strict";
// "How it works", section 7: the model on all seven matches, from data/insights.json
// (scripts/export_insights.py). Shares app.js's globals.

let INSIGHTS = null;
let NN = null;               // data/insights_nn.json (scripts/export_nn_insights.py), optional
let wfAt = 0;                // the moment the network's explanation shows: 5 fps step of the 40 s example
const gutter = (w) => (w < 600 ? 108 : 128);
const css = (name) => getComputedStyle(document.body).getPropertyValue(name).trim();

async function drawInsights() {
  if (!INSIGHTS) {
    INSIGHTS = await fetch("data/insights.json", NO_CACHE).then((r) => r.json()).catch(() => null);
    if (!INSIGHTS) return;
    NN = await fetch("data/insights_nn.json", NO_CACHE).then((r) => r.json()).catch(() => null);
    confusion();
    timing();
    struggles();
    perMatch();
    rules();
    decodeLine();
    whatif();
    if (NN) { $("#nn").hidden = false; momentPicker(); }
  }
  drawDecode();
  drawNN();
}

// Drag or click on the decoding chart (or arrow keys on it) to pick the moment; redraws once per frame.
function momentPicker() {
  const cv = $("#decode"), last = NN.local.phi.length - 1;
  wfAt = mostMixedMoment(NN.local.phi);
  cv.setAttribute("aria-valuemax", last);
  let queued = false;
  const set = (i) => {
    wfAt = Math.max(0, Math.min(last, i));
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; drawDecode(); drawNN(); });
  };
  const at = (ev) => {
    const r = cv.getBoundingClientRect(), gut = gutter(r.width);
    return Math.round(((ev.clientX - r.left - gut) / (r.width - gut)) * last);
  };
  cv.onpointerdown = (ev) => {
    if (at(ev) < 0) return;                    // the label column
    cv.setPointerCapture(ev.pointerId);
    set(at(ev));
  };
  cv.onpointermove = (ev) => { if (cv.hasPointerCapture(ev.pointerId)) set(at(ev)); };
  cv.onkeydown = (ev) => {
    const d = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }[ev.key];
    if (!d) return;
    ev.preventDefault();
    set(Number.isFinite(d) ? wfAt + d * (ev.shiftKey ? 25 : 1) : d < 0 ? 0 : last);
  };
}

// ---------- errors ----------
const STRIP = 12;            // height of a label strip in the decoding example
const KINDS = ["Home team has it", "Away team has it", "Ball out of play"];
const pctOf = (x) => `${Math.round(100 * x)}%`;

// Rows: truth, normalised so each row sums to 100%; the diagonal is what it gets right.
function confusion() {
  const c = INSIGHTS.errors.confusion, rows = c.map((r) => r.map((v) => v / r.reduce((a, b) => a + b, 0)));
  const cell = (v, right) => `<td class="${right ? "right" : "wrong"}" style="--v:${v}">${pctOf(v)}</td>`;
  $("#confusion").innerHTML = `<thead><tr><th>Really</th>${KINDS.map((k) => `<th>Model: ${k.toLowerCase()}</th>`).join("")}</tr></thead>`
    + `<tbody>${rows.map((r, i) => `<tr><th>${KINDS[i]}</th>${r.map((v, j) => cell(v, i === j)).join("")}</tr>`).join("")}</tbody>`;
  const diag = rows.map((r, i) => r[i]);
  $("#confusion-line").innerHTML = `It gets each case right <b>${pctOf(Math.min(...diag))}–${pctOf(Math.max(...diag))}</b>`
    + ` of the time; home and away are treated the same.`;
}

function timing() {
  const t = INSIGHTS.errors.timing, near = t.filter(([, hi]) => hi !== null && hi <= 2).reduce((s, r) => s + r[2], 0);
  $("#timing-line").innerHTML = `<b>${pctOf(near)}</b> of its errors fall less than 2 s from a real change:`
    + ` the right team, a moment early or late.`;
  const top = Math.max(...t.map((r) => r[2]));
  $("#timing").innerHTML = t.map(([lo, hi, v]) => `<li><span>${hi === null ? `more than ${lo} s` : `${lo}–${hi} s`}</span>`
    + `<i style="width:${(100 * v) / top}%"></i><b>${pctOf(v)}</b></li>`).join("");
}

// ---------- where it struggles ----------
const SITUATIONS = {
  air: "Balls in the air (above 2 m)",
  duel: "Duels: both teams within 3 m of the ball",
  lost: "Tracking lost the ball for over 2 s",
  restart: "Within 5 s of a restart",
  clear: "None of these (calm play)",
};

function struggles() {
  const t = INSIGHTS.struggles;
  const rows = Object.keys(SITUATIONS).map((k) => t.situations.find((r) => r[0] === k)), worst = Math.max(...rows.map((r) => r[2]));
  $("#trust-situ").innerHTML = rows.map(([k, share, err]) => `<li><span>${SITUATIONS[k]} <small class="muted">(${pctOf(share)})</small></span>`
    + `<i style="width:${(100 * err) / worst}%"></i><b>${pctOf(err)}</b></li>`).join("");
  const by = Object.fromEntries(rows.map(([k, , err]) => [k, err]));
  const hard = ["air", "duel", "lost", "restart"].sort((a, b) => by[b] - by[a]);
  const lc = (k) => SITUATIONS[k].split(/[:(]/)[0].trim().toLowerCase();
  const lost = rows.find((r) => r[0] === "lost");
  $("#situ-line").innerHTML = `Wrong <b>${pctOf(t.overall)}</b> of the time overall, <b>${pctOf(by.clear)}</b> in calm play.`
    + ` Hardest: ${lc(hard[0])} and ${lc(hard[1])}. Almost half of all errors`
    + ` (<b>${pctOf((lost[1] * lost[2]) / t.overall)}</b>) come while the tracking has lost the ball.`;
}

// ---------- neural network ----------
function nnTeams() {
  const e = INSIGHTS.example, home = laneColor(e.home);
  return { e, home, away: awayColor(home, e.away), short: (t) => t.name.split(" ").pop() };
}

// The moment's input as the network gets it, with each player's group halo, plus the Shapley waterfall.
const NN_RANKS = [[0, 1], [1, 2], [2, 5], [5, 14]];

function drawNN() {
  if (!NN) return;
  const { e, home, away, short } = nnTeams(), i = wfAt, phi = NN.local.phi[i], G = NN.groups.length;
  const m = INSIGHTS.matches.find((x) => x.id === e.match);
  const when = `${clockText(m, e.f0 + i * e.step)} · ${(i * e.step / 25).toFixed(1)} s into the chart`;
  $("#wf-clock").textContent = when;
  $("#decode").setAttribute("aria-valuenow", i);
  $("#decode").setAttribute("aria-valuetext", when);
  const named = phi.map((v, k) => [`${short(k < G ? e.home : e.away)}: ${NN.groups[k % G].toLowerCase()}`, v]);
  $("#nn-waterfall").innerHTML = waterfallHTML(named, "Start: only the ball", "The network's estimate", 8, "groups");

  // shortcut: pitch size not exported; every Sportec open-data pitch is 105 x 68 m
  const cv = $("#nn-pitch"), [L, W] = [105, 68], pad = 3;
  cv._ratio = (W + 2 * pad) / (L + 2 * pad);
  const f = fit(cv);
  if (!f) return;
  const k = f.w / (L + 2 * pad), geo = { w: f.w, h: f.h, k, x: (x) => (x + pad) * k, y: (y) => (W - y + pad) * k };
  drawLines(f.ctx, L, W, geo);
  const g = f.ctx, pl = NN.local.players[i], top = Math.max(...phi.map(Math.abs), 0.5);
  const rank = (j) => NN_RANKS.findIndex(([lo, hi]) => j >= lo && j < hi);
  const r = Math.max(5, 0.9 * k);
  for (let t = 0; t < 2; t++) {
    for (let j = 0; j < 14; j++) {
      const x = pl[(t * 14 + j) * 2], y = pl[(t * 14 + j) * 2 + 1];
      if (x < 0) continue;
      const v = phi[t * G + rank(j)], cx = geo.x(x / 10), cy = geo.y(y / 10);
      g.beginPath(); g.arc(cx, cy, r + 2 + 7 * Math.abs(v) / top, 0, 2 * Math.PI);
      g.fillStyle = v >= 0 ? home : away;
      g.globalAlpha = 0.15 + 0.55 * Math.abs(v) / top; g.fill(); g.globalAlpha = 1;
      g.beginPath(); g.arc(cx, cy, r, 0, 2 * Math.PI);
      g.fillStyle = t ? away : home; g.fill();
      g.lineWidth = 1.2; g.strokeStyle = "#fff"; g.stroke();
      if (j < 2) {
        g.fillStyle = "#fff"; g.font = `700 ${Math.round(r)}px system-ui, sans-serif`;
        g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(j + 1, cx, cy + 0.5);
      }
    }
  }
  const [bx, by, seen] = NN.local.ball[i], cx = geo.x(bx / 10), cy = geo.y(by / 10);
  g.beginPath(); g.arc(cx, cy, Math.max(3.5, 0.45 * k), 0, 2 * Math.PI);
  g.lineWidth = 1.5; g.strokeStyle = INK;
  if (seen) { g.fillStyle = "#ffd23f"; g.fill(); } else g.setLineDash([2, 2]);
  g.stroke(); g.setLineDash([]);
  const disc = (c) => `<i class="bar" style="background:${c}"></i>`;
  $("#nn-key").innerHTML = [[home, e.home.name], [away, e.away.name]].map(([c, t]) => `<span>${disc(c)}${t}</span>`).join("")
    + `<span>1, 2 = nearest players of each team</span><span>Ball: yellow if tracked now, dashed where last seen</span>`;
}


// ---------- surrogate rules ----------
function rules() {
  const r = INSIGHTS.surrogate, [other, mine] = r.branches;
  const leaf = (title, [share]) => `<div class="card"><b>${title}</b><p class="muted">${pctOf(share)} of the time</p></div>`;
  $("#rules").innerHTML = `<li><b>Team A</b> is the team that touched the ball more in the last 5 seconds.</li>`
    + `<li>Is team A <b>more compact</b> than the other team, and not clearly ahead in touches?`
    + `<div class="two-col">${leaf("Yes → the other team has it", other)}${leaf("No → team A has it", mine)}</div></li>`;
  const pm = r.per_match;
  $("#rules-line").innerHTML = `These two rules give the model's answer <b>${pctOf(r.fidelity)}</b> of the time. Most of it is`
    + ` "who has been touching the ball"; the rest is team shape: the team with the ball spreads out.`;
  $("#rules-how").innerHTML = `A depth-2 tree fitted to the model's answers (not to the truth) while the ball is in play,`
    + ` written from the side of team A (if neither team touched it in the last 5 s, team A touches it next) so both`
    + ` teams get the same treatment. "More compact": its players spread over at least ${pctOf(r.area_less)} less area;`
    + ` "clearly ahead": more than about ${Math.round(r.lead_touches)} touches. Agreement measured on matches the tree`
    + ` was not fitted on: ${pctOf(Math.min(...pm))}–${pctOf(Math.max(...pm))} per match; rule 1 alone, ${pctOf(r.touch_only)}.`
    + ` In the "Yes" case the model agrees only ${pctOf(other[1])} of the time. Against the truth: rules`
    + ` ${pctOf(r.truth.rules)}, model ${pctOf(r.truth.model)}.`;
}

function clockText(m, f) {
  const [h1, h2] = m.halves, second = f >= h2[0];
  const s = Math.floor((f - (second ? h2[0] : h1[0])) / 25) + (second ? 45 * 60 : 0);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function perMatch() {
  $("#per-match").innerHTML = `<thead><tr><th>Match</th><th>Agrees</th><th>spellF1</th><th>Longest error</th></tr></thead><tbody>`
    + INSIGHTS.matches.map((m, i) => `<tr><td>${m.home} ${m.result.replace(":", "–")} ${m.away}</td>`
      + `<td>${pctOf(m.agree)}</td><td>${m.spell_f1.toFixed(2)}</td>`
      + `<td><button data-i="${i}">▶ ${Math.round((m.longest[1] - m.longest[0]) / 25)} s at ${clockText(m, m.longest[0])}</button></td></tr>`).join("")
    + "</tbody>";
  $("#per-match").onclick = async (e) => {
    const m = INSIGHTS.matches[e.target.closest("[data-i]")?.dataset.i];
    if (!m) return;
    await loadMatch(m.id);
    await setMode("tracking");
    seek(m.longest[0] - 3 * 25);               // a few seconds of build-up
    window.scrollTo(0, 0);
  };
}

// ---------- frames to possessions ----------
function decodeLine() {
  const sum = (k) => INSIGHTS.decoding.reduce((s, d) => s + d[k], 0).toLocaleString("en");
  const e = INSIGHTS.example, m = INSIGHTS.matches.find((x) => x.id === e.match);
  $("#decode-line").innerHTML = `Read frame by frame, the model would see <b>${sum("per_frame")}</b> possessions.`
    + ` The decoder, which knows a possession lasts seconds, makes <b>${sum("decoded")}</b> (DFL: ${sum("truth")}).`
    + ` Below, 40 seconds of ${e.home.name} – ${e.away.name}.`;
}

function drawDecode() {
  const cv = $("#decode"), e = INSIGHTS.example;
  const CURVE = 64, rows = [["Per-frame guess", e.per_frame], ["After the decoder", whatifCell()[3]], ["Truth", e.truth]];
  const fitted = fit(cv, CURVE + 14 + rows.length * (STRIP + 10) + 16);
  if (!fitted) return;
  const { ctx: g, w, h } = fitted, gut = gutter(w), pw = w - gut, n = e.frames;
  const home = laneColor(e.home), away = awayColor(home, e.away), dead = css("--dead");
  const col = { [H]: home, [A]: away, [D]: dead };
  const x = (f) => gut + (f / n) * pw;
  g.font = "11px system-ui, sans-serif";
  g.textBaseline = "middle";
  g.textAlign = "left";

  // per-frame estimate of who has it, around 50%; grey where the other head says the ball is dead
  const mid = CURVE / 2, sx = n / e.r.length;
  e.q.forEach((q, i) => {
    if (q < 128) { g.fillStyle = "rgba(28,29,31,0.08)"; g.fillRect(x(i * sx), 0, (pw / n) * sx + 0.5, CURVE); }
  });
  e.r.forEach((r, i) => {
    const v = r / 255 - 0.5;
    g.fillStyle = v >= 0 ? home : away;
    g.fillRect(x(i * sx), mid - v * CURVE, (pw / n) * sx + 0.5, v * CURVE);
  });
  g.fillStyle = INK;
  g.fillRect(gut, mid, pw, 1);
  g.fillStyle = "#6b6c68";
  g.fillText("Who has it?", 0, mid - 7);
  g.fillText("per-frame estimate", 0, mid + 8);

  rows.forEach(([label, runs], i) => {
    const y = CURVE + 14 + i * (STRIP + 10);
    g.fillStyle = INK;
    g.fillText(label, 0, y + STRIP / 2);
    for (const [a, b, c] of runs) {
      g.fillStyle = col[c] ?? "#fff";
      g.fillRect(x(a), y, x(b) - x(a), STRIP);
    }
  });
  if (NN) {
    const xs = x((wfAt / (NN.local.phi.length - 1)) * n);    // the moment explained below
    g.fillStyle = INK;
    g.fillRect(xs - 1, 0, 2, h - 16);
    g.beginPath();                                            // knob: the cursor can be dragged
    g.arc(xs, 6, 6, 0, 2 * Math.PI);
    g.fill();
  }
  g.fillStyle = "#6b6c68";
  g.font = `11px ${MONO}`;
  g.textBaseline = "bottom";
  for (let s = 0, every = pw < 400 ? 10 : 5; s <= n / 25; s += every) {
    g.textAlign = s === 0 ? "left" : s >= n / 25 ? "right" : "center";
    g.fillText(`${s} s`, x(s * 25), h);
  }
  const bar = (c) => `<i class="bar" style="background:${c}"></i>`;
  const keys = [[home, e.home.name], [away, e.away.name], [dead, "Dead ball"]];
  if (e.q.some((q) => q < 128)) keys.push(["rgba(28,29,31,0.15)", "Grey band: the other head thinks the ball is dead"]);
  $("#decode-key").innerHTML = keys.map(([c, t]) => `<span>${bar(c)}${t}</span>`).join("");
}

// ---------- decoder what-if ----------
const WI = ["live", "dead", "gamma"];

function whatif() {
  const w = INSIGHTS.whatif, axes = Object.values(w.axes);
  const fmt = [(f) => `${(f / 25).toFixed(1)} s`, (f) => `${(f / 25).toFixed(1)} s`, (g) => (g ? `+${g}` : "none")];
  const reset = () => WI.forEach((k, a) => { $(`#wi-${k}`).value = axes[a].indexOf(w.shipped[a]); });
  WI.forEach((k, a) => {
    $(`#wi-${k}`).oninput = () => {
      $(`#wi-${k}-v`).textContent = fmt[a](axes[a][+$(`#wi-${k}`).value]);
      drawDecode();
      whatifLine();
    };
  });
  $("#wi-reset").onclick = () => { reset(); WI.forEach((k) => $(`#wi-${k}`).oninput()); };
  reset();
  WI.forEach((k, a) => { $(`#wi-${k}-v`).textContent = fmt[a](axes[a][+$(`#wi-${k}`).value]); });
  whatifLine();
}

// The grid point the sliders pick (or the shipped one): [spellF1, possessions, agreement, example runs].
function whatifCell(shipped = false) {
  const w = INSIGHTS.whatif, axes = Object.values(w.axes);
  const i = WI.map((k, a) => (shipped ? axes[a].indexOf(w.shipped[a]) : +$(`#wi-${k}`).value));
  return w.grid[(i[0] * axes[1].length + i[1]) * axes[2].length + i[2]];
}

function whatifLine() {
  const w = INSIGHTS.whatif, cell = whatifCell(), base = whatifCell(true);
  const truth = INSIGHTS.decoding.reduce((t, d) => t + d.truth, 0);
  const gain = Math.max(...w.grid.map((c) => c[0])) - base[0];
  const diff = (v, b, digits, unit = "") => {
    const d = v - b;
    return Math.abs(d) < 0.5 * 10 ** -digits ? "same as shipped"
      : `${d > 0 ? "+" : "−"}${Math.abs(d).toFixed(digits)}${unit} vs shipped`;
  };
  $("#whatif-line").innerHTML = `All seven matches: spellF1 <b>${cell[0].toFixed(3)}</b> (${diff(cell[0], base[0], 3)}),`
    + ` <b>${cell[1].toLocaleString("en")}</b> possessions (DFL: ${truth.toLocaleString("en")}).`
    + `${gain < 0.0005 ? " No combination scores higher than the shipped one." : ""}`;
}

// ---------- waterfall ----------
// Drawn in log-odds, where SHAP values add up; the axis is labelled in probability. In probability
// space the first big step would saturate and every later family would read as "±0".
const sigmoid = (z) => 1 / (1 + Math.exp(-z));

// The default moment: the one where the groups disagree most (most evidence pushing both ways).
function mostMixedMoment(phi) {
  const mixed = phi.map((p) => Math.min(...[1, -1].map((s) => p.reduce((t, v) => t + Math.max(0, s * v), 0))));
  return mixed.indexOf(Math.max(...mixed));
}

// A SHAP waterfall in log-odds from 50/50, bars in the colour of the team each step pushes toward.
function waterfallHTML(named, start, end, keep, otherWord) {
  const e = INSIGHTS.example;
  const home = laneColor(e.home), away = awayColor(home, e.away), short = (t) => t.name.split(" ").pop();
  const order = [...named].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  const rows = order.slice(0, keep);
  if (order.length > keep) rows.push([`Other ${order.length - keep} ${otherWord}`, order.slice(keep).reduce((s, r) => s + r[1], 0)]);
  let z = 0, zmax = 3;
  const cum = rows.map(([, v]) => (z += v));
  for (const c of cum) zmax = Math.max(zmax, Math.abs(c));
  zmax = Math.ceil(zmax);
  const at = (v) => `${(50 + (50 * v) / zmax).toFixed(2)}%`;
  let prev = 0;
  const steps = rows.map(([name, v], k) => {
    const z0 = prev, z1 = (prev = cum[k]);
    const val = Math.abs(v) < 0.05 ? "±0" : `${v > 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}`;
    return `<li><span>${name}</span><div class="wf-track"><i style="left:${at(Math.min(z0, z1))};`
      + `width:calc(${at(Math.abs(z1 - z0))} - 50%);background:${v >= 0 ? home : away}"></i></div>`
      + `<b>${val}${val === "±0" ? "" : ` <small>→ ${short(v >= 0 ? e.home : e.away)}</small>`}</b></li>`;
  });
  const p = sigmoid(z), share = Math.max(p, 1 - p);
  const pct = share > 0.995 ? ">99%" : `${Math.round(100 * share)}%`;
  const ticks = [0.5, 0.73, 0.88, 0.95, 0.98, 0.99, 0.997].map((q) => Math.log(q / (1 - q))).filter((t) => t <= zmax + 1e-9);
  const tick = (t, side) => `<em class="${t && t < 1.9 ? "minor" : ""}" style="left:${at(side * t)}">${Math.round(100 * sigmoid(t))}%</em>`;
  return `<ol>`
    + `<li class="wf-end"><span>${start}</span><div class="wf-track"><i class="wf-dot" style="left:50%"></i></div><b>50/50</b></li>`
    + steps.join("")
    + `<li class="wf-end"><span>${end}</span><div class="wf-track"><i class="wf-dot" style="left:${at(z)}"></i></div>`
    + `<b>${pct} ${short(p >= 0.5 ? e.home : e.away)}</b></li>`
    + `<li class="wf-axis"><span></span><div>${ticks.flatMap((t) => (t ? [tick(t, -1), tick(t, 1)] : [tick(0, 1)])).join("")}</div><span></span></li>`
    + `<li class="wf-axis wf-sides"><span></span><div><em style="left:0">← ${short(e.away)}</em><em style="left:100%">${short(e.home)} →</em></div><span></span></li>`
    + `</ol>`;
}
