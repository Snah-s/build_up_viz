"""Data for the site's "How it works" page -> site/data/insights.json.

    python scripts/export_insights.py

matches   per bench match: agreement, spellF1 and its longest disagreement (from the exported
          site/data/<mid>.json, so it matches what the player shows)
errors    all seven together: confusion matrix truth x model (H, A, D), and how far each disagreeing
          frame is from the nearest real change (possession switch or ball in/out of play)
decoding  per match, possessions read frame by frame from the heads (q < 0.5 -> dead, else r >= 0.5
          -> home) versus after the sequence decoder versus the truth; plus one 40 s example
shap      mean |SHAP| of the two gradient-boosted heads as shipped (trained on all 7 matches),
          summed over groups of related features, on 600 random frames per match (degraded copy 0)
waterfall per frame of the example (5 fps), the owner head's SHAP values per feature group, from the
          out-of-fold head that never saw that match: (phi(x) - phi(x swapped)) / 2 in log-odds, so the
          start is exactly 50% and the end is sigma of the team-symmetric log-odds

Open DFL data only; nothing from the challenge game.
"""

import json
import os
import sys

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
from src import bench  # noqa: E402
from src import features as F  # noqa: E402
from src import possession as P  # noqa: E402
from src import tagging as T  # noqa: E402

DATA = os.path.join(ROOT, "site", "data")
H, A, D, X = 0, 1, 2, 3
EXAMPLE_S = 40

GROUPS = {
    "Touches: when, and by which team": ["ttouch_since", "ttouch_until", "tteam_last", "tteam_next",
                                         "tteam_past125", "tteam_fut125", "tteam_r250"],
    "Ball speed and kicks": ["bspeed", "bspeed_r12", "btouch", "btouch_r12", "vrel", "vrel_r12"],
    "Ball last or next seen off the pitch": ["out_last", "out_next", "center_last", "corner_last"],
    "How fast the players run": ["pspeed", "pspeed_r25", "pspeed_r100", "pspeed_r250", "pmax_r25",
                                 "vdiff_r25"],
    "Set-piece shapes (throw-in, corner, goal kick, kick-off)": [
        "touch_min", "touch_min_r25", "corner_min", "corner_min_r25", "center_min", "gk_cfg_r25",
        "throw_team_r25", "corner_team_r25", "gk_team_r25"],
    "Which team is closest to the ball": ["dd", "dd_r12", "dd_r50", "dd_r125", "dd_r250", "dd_last",
                                          "dd_next", "dd_past125", "dd_fut125", "ddl_now", "ddn_now",
                                          "abs_dd_last", "dmin", "dmin_r25", "n10", "n3", "duel3"],
    "Team shape and territory": ["own", "own_r25", "abs_terr", "terr", "cent", "cent_r50",
                                 "cent_r250", "spread"],
    "Pitch control": ["pc_ball", "pc_ball_r12", "pc_last", "pc_next", "pc_last_r125", "pc_last_r250",
                      "pc_past125", "pc_fut125", "inf_last"],
    "Is the ball being tracked": ["seen", "since_s", "until_s", "seen_r125", "ntrack"],
    "Restart tags (Smart Tagging)": list(T.TAG_SYM) + list(T.TAG_ANTI),
}


def expand(runs, n):
    out = np.full(n, X, np.int8)
    for a, b, c in runs:
        out[a:b] = c
    return out


def runs(lab):
    cut = np.flatnonzero(lab[1:] != lab[:-1]) + 1
    return [[int(a), int(b), int(lab[a])] for a, b in zip(np.r_[0, cut], np.r_[cut, len(lab)])]


def possessions(lab):
    return sum(1 for _, _, c in runs(lab) if c in (H, A))


def per_frame(d):
    """The heads read on their own, one frame at a time (5 fps, as exported)."""
    q, r = np.array(d["q"]) / 255, np.array(d["r"]) / 255
    return np.where(q < 0.5, D, np.where(r >= 0.5, H, A)).astype(np.int8)


