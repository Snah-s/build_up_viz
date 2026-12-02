"""Data for the site's "How it works" page -> site/data/insights.json.

    python scripts/export_insights.py

matches   per bench match: agreement, spellF1 and its longest disagreement (from the exported
          site/data/<mid>.json, so it matches what the player shows)
errors    all seven together: confusion matrix truth x model (H, A, D), and how far each disagreeing
          frame is from the nearest real change (possession switch or ball in/out of play)
decoding  per match, possessions read frame by frame from the heads (q < 0.5 -> dead, else r >= 0.5
          -> home) versus after the sequence decoder versus the truth; plus one 40 s example
struggles the model's error rate in fixed situations ([key, share of time, error rate]): tracking
          lost the ball > 2 s, within 5 s of a restart, both teams within 3 m of the ball, ball above
          2 m, none of these
whatif    the decoder re-run for a grid of min_live x min_dead x switch gamma (see whatif())
surrogate two readable rules (a depth-2 tree, from the side of the team with more recent touches) that
          imitate the player's "Who has it?" call; fidelity out-of-match, see surrogate()

Open DFL data only; nothing from the challenge game.
"""

import itertools
import json
import os
import sys

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "scripts"))
from src import bench  # noqa: E402
from src import features as F  # noqa: E402
from src import possession as P  # noqa: E402
from src import tagging as T  # noqa: E402

DATA = os.path.join(ROOT, "site", "data")
H, A, D, X = 0, 1, 2, 3
EXAMPLE_S = 40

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


def track(mid, d, seen=False):
    """The exported positions at 5 fps, in metres: (players (n, slots, 2), ball (n, 3)), NaN if missing."""
    slots = d["seen"]["slots"] if seen else len(d["players"])
    a = np.fromfile(os.path.join(DATA, mid + (".seen.bin" if seen else ".bin")), "<i2")
    a = a.reshape(-1, 2 * slots + 3).astype(float)
    a[a == -32768] = np.nan
    return a[:, :2 * slots].reshape(len(a), slots, 2) / 100, a[:, 2 * slots:] / 100


def struggles():
    """Where the model fails: its error rate in situations fixed in advance (not tuned to the error
    rates), all 7 matches at 5 fps."""
    wrong, sit = [], {}
    for mid in bench.match_ids():
        with open(os.path.join(DATA, mid + ".json")) as handle:
            d = json.load(handle)
        n, step = d["frames"], d["step"]
        truth25 = expand(d["truth"], n)
        truth, model = truth25[::step], expand(d["model"], n)[::step]
        players, ball = track(mid, d)
        _, seen_ball = track(mid, d, seen=True)
        keep = (truth != X) & (model != X)

        lost = np.isnan(seen_ball[:, 0])
        gap = np.zeros(len(lost), bool)
        for a, b, c in runs(lost.astype(np.int8)):
            gap[a:b] = c and (b - a) * step > 2 * 25
        restart = np.flatnonzero((truth25[1:] != D) & (truth25[:-1] == D)) + 1
        frame = np.arange(len(truth)) * step
        k = np.clip(np.searchsorted(restart, frame), 1, len(restart) - 1)
        near = np.minimum(np.abs(frame - restart[k - 1]), np.abs(restart[k] - frame)) <= 5 * 25
        dist = np.linalg.norm(players - ball[:, None, :2], axis=2)
        team = np.array([p["team"] for p in d["players"]])
        with np.errstate(invalid="ignore"):
            duel = ((dist[:, team == 0] < 3).any(1) & (dist[:, team == 1] < 3).any(1))
            air = ball[:, 2] > 2
        found = {"lost": gap, "restart": near, "duel": duel, "air": air}
        found["clear"] = ~(gap | near | duel | air)
        for key, v in found.items():
            sit.setdefault(key, []).append(v[keep])
        wrong.append((truth != model)[keep])
    wrong = np.concatenate(wrong)
    out = {"overall": round(float(wrong.mean()), 4), "situations": []}
    for key, v in sit.items():
        v = np.concatenate(v)
        out["situations"].append([key, round(float(v.mean()), 4), round(float(wrong[v].mean()), 4)])
    return out


