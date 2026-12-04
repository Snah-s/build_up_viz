"use strict";
// Highlights video (YouTube), synced to the tracking with hand-set marks. Shares app.js's globals.
//
// A mark {v, f} says: from video second v on, the footage is live play at match frame f, at 1:1
// speed. A mark {v, f: null} says: from v on it is a replay, studio or a graphic, so the pitch holds.
// Marks are read from data/sync/<youtube id>.json; ?sync=1 opens the editor that writes them.
// videos.json lists each match's videos in order of preference; one that YouTube refuses to play
// (blocked in the viewer's country, removed) is skipped for the next.

const SYNC = new URLSearchParams(location.search).has("sync");
let ALL_VIDEOS = {}, ytApiLoaded = false, ytReady = false, ytPendingId = null;
let yt = null, ytPlaying = false, videos = [], vi = 0, marks = [], vDur = 0;
let vClock = { raw: -1, v: 0, at: 0, rate: 1 };

async function initVideo() {
  ALL_VIDEOS = await fetch("data/videos.json", NO_CACHE).then((r) => r.json()).catch(() => ({}));
  bindVideo();
}

function ensureYouTube(videoId) {
  ytPendingId = videoId;
  if (yt && ytReady) {
    vDur = 0;
    yt.cueVideoById(videoId);
    return;
  }
  if (ytApiLoaded) return;
  ytApiLoaded = true;
  window.onYouTubeIframeAPIReady = () => {
    if (!ytPendingId) return;
    yt = new YT.Player("yt", {
      host: "https://www.youtube-nocookie.com",
      videoId: ytPendingId,
      playerVars: { rel: 0, playsinline: 1, hl: LANG },
      events: {
        onReady: () => {
          ytReady = true;
          if (ytPendingId && yt.getVideoData?.()?.video_id !== ytPendingId) yt.cueVideoById(ytPendingId);
          refreshDuration();
        },
        onStateChange,
        onError,
      },
    });
  };
  const s = document.createElement("script");
  s.src = "https://www.youtube.com/iframe_api";
  document.head.append(s);
}

async function syncVideoMatch() {
  pauseVideo();
  if (MODE !== "video") {
    $("#video").hidden = true;
    $("#sync").hidden = true;
    videoRuns = [];
    return;
  }
  videos = [...(ALL_VIDEOS[MATCH] || [])];
  vi = 0;
  vDur = 0;
  const forced = new URLSearchParams(location.search).get("video");
  if (forced) videos.sort((a, b) => (b.youtube === forced) - (a.youtube === forced));
  if (!videos.length) {
    $("#video").hidden = true;
    $("#sync").hidden = true;
    videoRuns = [];
    return;
  }
  $("#video").hidden = false;
  $("#sync").hidden = !SYNC;
  await loadMarks();
  ensureYouTube(videos[vi].youtube);
  draw();
}

// ---------- marks ----------
async function loadMarks() {
  const id = videos[vi].youtube;
  const local = SYNC && localStorage.getItem("sync:" + id);
  const data = local ? JSON.parse(local)
    : await fetch(`data/sync/${id}.json`, NO_CACHE).then((r) => (r.ok ? r.json() : { marks: [] })).catch(() => ({ marks: [] }));
  setMarks(data.marks, false);
}

function setMarks(list, save = true) {
  marks = [...list].sort((a, b) => a.v - b.v);
  videoRuns = spans().map(([, f0, f1]) => [Math.round(f0), Math.round(f1), 0]);
  if (SYNC && save) localStorage.setItem("sync:" + videos[vi].youtube, json());
  if (SYNC) renderMarks();
  layoutTimelines();
  draw();
}

// [mark, first frame, end frame] of every live stretch; the last one runs to the end of the video.
function spans() {
  const out = [];
  marks.forEach((m, i) => {
    if (m.f === null) return;
    const end = i + 1 < marks.length ? marks[i + 1].v : Math.max(vDur, m.v);
    out.push([m, m.f, m.f + (end - m.v) * M.fps]);
  });
  return out;
}

function frameAtVideo(v) {
  let m = null;
  for (const k of marks) { if (k.v <= v) m = k; else break; }
  return m && m.f !== null ? m.f + (v - m.v) * M.fps : null;
}

