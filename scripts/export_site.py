"""One DFL bench match -> site/data/<mid>.json + <mid>.bin for the possession player.

    python scripts/export_site.py J03WMX

Open data only (Sportec Open DFL, CC BY 4.0); nothing from the challenge game. The predictions are
v9 exactly as benched: out-of-fold heads (trained on the other six matches) run on degraded copy 0,
the neural owner head blended in, decoded with configs/model.json. The truth is DFL's possession
under the challenge's control rule, as scored on the bench.

Events: goals, shots, corners, cards, substitutions, VAR and kick-offs from the DFL event feed, as
[frame, kind, team, text]. DFL's EventTime runs off the tracking clock by a constant per half (-1.8 to
+1.6 s across the 7 matches), so each half is shifted by the lag that puts the ball on the passer's or
shooter's feet most often (see events()).

<mid>.seen.bin: the same for the degraded copy the predictions were made on (copy 0, seeded as in
bench.degraded_features): noisy, gappy players plus bench.N_DUP duplicate tracks, ball without height.

.bin: little-endian int16, one row per STEP frames: 32 players (x, y) then ball (x, y, z), in cm,
-32768 where missing. Labels stay at 25 fps, as runs [start, end, code] (codes H=0 A=1 D=2 X=3).
"""

import argparse
import datetime as dt
import glob
import json
import os
import re
import sys
import xml.etree.ElementTree as ET

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
from scripts.oof import oof  # noqa: E402
from src import bench  # noqa: E402
from src import possession as P  # noqa: E402

STEP = 5  # positions at 5 fps; the player interpolates
NN_OOF = os.path.join(ROOT, "external", "nn", "out", "prev", "oof_rnn.npz")  # same seeds as models/
MISSING = -32768


def pack(players, ball):
    """Rows every STEP frames: players (x, y) then ball (x, y, z), int16 cm, MISSING where NaN."""
    pos = np.concatenate([players[::STEP].reshape(-1, players.shape[1] * 2), ball[::STEP]], axis=1) * 100
    return np.where(np.isfinite(pos), np.round(pos), MISSING).astype("<i2")


def seen_copy(mid, m):
    """Degraded copy 0 of the match, rebuilt from its seed; checked against the cached features' cfg."""
    rng = np.random.default_rng(1000 * bench.match_ids().index(mid))
    cfg = bench.sample_degradation(rng)
    with np.load(os.path.join(bench.DFL_DIR, "cache", "feat_{}_0.npz".format(mid))) as z:
        assert json.loads(str(z["cfg"])) == cfg, "seed no longer matches the benched copy"
    return bench.degrade(m, cfg, rng), cfg


def runs(lab):
    cut = np.flatnonzero(lab[1:] != lab[:-1]) + 1
    return [[int(a), int(b), int(lab[a])] for a, b in zip(np.r_[0, cut], np.r_[cut, len(lab)])]


def predict(mid, cfg):
    """(truth, pred, q, r) for one bench match, as in scripts/switch_eval.py's fold, copy 0."""
    truth, q, r, period, p_alive, stats = decoder_inputs(mid, cfg)
    return truth, P.decode(q, r, period, {"p_alive": p_alive}, stats, cfg), q, r


def decoder_inputs(mid, cfg):
    """(truth, q, r, period, p_alive, stats): what the decoder gets for one bench match, copy 0."""
    mids = bench.match_ids()
    matches = {m: bench.load_match(m) for m in mids}
    lab = {m: bench.controlled_labels(matches[m]["label"], matches[m]["period"], cfg["train_control_s"])
           for m in mids}
    train = [m for m in mids if m != mid]
    p_alive = float(np.mean(np.concatenate([lab[m][::cfg["stride"]] for m in train]) != bench.D))
    stats = P.transition_stats([lab[m] for m in train], [matches[m]["period"] for m in train])
    q, r, _ = oof(mids, cfg)[mid][0]
    r = P.blend_owner(r, np.load(NN_OOF)["{}_r0".format(mid)], cfg["owner_nn"]["weight"])
    return lab[mid], q, r, matches[mid]["period"], p_alive, stats


def roster(mid, n_slots):
    """Per tracked slot (bench.parse_dfl orders them by PersonId): team, shirt number, short name."""
    raw = os.path.join(bench.DFL_DIR, "raw")
    info = ET.parse(glob.glob(os.path.join(raw, "*matchinformation*{}.xml".format(mid)))[0]).getroot()
    teams, people = {}, {}
    for t in info.iter("Team"):
        main, second = t.get("PlayerShirtMainColor"), t.get("PlayerShirtSecondaryColor")
        teams[t.get("Role")] = {"name": t.get("TeamName"), "shirt": main, "accent": second,
                                "number": t.get("PlayerShirtNumberColor")}
        for p in t.iter("Player"):
            people[p.get("PersonId")] = (int(p.get("ShirtNumber")), p.get("Shortname"),
                                         int(t.get("Role") != "home"))
    pos = glob.glob(os.path.join(raw, "*positions_raw_observed*{}.xml".format(mid)))[0]
    team_ids = {t.get("TeamId") for t in info.iter("Team")}
    tracked = set()
    with open(pos, encoding="utf-8") as handle:
        for line in handle:
            if "<FrameSet" not in line:
                continue
            attr = dict(re.findall(r'(\w+)="([^"]*)"', line))  # same filter as bench.parse_dfl
            if attr.get("GameSection") in bench.SECTIONS and attr.get("TeamId") in team_ids:
                tracked.add(attr["PersonId"])
    ids = sorted(tracked)
    assert len(ids) == n_slots, (len(ids), n_slots)
    return teams, [people[i] for i in ids], ids


