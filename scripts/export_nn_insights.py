"""Data for "Inside the neural network" (How it works, section 7) -> site/data/insights_nn.json.

    python scripts/export_nn_insights.py        # CPU, about a minute

Explains the neural owner head as shipped (models/owner_nn_s*.pt, three seeds trained on all seven
DFL matches; on the example match it agrees with the out-of-fold network to a log-odds correlation
of 0.998). Its input is the degraded copy 0 (external/nn/nn_bench.npz), the same the player shows.

local   exact Shapley values (Shapley 1953; SHAP, Lundberg & Lee 2017) of the ensemble's
        team-symmetric logit at every 5 fps step of the 40 s example, with 8 "players": per team,
        the nearest player to the ball, the 2nd, the 3rd-5th and the 6th-14th. A group is absent when
        its tokens are masked out, as padding is; with no players the logit is exactly 0 (50/50).
        The logit is averaged over the same overlapping windows as owner_nn.predict_logits, so the
        values add up to the output the network ships. Plus what the network sees at each step.
"""

import json
import math
import os
import sys

import numpy as np
import torch

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "scripts"))
from src import owner_nn as O  # noqa: E402
import export_insights as E  # noqa: E402

GROUPS = [(0, 1), (1, 2), (2, 5), (5, 14)]                  # token ranks, nearest to the ball first
NAMES = ["Nearest player", "2nd nearest", "3rd–5th nearest", "6th–14th nearest"]
K = 2 * len(GROUPS)                                         # players of the Shapley game


def load_models():
    out = []
    for s in (0, 1, 2):
        m = O.OwnerNet()
        m.load_state_dict(torch.load(os.path.join(ROOT, "models", "owner_nn_s{}.pt".format(s)),
                                     map_location="cpu", weights_only=True))
        out.append(m.eval())
    return out


def coalition_masks(mask):
    """(2^K, S, 2, M): the window's token mask with the groups outside each coalition hidden."""
    out = np.repeat(mask[None], 2 ** K, axis=0)
    for c in range(2 ** K):
        for j in range(K):
            if not c >> j & 1:
                lo, hi = GROUPS[j % len(GROUPS)]
                out[c, :, j // len(GROUPS), lo:hi] = False
    return out


@torch.no_grad()
def values(models, tok, mask, ball):
    """(2^K, S) ensemble team-symmetric logit of one window for every coalition."""
    cm = torch.from_numpy(coalition_masks(mask))
    t = torch.from_numpy(tok)[None].expand(len(cm), *tok.shape)
    b = torch.from_numpy(ball)[None].expand(len(cm), *ball.shape)
    return np.mean([O.symmetric_logits(m, t, cm, b).numpy() for m in models], axis=0)


def shapley(v):
    """Exact Shapley values (K, S) from v (2^K, S), v[c] = value of coalition bitmask c."""
    phi = np.zeros((K,) + v.shape[1:])
    for j in range(K):
        for c in range(2 ** K):
            if c >> j & 1:
                continue
            s = bin(c).count("1")
            w = math.factorial(s) * math.factorial(K - s - 1) / math.factorial(K)
            phi[j] += w * (v[c | 1 << j] - v[c])
    return phi


def window_starts(period, lo_step, hi_step, cfg=O.CFG):
    """owner_nn.predict_logits' windows (same half, same hop) that overlap [lo_step, hi_step)."""
    win, hop = cfg["win"], cfg["hop"]
    for half in (1, 2):
        idx = np.flatnonzero(period == half)
        lo, hi = idx[0], idx[-1] + 1
        if not lo <= lo_step < hi:
            continue
        starts = list(range(lo, max(hi - win, lo) + 1, hop))
        if starts[-1] + win < hi:
            starts.append(hi - win)
        return [s for s in starts if s < hi_step and s + win > lo_step]
    raise ValueError("example outside both halves")


def local(models, data, example):
    mid, step = example["match"], example["step"]
    tok, mask, ball, _, period, _ = data[(mid, 0)]
    s0, s1 = example["f0"] // step, (example["f0"] + example["frames"]) // step
    acc, cnt = np.zeros((2 ** K, s1 - s0)), np.zeros(s1 - s0)
    for s in window_starts(period, s0, s1):
        v = values(models, tok[s:s + O.CFG["win"]], mask[s:s + O.CFG["win"]], ball[s:s + O.CFG["win"]])
        a, b = max(s, s0), min(s + O.CFG["win"], s1)
        acc[:, a - s0:b - s0] += v[:, a - s:b - s]
        cnt[a - s0:b - s0] += 1
    v = acc / cnt
    shipped = np.mean([O.predict_logits(m, tok, mask, ball, period, "cpu")[s0:s1] for m in models], axis=0)
    assert np.allclose(v[-1], shipped, atol=1e-4), "coalition of all players is not the shipped output"
    assert np.allclose(v[0], 0, atol=1e-6), "no players should give exactly 50/50"
    phi = shapley(v)
    assert np.allclose(phi.sum(0), v[-1] - v[0], atol=1e-6)
    # what the network sees: players by rank (dm, -1 = no token), ball where last seen, and if seen now
    with np.load(os.path.join(ROOT, "external", "nn", "nn_bench.npz")) as z:
        L, W = (float(x) for x in z[mid + "_0_pitch"])
    half = np.array((L / 2, W / 2))
    pos = np.where(mask[s0:s1, ..., None], tok[s0:s1, ..., :2] * half + half, -0.1)
    bxy = ball[s0:s1, :2] * half + half
    return {"phi": np.round(phi.T, 3).tolist(),
            "players": np.round(pos * 10).astype(int).reshape(s1 - s0, -1).tolist(),
            "ball": [[int(round(x * 10)), int(round(y * 10)), int(seen)]
                     for (x, y), seen in zip(bxy, ball[s0:s1, 2] > 0.5)]}


def main():
    torch.set_num_threads(os.cpu_count() or 4)
    models = load_models()
    data = O.load_bench(os.path.join(ROOT, "external", "nn", "nn_bench.npz"))
    with open(os.path.join(E.DATA, "insights.json")) as handle:
        example = json.load(handle)["example"]
    out = {"groups": NAMES, "local": local(models, data, example)}
    with open(os.path.join(E.DATA, "insights_nn.json"), "w") as handle:
        json.dump(out, handle, separators=(",", ":"))
    print("size", os.path.getsize(os.path.join(E.DATA, "insights_nn.json")))


if __name__ == "__main__":
    main()
