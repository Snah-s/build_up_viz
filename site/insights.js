"use strict";
// "How it works", section 7: the model on all seven matches, from data/insights.json
// (scripts/export_insights.py). Shares app.js's globals.

let INSIGHTS = null;
const css = (name) => getComputedStyle(document.body).getPropertyValue(name).trim();

async function drawInsights() {
  if (!INSIGHTS) {
    INSIGHTS = await fetch("data/insights.json", NO_CACHE).then((r) => r.json()).catch(() => null);
    if (!INSIGHTS) return;
    shapList("#shap-alive", INSIGHTS.shap.alive);
    shapList("#shap-owner", INSIGHTS.shap.owner);
    decodeLine();
    const pick = $("#wf-at");
    pick.max = INSIGHTS.example.waterfall.phi.length - 1;
    pick.value = mostMixedMoment(INSIGHTS.example.waterfall.phi);
    pick.oninput = () => { drawDecode(); drawWaterfall(); };
    $("#decode").onclick = (ev) => {
      const r = ev.currentTarget.getBoundingClientRect(), gut = r.width < 600 ? 108 : 128;
      const i = Math.round(((ev.clientX - r.left - gut) / (r.width - gut)) * pick.max);
      if (i < 0) return;
      pick.value = Math.min(i, +pick.max);
      drawDecode();
      drawWaterfall();
    };
    confusion();
    timing();
    perMatch();
  }
  drawDecode();
  drawWaterfall();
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
  $("#confusion-line").innerHTML = `When the home team really had the ball, the model said so <b>${pctOf(rows[0][0])}</b>`
    + ` of the time and gave it to the other team <b>${pctOf(rows[0][1])}</b>. Home and away get the same treatment`
    + ` by construction; stoppages are the easiest call (<b>${pctOf(rows[2][2])}</b>).`;
}

function timing() {
  const t = INSIGHTS.errors.timing, near = t.filter(([, hi]) => hi !== null && hi <= 2).reduce((s, r) => s + r[2], 0);
  $("#timing-line").innerHTML = `<b>${pctOf(near)}</b> of the time the model is wrong, the real possession changed`
    + ` (or the ball went in or out of play) less than 2 seconds before or after. It picks the right team,`
    + ` but switches a moment early or late. Time from the nearest real change, for every wrong frame:`;
  const top = Math.max(...t.map((r) => r[2]));
  $("#timing").innerHTML = t.map(([lo, hi, v]) => `<li><span>${hi === null ? `more than ${lo} s` : `${lo}–${hi} s`}</span>`
    + `<i style="width:${(100 * v) / top}%"></i><b>${pctOf(v)}</b></li>`).join("");
}

function clockText(m, f) {
  const [h1, h2] = m.halves, second = f >= h2[0];
  const s = Math.round((f - (second ? h2[0] : h1[0])) / 25) + (second ? 45 * 60 : 0);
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

// ---------- SHAP ----------
function shapList(sel, rows) {
  const top = rows[0][1];
  $(sel).innerHTML = rows.map(([name, share]) =>
    `<li><span>${name}</span><i style="width:${(100 * share) / top}%"></i><b>${Math.round(share * 100)}%</b></li>`).join("");
}

// ---------- frames to possessions ----------
function decodeLine() {
  const sum = (k) => INSIGHTS.decoding.reduce((s, d) => s + d[k], 0).toLocaleString("en");
  const e = INSIGHTS.example, m = INSIGHTS.matches.find((x) => x.id === e.match);
  $("#decode-line").innerHTML = `Read one frame at a time, the heads would report <b>${sum("per_frame")}</b>`
    + ` possessions over the seven matches. The decoder, which knows that a possession lasts seconds and`
    + ` rarely changes hands without a touch, reports <b>${sum("decoded")}</b>; DFL counts <b>${sum("truth")}</b>.`
    + ` Below, 40 seconds of ${e.home.name} – ${e.away.name} from ${clockText(m, e.f0)}.`;
}

function drawDecode() {
  const cv = $("#decode"), e = INSIGHTS.example;
  const CURVE = 64, rows = [["Per-frame guess", e.per_frame], ["After the decoder", e.decoded], ["Truth", e.truth]];
  const fitted = fit(cv, CURVE + 14 + rows.length * (STRIP + 10) + 16);
  if (!fitted) return;
  const { ctx: g, w, h } = fitted, gut = w < 600 ? 108 : 128, pw = w - gut, n = e.frames;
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
  const xs = x((+$("#wf-at").value / (e.waterfall.phi.length - 1)) * n);   // the moment the waterfall explains
  g.fillStyle = INK;
  g.fillRect(xs - 1, 0, 2, h - 16);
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

// ---------- local SHAP waterfall ----------
// Drawn in log-odds, where SHAP values add up; the axis is labelled in probability. In probability
// space the first big step would saturate and every later family would read as "±0".
const sigmoid = (z) => 1 / (1 + Math.exp(-z));

// The default moment: the one where the families disagree most (most evidence pushing both ways).
function mostMixedMoment(phi) {
  const mixed = phi.map((p) => Math.min(...[1, -1].map((s) => p.reduce((t, v) => t + Math.max(0, s * v), 0))));
  return mixed.indexOf(Math.max(...mixed));
}

function drawWaterfall() {
  const e = INSIGHTS.example, wf = e.waterfall, i = +$("#wf-at").value, phi = wf.phi[i];
  const m = INSIGHTS.matches.find((x) => x.id === e.match);
  const home = laneColor(e.home), away = awayColor(home, e.away), short = (t) => t.name.split(" ").pop();
  $("#wf-clock").textContent = `${clockText(m, e.f0 + i * e.step)} · ${(i * e.step / 25).toFixed(1)} s into the chart`;
  const order = phi.map((v, k) => [wf.groups[k], v]).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  const rows = order.slice(0, 6);
  if (order.length > 6) rows.push([`Other ${order.length - 6} families`, order.slice(6).reduce((s, r) => s + r[1], 0)]);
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
  $("#waterfall").innerHTML = `<ol>`
    + `<li class="wf-end"><span>Start: no information</span><div class="wf-track"><i class="wf-dot" style="left:50%"></i></div><b>50/50</b></li>`
    + steps.join("")
    + `<li class="wf-end"><span>This head's estimate</span><div class="wf-track"><i class="wf-dot" style="left:${at(z)}"></i></div>`
    + `<b>${pct} ${short(p >= 0.5 ? e.home : e.away)}</b></li>`
    + `<li class="wf-axis"><span></span><div>${ticks.flatMap((t) => (t ? [tick(t, -1), tick(t, 1)] : [tick(0, 1)])).join("")}</div><span></span></li>`
    + `<li class="wf-axis wf-sides"><span></span><div><em style="left:0">← ${short(e.away)}</em><em style="left:100%">${short(e.home)} →</em></div><span></span></li>`
    + `</ol>`;
}