def first_frames(mid):
    """{period: unix time of its first tracked frame} from the ball's FrameSet in the positions file."""
    pos = glob.glob(os.path.join(bench.DFL_DIR, "raw", "*positions_raw_observed*{}.xml".format(mid)))[0]
    out, cur = {}, None
    with open(pos, encoding="utf-8") as handle:
        for line in handle:
            if "<FrameSet" in line:
                a = dict(re.findall(r'(\w+)="([^"]*)"', line))
                cur = bench.SECTIONS.get(a.get("GameSection")) if a.get("TeamId") == "BALL" else None
            elif cur and cur not in out and "<Frame " in line:
                out[cur] = dt.datetime.fromisoformat(re.search(r' T="([^"]+)"', line).group(1)).timestamp()
                if len(out) == 2:
                    break
    return out


SHOT = {"SuccessfulShot": "Goal", "SavedShot": "Shot saved", "ShotWide": "Shot wide",
        "BlockedShot": "Shot blocked", "ShotWoodWork": "Shot off the woodwork"}
# frames around the logged time to look for the taker's touch: shots are logged 0-6 s after it,
# set pieces up to 2 s before the kick (measured on the 7 matches)
SNAP = {"goal": (-150, 38), "shot": (-150, 38), "corner": (-38, 75), "kickoff": (-38, 75)}