function videoAtFrame(f) {
  const hit = spans().find(([, f0, f1]) => f >= f0 && f < f1);
  return hit ? hit[0].v + (f - hit[1]) / M.fps : null;
}

const json = () => JSON.stringify({ youtube: videos[vi].youtube, match: MATCH, marks }, null, 1);

// ---------- player ----------
function refreshDuration() {
  if (!yt || !ytReady) return;
  const d = yt.getDuration();
  if (d && d !== vDur) { vDur = d; setMarks(marks, false); }
}

function onStateChange(e) {
  refreshDuration();
  ytPlaying = e.data === YT.PlayerState.PLAYING;
  if (ytPlaying) {
    if (playing) setPlaying(false);
    vClock.raw = -1;
    requestAnimationFrame(follow);
  } else if (e.data === YT.PlayerState.PAUSED) {
    const f = frameAtVideo(yt.getCurrentTime());
    if (f !== null && !SYNC) seek(f);      // in the editor the pitch is positioned by hand
  }
  draw();
}

async function onError() {
  vi += 1;
  if (vi < videos.length) {
    await loadMarks();
    yt.cueVideoById(videos[vi].youtube);
  } else {
    setMarks([], false);                   // no Video lane for footage nobody here can watch
    $("#yt").replaceWith(Object.assign(document.createElement("div"), { id: "yt", className: "yt-off" }));
    draw();
  }
}

// The API reports the playhead a few times a second; between reports the clock is extrapolated so
// the pitch moves smoothly.
function videoNow(now = performance.now()) {
  const raw = yt.getCurrentTime();
  if (raw !== vClock.raw) vClock = { raw, v: raw, at: now, rate: yt.getPlaybackRate() };
  return vClock.v + ((now - vClock.at) / 1000) * vClock.rate;
}

function follow(now) {
  if (!ytPlaying) return;
  const f = frameAtVideo(videoNow(now));
  if (f !== null) t = Math.max(0, Math.min(M.frames - 1, f));
  draw();
  requestAnimationFrame(follow);
}

function pauseVideo() {
  if (yt && ytPlaying && ytReady) yt.pauseVideo();
  ytPlaying = false;
}

function drawVideo() {
  if (MODE !== "video" || !videos.length) return;
  let text, canWatch = false;
  if (vi >= videos.length) text = tr("The highlights video is not available in your country.", "El video de resúmenes no está disponible en tu país.");
  else if (!marks.length) text = SYNC ? "No marks yet: use the sync panel below." : tr("This video is not synced with the tracking yet.", "Este video aún no está sincronizado con el tracking.");
  else if (ytPlaying) text = frameAtVideo(vClock.v) === null ? tr("Replay or studio: the pitch holds.", "Repetición o estudio: el campo se queda quieto.")
    : tr("Live play: the pitch follows the video.", "Juego en vivo: el campo sigue al video.");
  else {
    canWatch = videoAtFrame(t) !== null;
    text = canWatch ? tr("This moment is in the video.", "Este momento está en el video.")
      : tr("Play the video, or pick a moment in the Video lane.", "Reproduce el video o elige un momento en la línea Video.");
  }
  const src = vi < videos.length ? `${videos[vi].channel} ${tr("on YouTube", "en YouTube")}. ` : "";
  const note = $("#video-note");
  if (note.textContent !== src + text) note.textContent = src + text;
  $("#video-watch").hidden = !canWatch || !yt;
}

// ---------- sync editor (?sync=1) ----------
function addMark(live) {
  if (!yt || !ytReady) return;
  const v = Math.round(yt.getCurrentTime() * 100) / 100;
  setMarks([...marks.filter((m) => Math.abs(m.v - v) > 0.05), { v, f: live ? Math.round(t) : null }]);
}

const fmtV = (v) => `${Math.floor(v / 60)}:${(v % 60).toFixed(1).padStart(4, "0")}`;

function renderMarks() {
  $("#marks").innerHTML = marks.map((m, i) => {
    const what = m.f === null ? "<i>not live</i>" : `match ${clockOf(m.f).text} (${clockOf(m.f).second ? "2nd" : "1st"} half)`;
    return `<li><button data-go="${i}">video ${fmtV(m.v)}</button> → ${what} <button data-del="${i}" aria-label="Delete">✕</button></li>`;
  }).join("");
  $("#marks-count").textContent = `${marks.length} marks`;
  renderEvents();
}

