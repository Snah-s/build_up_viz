"""Cut list of a highlights video (CSV) -> site/data/sync/<youtube id>.json marks for site/video.js.

    python scripts/cuts_to_sync.py cuts.csv J03WMX k_bXrZW9gSc

The CSV has one row per cut: start, kind, read_at, half, clock (header optional, Spanish or English
names). For a live cut, clock is the scoreboard reading (mm:ss) at video time read_at; the cut's
first frame is that reading moved back by read_at - start, since live footage runs at 1:1. Any other
kind becomes a "not live" mark. Prints every live cut so the readings can be checked by eye.
"""

import argparse
import csv
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
from src import bench  # noqa: E402

FPS = 25
LIVE = {"live", "vivo"}


def secs(text):
    parts = [float(p) for p in text.strip().split(":")]
    return parts[0] * 60 + parts[1] if len(parts) == 2 else parts[0]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("csv")
    parser.add_argument("match")
    parser.add_argument("youtube")
    parser.add_argument("--out", default=os.path.join(ROOT, "site", "data", "sync"))
    args = parser.parse_args()

    period = bench.load_match(args.match)["period"]
    halves = {h: (int((period == h).argmax()), int(len(period) - (period == h)[::-1].argmax()))
              for h in (1, 2)}

    marks, last_f = [], -1
    with open(args.csv, newline="") as handle:
        for row in csv.reader(handle):
            row = [c.strip() for c in row] + [""] * 5
            start, kind, read_at, half, clock = row[:5]
            if not start or not start[0].isdigit():
                continue                                    # header or blank line
            v = secs(start)
            if kind.lower() not in LIVE or not clock:
                if kind.lower() in LIVE:
                    print("  {:>6}  live but no clock: treated as not live".format(start))
                if not marks or marks[-1]["f"] is not None:
                    marks.append({"v": v, "f": None})
                continue
            h, s = int(half), secs(clock)
            first, end = halves[h]
            f_read = first + (s - (45 * 60 if h == 2 else 0)) * FPS
            f = round(f_read - (secs(read_at or start) - v) * FPS)
            flag = []
            if not first <= f < end:
                flag.append("OUTSIDE THE HALF")
            if f <= last_f:
                flag.append("clock goes backwards")
            if clock.endswith(":00") and int(clock.split(":")[0]) in (45, 90):
                flag.append("round 45/90: clock may be frozen in stoppage")
            print("  {:>6}  half {}  clock {:>6} at {:>5}  -> cut starts at frame {}  {}".format(
                start, h, clock, read_at, f, "; ".join(flag)))
            marks.append({"v": v, "f": f})
            last_f = f

    os.makedirs(args.out, exist_ok=True)
    path = os.path.join(args.out, args.youtube + ".json")
    with open(path, "w") as handle:
        json.dump({"youtube": args.youtube, "match": args.match, "marks": marks}, handle, indent=1)
    print("{} marks ({} live) -> {}".format(len(marks), sum(m["f"] is not None for m in marks), path))


if __name__ == "__main__":
    main()