def from_site():
    matches, decoding, best = [], [], None
    confusion, gaps = np.zeros((3, 3), np.int64), []
    for mid in bench.match_ids():
        with open(os.path.join(DATA, mid + ".json")) as handle:
            d = json.load(handle)
        n, step = d["frames"], d["step"]
        truth, model = expand(d["truth"], n), expand(d["model"], n)
        both = (truth != X) & (model != X)
        miss = both & (truth != model)
        raw = per_frame(d)
        np.add.at(confusion, (truth[both], model[both]), 1)
        change = np.flatnonzero(truth[1:] != truth[:-1]) + 1
        at = np.flatnonzero(miss)
        k = np.clip(np.searchsorted(change, at), 1, len(change) - 1)
        gaps.append(np.minimum(np.abs(at - change[k - 1]), np.abs(change[k] - at)) / 25)
        miss_runs = [(a, b) for a, b, c in runs(miss.astype(np.int8)) if c]
        matches.append({
            "id": mid, "home": d["home"]["name"], "away": d["away"]["name"], "result": d["result"],
            "date": d["date"], "competition": d["competition"], "halves": d["halves"], "frames": n,
            "spell_f1": d["score"]["spell_f1"], "agree": round(float((~miss[both]).mean()), 4),
            "longest": list(max(miss_runs, key=lambda r: r[1] - r[0])),
        })
        decoding.append({"id": mid, "per_frame": possessions(raw), "decoded": possessions(model),
                         "truth": possessions(truth)})
        # example: the 40 s where reading frame by frame flickers most while the decoder is right
        w = EXAMPLE_S * 25 // step
        t5, m5 = truth[::step][:len(raw)], model[::step][:len(raw)]
        flips = np.r_[0, (raw[1:] != raw[:-1]) & (raw[1:] != D) & (raw[:-1] != D)]
        ok = (t5 == m5) & (t5 != X)
        live = (t5 == H) | (t5 == A)
        fl, ok_c, live_c = (np.convolve(x.astype(float), np.ones(w), "valid") for x in (flips, ok, live))
        good = (ok_c >= 0.95 * w) & (live_c >= 0.7 * w)
        if good.any():
            i = int(np.argmax(np.where(good, fl, -1)))
            if best is None or fl[i] > best[0]:
                best = (fl[i], mid, i * step, d, raw)
    _, mid, f0, d, raw = best
    f1 = f0 + EXAMPLE_S * 25
    clip = lambda rr: [[max(a, f0) - f0, min(b, f1) - f0, c] for a, b, c in rr if b > f0 and a < f1]
    s0, s1 = f0 // d["step"], f1 // d["step"]
    example = {"match": mid, "home": d["home"], "away": d["away"], "f0": f0,
               "frames": f1 - f0, "step": d["step"], "q": d["q"][s0:s1], "r": d["r"][s0:s1],
               "per_frame": runs(raw[s0:s1].repeat(d["step"])),
               "decoded": clip(d["model"]), "truth": clip(d["truth"])}
    gaps = np.concatenate(gaps)
    edges = [0, 1, 2, 3, 5, 10]
    timing = [[lo, hi, round(float(((gaps >= lo) & (gaps < hi)).mean()), 4)]
              for lo, hi in zip(edges, edges[1:] + [None]) if hi] + [[10, None, round(float((gaps >= 10).mean()), 4)]]
    errors = {"confusion": confusion.tolist(), "timing": timing}
    return matches, decoding, example, errors


def shap_groups():
    import shap
    with open(os.path.join(ROOT, "configs", "model.json")) as handle:
        cfg = json.load(handle)
    mids = bench.match_ids()
    heads, _ = P.train(mids, cfg["train_control_s"], cfg["stride"], cfg["tags"])
    rng = np.random.default_rng(0)
    S, N, L = [], [], []
    for mid in mids:
        s, a = T.with_tags(mid, cfg["tags"])[0]
        m = bench.load_match(mid)
        lab = bench.controlled_labels(m["label"], m["period"], cfg["train_control_s"])
        i = rng.choice(len(s), 600, replace=False)
        S.append(s[i])
        N.append(a[i])
        L.append(lab[i])
    S, N, L = np.vstack(S), np.vstack(N), np.concatenate(L)
    names = list(F.SYM) + list(T.TAG_SYM) + list(F.ANTI) + list(T.TAG_ANTI)
    group_of = {f: g for g, fs in GROUPS.items() for f in fs}
    assert set(names) == set(group_of), set(names) ^ set(group_of)
    out = {}
    for key, X_ in (("alive", np.hstack([S, np.abs(N)])), ("owner", np.hstack([S, N])[L != D])):
        sv = shap.TreeExplainer(heads["q" if key == "alive" else "r"]).shap_values(X_)
        sv = sv[1] if isinstance(sv, list) else sv
        sv = sv[..., 1] if sv.ndim == 3 else sv
        # a group's effect is the sum of its features' SHAP values on each frame
        imp = {g: float(np.abs(sv[:, [names.index(f) for f in fs]].sum(1)).mean()) for g, fs in GROUPS.items()}
        total = sum(imp.values())
        out[key] = [[g, round(v / total, 4)] for g, v in sorted(imp.items(), key=lambda kv: -kv[1])]
    return out


def group_columns():
    names = list(F.SYM) + list(T.TAG_SYM) + list(F.ANTI) + list(T.TAG_ANTI)
    return {g: [names.index(f) for f in fs] for g, fs in GROUPS.items()}


def waterfall(example):
    import shap
    with open(os.path.join(ROOT, "configs", "model.json")) as handle:
        cfg = json.load(handle)
    mid, f0, step = example["match"], example["f0"], example["step"]
    heads, _ = P.train([m for m in bench.match_ids() if m != mid], cfg["train_control_s"], cfg["stride"],
                       cfg["tags"])
    s, a = T.with_tags(mid, cfg["tags"])[0]
    at = np.arange(f0, f0 + example["frames"], step)
    fwd, swp = np.hstack([s[at], a[at]]), np.hstack([s[at], -a[at]])
    ex = shap.TreeExplainer(heads["r"])
    phi = (ex.shap_values(fwd) - ex.shap_values(swp)) / 2
    margin = (heads["r"].decision_function(fwd) - heads["r"].decision_function(swp)) / 2
    assert np.allclose(phi.sum(1), margin, atol=1e-3), "SHAP values do not add up to the head's output"
    cols = group_columns()
    return {"groups": list(GROUPS), "phi": [[round(float(p[c].sum()), 3) for c in cols.values()] for p in phi]}


def main():
    matches, decoding, example, errors = from_site()
    out = {"matches": sorted(matches, key=lambda m: -m["spell_f1"]), "errors": errors, "decoding": decoding,
           "example": example, "shap": shap_groups()}
    example["waterfall"] = waterfall(example)
    with open(os.path.join(DATA, "insights.json"), "w") as handle:
        json.dump(out, handle, separators=(",", ":"))
    for k in ("alive", "owner"):
        print(k, out["shap"][k][:4])
    print("errors", errors)
    print("example", example["match"], example["f0"], "size", os.path.getsize(os.path.join(DATA, "insights.json")))


if __name__ == "__main__":
    main()