const EVENT_ICON = { goal: "⚽", shot: "◎", corner: "⚑", card: "▮", sub: "⇄", var: "▣", kickoff: "●" };

// DFL events (export_site.py), each with where it falls in the video under the current marks.
function renderEvents() {
  $("#events").innerHTML = (M.events || []).map(([f, kind, team, text], i) => {
    const v = videoAtFrame(f), c = clockOf(f);
    const color = kind === "card" ? (text.startsWith("Red") ? "#c8102e" : "#f2c200") : colors[team] ?? "var(--muted)";
    return `<li class="ev-${kind}"><button data-ev="${i}">${c.text}</button>`
      + `<i style="color:${color}">${EVENT_ICON[kind]}</i> ${text}`
      + (v === null ? "" : ` <span class="in-video">video ${fmtV(v)}</span>`) + "</li>";
  }).join("");
}

function goToClock() {
  const [mm, ss = "0"] = $("#sync-clock").value.trim().split(":");
  const s = 60 * +mm + +ss;
  if (!Number.isFinite(s)) return;
  const [h1, h2] = M.halves;
  seek($("#sync-half").value === "1" ? h1[0] + s * M.fps : h2[0] + (s - 45 * 60) * M.fps);
}

// Big video: the video takes the stage, the pitch and the panel go to a slim side column. Kept across reloads.
function setVideoBig(on, scroll = true) {
  document.documentElement.classList.toggle("video-big", on);
  localStorage.setItem("videoBig", on ? "1" : "");
  $("#video-big").classList.toggle("on", on);
  $("#video-big").setAttribute("aria-pressed", String(on));
  if (M && MODE !== "tech") { layoutPitch(); layoutTimelines(); draw(); }
  if (on && scroll) $(".stage").scrollIntoView({ block: "start" });
}

function bindVideo() {
  $("#video-big").onclick = () => setVideoBig(!document.documentElement.classList.contains("video-big"));
  setVideoBig(localStorage.getItem("videoBig") === "1", false);
  $("#video-watch").onclick = () => { if (yt && ytReady) { yt.seekTo(videoAtFrame(t), true); yt.playVideo(); } };
  if (!SYNC) return;
  $("#mark-live").onclick = () => addMark(true);
  $("#mark-off").onclick = () => addMark(false);
  $("#sync-go").onclick = goToClock;
  $("#sync-clock").addEventListener("keydown", (e) => { if (e.key === "Enter") goToClock(); });
  $("#sync-copy").onclick = () => navigator.clipboard.writeText(json());
  $("#sync-download").onclick = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([json()], { type: "application/json" }));
    a.download = videos[vi].youtube + ".json";
    a.click();
  };
  $("#sync-clear").onclick = () => {
    if (!confirm("Discard the marks edited in this browser and reload the saved file?")) return;
    localStorage.removeItem("sync:" + videos[vi].youtube);
    loadMarks();
  };
  $("#events").onclick = (e) => {
    const i = e.target.closest("[data-ev]")?.dataset.ev;
    if (i === undefined) return;
    const f = M.events[+i][0], v = videoAtFrame(f);
    seek(f);
    if (v !== null && yt && ytReady) { yt.seekTo(v, true); yt.pauseVideo(); }
  };
  $("#marks").onclick = (e) => {
    const go = e.target.dataset.go, del = e.target.dataset.del;
    if (go !== undefined) {
      const m = marks[+go];
      if (yt && ytReady) yt.seekTo(m.v, true);
      if (m.f !== null) seek(m.f);
    } else if (del !== undefined) setMarks(marks.filter((_, i) => i !== +del));
  };
  document.addEventListener("keydown", (e) => {
    if (MODE !== "video") return;
    if (["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;
    const step = e.shiftKey ? M.fps : M.step;          // 1 s or 0.2 s
    if (e.key === "l" || e.key === "L") addMark(true);
    else if (e.key === "n" || e.key === "N") addMark(false);
    else if (e.key === "," || e.key === "<") seek(t - step);
    else if (e.key === "." || e.key === ">") seek(t + step);
  });
}