def events(mid, m, ids):
    """[[frame, kind, team, text]] of the events worth jumping to, on the tracking's frame base."""
    raw = os.path.join(bench.DFL_DIR, "raw")
    info = ET.parse(glob.glob(os.path.join(raw, "*matchinformation*{}.xml".format(mid)))[0]).getroot()
    side = {t.get("TeamId"): int(t.get("Role") != "home") for t in info.iter("Team")}
    name = {p.get("PersonId"): p.get("Shortname") for p in info.iter("Player")}
    with open(glob.glob(os.path.join(raw, "*events_raw*{}.xml".format(mid)))[0], encoding="utf-8") as handle:
        feed = re.findall(r'<Event ([^>]*)>(.*?)</Event>', handle.read(), re.S)
    t0 = first_frames(mid)
    start = {1: 0, 2: int((m["period"] == 1).sum())}
    n = len(m["period"])
    slot = {p: k for k, p in enumerate(ids)}

    rows = []  # (period, frame before correction, attrs of the body, first tag)
    for attrs, body in feed:
        t = dt.datetime.fromisoformat(re.search(r'EventTime="([^"]+)"', attrs).group(1)).timestamp()
        per = 1 if t < t0[2] - 60 else 2
        rows.append((per, start[per] + round((t - t0[per]) * 25), body))

    lag = {}
    for per in (1, 2):
        touch = [(f, slot[p.group(1)]) for pp, f, body in rows
                 if pp == per and re.search(r"<(Pass|Cross|ShotAtGoal)\b", body)
                 for p in [re.search(r'\bPlayer="([^"]+)"', body)] if p and p.group(1) in slot]
        f, k = np.array(touch).T
        hit = [np.nanmean(np.linalg.norm(m["ball"][g, :2] - m["players"][g, k], axis=1) < 1.5)
               for g in (np.clip(f + d, 0, n - 1) for d in range(-125, 126))]
        lag[per] = int(np.argmax(hit)) - 125
        print("  half {}: event clock shifted {:+.2f} s ({} touches, ball on the player {:.0%} -> {:.0%})"
              .format(per, lag[per] / 25, len(f), hit[125], max(hit)))

    out = []
    for per, f, body in rows:
        tag = re.match(r"\s*<(\w+)", body).group(1)
        a = dict(re.findall(r'(\w+)="([^"]*)"', body))      # only read for single-tag events
        first = lambda key: (re.search(r'\b' + key + r'="([^"]+)"', body) or [None, None])[1]
        team, who = side.get(first("Team"), -1), name.get(first("Player"), "")
        if "<ShotAtGoal" in body:
            outcome = next((v for k, v in SHOT.items() if "<" + k in body), "Shot")
            kind = "goal" if outcome == "Goal" else "shot"
            text = outcome + (" (penalty)" if tag == "Penalty" else "")
        elif tag == "CornerKick":
            kind, text = "corner", "Corner"
        elif tag == "Caution":
            kind, text = "card", a.get("CardColor", "yellow").capitalize() + " card"
        elif tag == "Substitution":
            kind, who = "sub", "{} for {}".format(name.get(a.get("PlayerIn"), "?"), name.get(a.get("PlayerOut"), "?"))
            text = "Substitution"
        elif tag == "VideoAssistantAction":
            kind, text, who = "var", "VAR check", ""
        elif tag == "GoalDisallowed":
            kind, text = "var", "Goal disallowed"
        elif tag == "KickOff":
            kind, text, who = "kickoff", "Kick-off", ""
        else:
            continue
        f = int(np.clip(f + lag[per], 0, n - 1))
        p = first("Player")
        if kind in SNAP and p in slot:
            # events are hand-logged late (shots by up to 6 s): snap to the taker's last touch in the
            # window, the last frame the ball is on his feet before it leaves them
            lo, hi = SNAP[kind]
            g = np.arange(max(0, f + lo), min(n, f + hi))
            near = g[np.linalg.norm(m["ball"][g, :2] - m["players"][g, slot[p]], axis=1) < 1.5]
            if len(near):
                f = int(near[-1])
        out.append([f, kind, team, text + (" · " + who if who else "")])
    return sorted(out)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("match", nargs="?", default="J03WMX")
    parser.add_argument("--out", default=os.path.join(ROOT, "site", "data"))
    args = parser.parse_args()
    mid = args.match

    with open(os.path.join(ROOT, "configs", "model.json")) as handle:
        cfg = json.load(handle)
    m = bench.load_match(mid)
    truth, pred, q, r = predict(mid, cfg)
    spell, macro = bench.quick_score(truth, pred, m["period"])
    teams, people, ids = roster(mid, m["players"].shape[1])
    assert [p[2] for p in people] == m["team"].tolist(), "roster slots out of order"

    info = ET.parse(glob.glob(os.path.join(bench.DFL_DIR, "raw",
                                           "*matchinformation*{}.xml".format(mid)))[0]).getroot()
    g = info.find(".//General").attrib

    pos = pack(m["players"], m["ball"])
    os.makedirs(args.out, exist_ok=True)
    pos.tofile(os.path.join(args.out, mid + ".bin"))
    seen, dcfg = seen_copy(mid, m)
    on = np.isfinite(m["players"][..., 0])                  # players on the pitch in the clean data
    pack(seen["players"], seen["ball"]).tofile(os.path.join(args.out, mid + ".seen.bin"))

    halves = [[int(np.flatnonzero(m["period"] == h)[0]), int(np.flatnonzero(m["period"] == h)[-1]) + 1]
              for h in (1, 2)]
    out = {
        "id": mid, "fps": 25, "step": STEP, "frames": int(len(truth)), "pitch": m["pitch"].tolist(),
        "competition": g["CompetitionName"], "season": g["Season"], "matchday": int(g["MatchDay"]),
        "date": g["KickoffTime"][:10], "result": g["Result"], "halves": halves,
        "home": teams["home"], "away": teams["guest"],
        "players": [{"team": int(t), "number": n, "name": s} for t, (n, s, _) in zip(m["team"], people)],
        "truth": runs(truth), "model": runs(pred),
        "q": np.round(q[::STEP] * 255).astype(int).tolist(),
        "r": np.round(r[::STEP] * 255).astype(int).tolist(),
        "events": events(mid, m, ids),
        "seen": {"slots": int(seen["players"].shape[1]),
                 "ball_missing": round(float(np.isnan(seen["ball"][:, 0]).mean()), 3),
                 "player_missing": round(float(np.isnan(seen["players"][:, :len(ids), 0])[on].mean()), 3),
                 "noise_player_m": round(dcfg["noise_player_m"], 2), "noise_ball_m": round(dcfg["noise_ball_m"], 2),
                 "dup_frac": round(dcfg["dup_frac"], 3), "phantom_frac": round(dcfg["phantom_frac"], 3)},
        "score": {"spell_f1": round(float(spell), 4), "macro_f1": round(float(macro), 4)},
    }
    with open(os.path.join(args.out, mid + ".json"), "w") as handle:
        json.dump(out, handle, separators=(",", ":"))
    index = []
    for path in sorted(glob.glob(os.path.join(args.out, "*.json"))):
        if not os.path.exists(path[:-5] + ".bin"):          # not a match: videos.json, matches.json
            continue
        with open(path) as handle:
            d = json.load(handle)
        index.append({"id": d["id"], "home": d["home"]["name"], "away": d["away"]["name"],
                      "result": d["result"], "competition": d["competition"], "date": d["date"],
                      "spell_f1": d["score"]["spell_f1"]})
    with open(os.path.join(args.out, "matches.json"), "w") as handle:
        json.dump(sorted(index, key=lambda d: d["date"], reverse=True), handle, indent=1)
    print("{}: {} frames, spellF1 {:.4f}, macroF1 {:.4f}, {} truth runs, {} model runs, bin {:.1f} MB"
          .format(mid, len(truth), spell, macro, len(out["truth"]), len(out["model"]),
                  pos.nbytes / 1e6))


if __name__ == "__main__":
    main()