SURROGATE = ["tteam_last", "tteam_next", "tteam_past125", "tteam_fut125", "dd", "dd_r50", "dd_last", "dd_next",
             "terr", "pc_ball", "pc_last", "tag_team", "spread"]   # antisymmetric features a reader can follow


def surrogate():
    """A depth-2 tree that imitates the player's "Who has it?" call (blended r >= 0.5) on the frames the
    model puts in play, written from the side of team A: the team with more touches in the last 5 s
    (if tied, the next team to touch, then the last). Fidelity is out-of-match: trees fitted on six
    matches, scored on the seventh."""
    from sklearn.tree import DecisionTreeClassifier
    with open(os.path.join(ROOT, "configs", "model.json")) as handle:
        cfg = json.load(handle)
    names = list(F.ANTI) + list(T.TAG_ANTI)
    cols = [names.index(f) for f in SURROGATE]
    Xs, Ys, truths, groups, touched, runs_ = [], [], [], [], 0, 0
    for mid in bench.match_ids():
        with open(os.path.join(DATA, mid + ".json")) as handle:
            d = json.load(handle)
        n, step = d["frames"], d["step"]
        truth, model = expand(d["truth"], n)[::step], expand(d["model"], n)[::step]
        s, a = T.with_tags(mid, cfg["tags"])[0]
        assert len(a) == n
        t = (s[:, F.SYM.index("btouch")] > F.TOUCH_DV) & (s[:, F.SYM.index("dmin")] < F.TOUCH_R)
        touched, runs_ = touched + t.sum(), runs_ + (t[1:] & ~t[:-1]).sum()
        keep = (model == H) | (model == A)
        Xs.append(np.nan_to_num(a[::step][keep]))
        Ys.append(np.array(d["r"])[keep] >= 128)
        truths.append(truth[keep])
        groups.append(np.full(keep.sum(), mid))
    X_, Y, truth, G = np.vstack(Xs), np.concatenate(Ys), np.concatenate(truths), np.concatenate(groups)
    team_a = np.sign(X_[:, names.index("tteam_past125")])
    for f in ("tteam_next", "tteam_last"):
        team_a = np.where(team_a == 0, np.sign(X_[:, names.index(f)]), team_a)
    team_a = np.where(team_a == 0, 1, team_a)
    Xa, Ya = X_[:, cols] * team_a[:, None], Y == (team_a > 0)      # features and target from A's side

    def tree(rows):
        return DecisionTreeClassifier(max_depth=2, min_samples_leaf=200, random_state=0).fit(Xa[rows], Ya[rows])
    says_a = np.zeros(len(Y), bool)
    fid, alone = [], []
    for mid in bench.match_ids():
        test = G == mid
        says_a[test] = tree(~test).predict(Xa[test])
        fid.append(float((says_a[test] == Ya[test]).mean()))
        alone.append(float(Ya[test].mean()))
    t = tree(np.ones(len(Y), bool)).tree_
    # the page words the tree as "the other team iff spread <= s and touch lead <= l": check it still is
    L, R = t.children_left, t.children_right
    leaf_a = lambda i: L[i] < 0 and t.value[i][0].argmax() == 1
    assert SURROGATE[t.feature[0]] == "spread" and SURROGATE[t.feature[L[0]]] == "tteam_past125", "tree changed"
    assert not leaf_a(L[L[0]]) and leaf_a(R[L[0]]) and leaf_a(R[R[0]]) and leaf_a(L[R[0]]), "tree changed"
    s_t, l_t = float(t.threshold[0]), float(t.threshold[L[0]])
    other = (Xa[:, SURROGATE.index("spread")] <= s_t) & (Xa[:, SURROGATE.index("tteam_past125")] <= l_t)
    live = (truth == H) | (truth == A)
    rules_home = says_a == (team_a > 0)
    return {
        "fidelity": round(float(np.mean(fid)), 4), "per_match": [round(f, 4) for f in fid],
        "touch_only": round(float(np.mean(alone)), 4),
        "area_less": round(1 - float(np.exp(s_t)), 3),
        "lead_touches": round(l_t * 126 / (touched / runs_), 1),           # 126-frame window, frames per touch
        "branches": [[round(float(v.mean()), 4), round(float((Ya[v] == want).mean()), 4)]
                     for v, want in ((other, False), (~other, True))],
        "truth": {"model": round(float((Y == (truth == H))[live].mean()), 4),
                  "rules": round(float((rules_home == (truth == H))[live].mean()), 4)},
    }


WHATIF = {"min_live": [13, 25, 38, 63, 100, 150],     # frames: shortest possession
          "min_dead": [25, 50, 75, 100, 150, 200],    # frames: shortest stoppage
          "gamma": [0.0, 1.0, 2.0, 4.0, 6.0, 8.0]}    # log bonus on a direct change of owner


def _whatif_match(args):
    mid, cfg, example = args
    import export_site as S
    truth, q, r, period, p_alive, stats = S.decoder_inputs(mid, cfg)
    out = {}
    for ml, md, g in itertools.product(*WHATIF.values()):
        c = dict(cfg, min_live=ml, min_dead=md, switch=dict(cfg["switch"], gamma=g))
        pred = P.decode(q, r, period, {"p_alive": p_alive}, stats, c)
        keep = (truth != X) & (pred != X)
        clip = None
        if mid == example["match"]:
            f0 = example["f0"]
            clip = [[max(a, f0) - f0, min(b, f0 + example["frames"]) - f0, c_]
                    for a, b, c_ in runs(pred) if b > f0 and a < f0 + example["frames"]]
        out[(ml, md, g)] = (bench.quick_score(truth, pred, period)[0], possessions(pred),
                            int((truth == pred)[keep].sum()), int(keep.sum()), clip)
    return mid, out


def whatif(example):
    """The decoder re-run on all seven matches for a grid of its three main settings (everything else
    as shipped): mean spellF1, possessions, agreement, and the 40 s example. The shipped setting is in
    the grid and must reproduce the player exactly."""
    from multiprocessing import Pool
    with open(os.path.join(ROOT, "configs", "model.json")) as handle:
        cfg = json.load(handle)
    shipped = (cfg["min_live"], cfg["min_dead"], cfg["switch"]["gamma"])
    assert all(v in WHATIF[k] for k, v in zip(WHATIF, shipped)), "shipped setting not in the grid"
    with Pool(min(7, os.cpu_count() or 1)) as pool:
        per = dict(pool.map(_whatif_match, [(mid, cfg, example) for mid in bench.match_ids()]))
    for mid, res in per.items():
        with open(os.path.join(DATA, mid + ".json")) as handle:
            d = json.load(handle)
        assert abs(res[shipped][0] - d["score"]["spell_f1"]) < 1e-4, "shipped setting differs from the player"
    grid = []
    for key in itertools.product(*WHATIF.values()):
        rs = [per[mid][key] for mid in bench.match_ids()]
        grid.append([round(float(np.mean([x[0] for x in rs])), 4), sum(x[1] for x in rs),
                     round(sum(x[2] for x in rs) / sum(x[3] for x in rs), 4), per[example["match"]][key][4]])
    return {"axes": WHATIF, "shipped": list(shipped), "grid": grid}


def main():
    matches, decoding, example, errors = from_site()
    out = {"matches": sorted(matches, key=lambda m: -m["spell_f1"]), "errors": errors, "decoding": decoding,
           "example": example, "struggles": struggles(), "surrogate": surrogate(), "whatif": whatif(example)}
    with open(os.path.join(DATA, "insights.json"), "w") as handle:
        json.dump(out, handle, separators=(",", ":"))
    print("errors", errors)
    print("example", example["match"], example["f0"], "size", os.path.getsize(os.path.join(DATA, "insights.json")))


if __name__ == "__main__":
    main()
