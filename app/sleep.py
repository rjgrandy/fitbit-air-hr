"""Sleep analysis: line up stages, per-minute heart rate and SpO2 for each night, and find
how they move together, within a night (by stage) and across nights (correlations).

Pure functions over plain lists so they're easy to test. Timestamps are UTC epoch seconds.
"""
from __future__ import annotations

import bisect
import math

ASLEEP_STAGES = {"LIGHT", "DEEP", "REM", "ASLEEP", "RESTLESS"}
STAGE_ORDER = ["AWAKE", "REM", "LIGHT", "DEEP", "RESTLESS", "ASLEEP"]

# Metrics compared across nights. group decides which pairs make an insight: pairs inside one
# group are mostly arithmetic (more deep sleep → more total sleep) and aren't worth a sentence.
METRICS = [
    {"key": "asleep_min", "label": "Total sleep", "unit": "min", "group": "sleep", "more": "more total sleep"},
    {"key": "deep_min", "label": "Deep", "unit": "min", "group": "sleep", "more": "more deep sleep"},
    {"key": "rem_min", "label": "REM", "unit": "min", "group": "sleep", "more": "more REM sleep"},
    {"key": "awake_min", "label": "Awake", "unit": "min", "group": "sleep", "more": "more time awake"},
    {"key": "efficiency", "label": "Efficiency", "unit": "%", "group": "sleep", "more": "higher sleep efficiency"},
    {"key": "bedtime_h", "label": "Bedtime", "unit": "clock", "group": "sleep", "more": "a later bedtime"},
    {"key": "hr_avg", "label": "Avg HR", "unit": "bpm", "group": "hr", "more": "a higher average heart rate",
     "noun": "average heart rate while asleep"},
    {"key": "hr_low", "label": "Lowest HR", "unit": "bpm", "group": "hr", "more": "a higher lowest heart rate",
     "noun": "lowest heart rate"},
    {"key": "spo2_avg", "label": "Avg SpO2", "unit": "%", "group": "spo2", "more": "higher average SpO2",
     "noun": "average SpO2"},
    {"key": "spo2_min", "label": "Lowest SpO2", "unit": "%", "group": "spo2", "more": "a higher lowest SpO2",
     "noun": "lowest SpO2"},
]
NOUNS = {"asleep_min": "total sleep", "deep_min": "deep sleep", "rem_min": "REM sleep", "awake_min": "time awake",
         "efficiency": "sleep efficiency", "bedtime_h": "bedtime"}
MIN_NIGHTS = 10      # fewer nights than this and a correlation means very little
INSIGHT_R = 0.3      # |r| below this is too weak to call out


def mean(xs):
    xs = [x for x in xs if x is not None]
    return sum(xs) / len(xs) if xs else None


def r1(x, d=1):
    return None if x is None else round(x, d)


def pearson(xs: list, ys: list) -> tuple[float | None, int]:
    pairs = [(x, y) for x, y in zip(xs, ys) if x is not None and y is not None]
    n = len(pairs)
    if n < 3:
        return None, n
    mx = sum(p[0] for p in pairs) / n
    my = sum(p[1] for p in pairs) / n
    sxx = sum((p[0] - mx) ** 2 for p in pairs)
    syy = sum((p[1] - my) ** 2 for p in pairs)
    if sxx <= 0 or syy <= 0:
        return None, n
    sxy = sum((p[0] - mx) * (p[1] - my) for p in pairs)
    return max(-1.0, min(1.0, sxy / math.sqrt(sxx * syy))), n


class StageLookup:
    """Which stage a timestamp falls in (stages are non-overlapping and sorted)."""

    def __init__(self, stages: list[list]):
        self.stages = stages
        self.starts = [s[0] for s in stages]

    def at(self, ts: float) -> str | None:
        i = bisect.bisect_right(self.starts, ts) - 1
        if i >= 0 and ts < self.stages[i][1]:
            return self.stages[i][2]
        return None


def stage_minutes(stages: list[list]) -> dict[str, float]:
    out: dict[str, float] = {}
    for a, b, t in stages:
        out[t] = out.get(t, 0) + (b - a) / 60
    return out


def rolling_min(minutes: list[tuple[int, float]], window_s: int = 300) -> float | None:
    """Lowest mean over any `window_s` stretch (needs at least 3 readings in it)."""
    best, j, total = None, 0, 0.0
    for i, (t, v) in enumerate(minutes):
        total += v
        while minutes[j][0] <= t - window_s:
            total -= minutes[j][1]
            j += 1
        if i - j + 1 >= 3:
            m = total / (i - j + 1)
            best = m if best is None or m < best else best
    return best


def night_metrics(session: dict, hr: list[tuple[int, float]], spo2: list[tuple[int, float]],
                  anchor_ts: int, low_pct: float = 90) -> dict:
    """Everything about one night's main sleep: stage totals, HR and SpO2 overall and per stage."""
    stages = session["stages"]
    look = StageLookup(stages)
    mins = stage_minutes(stages)
    in_bed = (session["end_ts"] - session["start_ts"]) / 60
    asleep = session.get("minutes_asleep")
    if asleep is None:
        asleep = sum(v for k, v in mins.items() if k in ASLEEP_STAGES) if stages else in_bed
    awake = session.get("minutes_awake")
    if awake is None:
        awake = mins.get("AWAKE", 0)

    # Tag each minute of HR (minute start + 30 s) and each SpO2 sample with its stage.
    hr_t = [(t, v, look.at(t + 30) if stages else "ASLEEP") for t, v in hr]
    sp_t = [(t, v, look.at(t) if stages else "ASLEEP") for t, v in spo2]
    hr_asleep = [(t, v) for t, v, s in hr_t if s in ASLEEP_STAGES]
    sp_asleep = [v for _, v, s in sp_t if s in ASLEEP_STAGES]
    hr_avg = mean([v for _, v in hr_asleep])
    sp_avg = mean([v for _, v, _ in sp_t])

    by_stage = {}
    for st in STAGE_ORDER:
        if st not in mins:
            continue
        h = [v for _, v, s in hr_t if s == st]
        o = [v for _, v, s in sp_t if s == st]
        by_stage[st] = {"minutes": round(mins[st]), "hr_avg": r1(mean(h)), "hr_n": len(h),
                        "spo2_avg": r1(mean(o)), "spo2_n": len(o)}

    # Within-night link between heart rate and SpO2, minute by minute.
    hr_by_min = {t: v for t, v in hr}
    xs, ys = [], []
    for t, v, _ in sp_t:
        h = hr_by_min.get(t - t % 60)
        if h is not None:
            xs.append(h)
            ys.append(v)
    r, n = pearson(xs, ys)

    staged = session.get("sleep_type") == "STAGES" or any(k in mins for k in ("DEEP", "REM", "LIGHT"))

    def stage_total(k):
        return round(mins.get(k, 0)) if staged else None

    return {
        "in_bed_min": round(in_bed), "asleep_min": round(asleep), "awake_min": round(awake),
        # A staged night with no deep (or REM) had zero of it, which still counts; classic sleep has no such stages.
        "deep_min": stage_total("DEEP"), "rem_min": stage_total("REM"), "light_min": stage_total("LIGHT"),
        "efficiency": r1(100 * asleep / in_bed) if in_bed else None,
        "bedtime_h": round((session["start_ts"] - anchor_ts) / 3600, 3),
        "wake_h": round((session["end_ts"] - anchor_ts) / 3600, 3),
        "hr_avg": r1(hr_avg), "hr_low": r1(rolling_min(hr_asleep or hr)),
        "hr_max": r1(max((v for _, v in hr_asleep), default=None)),
        "hr_minutes": len(hr),
        "spo2_avg": r1(sp_avg), "spo2_min": r1(min(sp_asleep or [v for _, v, _ in sp_t], default=None)),
        "spo2_low_min": sum(1 for _, v, _ in sp_t if v < low_pct), "spo2_minutes": len(spo2),
        "hr_spo2_r": r1(r, 2) if n >= 30 else None,
        "by_stage": by_stage,
    }


def stage_profile(nights: list[dict]) -> list[dict]:
    """Per stage, across nights: average HR and SpO2, and how far each sits from that night's
    own average (removes night-to-night drift so the stage effect shows on its own)."""
    out = []
    for st in STAGE_ORDER:
        hr_w = sp_w = hr_n = sp_n = 0.0
        d_hr, d_sp, nights_n, minutes = [], [], 0, 0
        for n in nights:
            m = n.get("metrics") or {}
            b = (m.get("by_stage") or {}).get(st)
            if not b:
                continue
            nights_n += 1
            minutes += b["minutes"]
            if b["hr_avg"] is not None:
                hr_w += b["hr_avg"] * b["hr_n"]
                hr_n += b["hr_n"]
                if m.get("hr_avg") is not None:
                    d_hr.append(b["hr_avg"] - m["hr_avg"])
            if b["spo2_avg"] is not None:
                sp_w += b["spo2_avg"] * b["spo2_n"]
                sp_n += b["spo2_n"]
                if m.get("spo2_avg") is not None:
                    d_sp.append(b["spo2_avg"] - m["spo2_avg"])
        if not nights_n:
            continue
        out.append({"stage": st, "nights": nights_n, "avg_minutes": round(minutes / nights_n),
                    "hr_avg": r1(hr_w / hr_n) if hr_n else None, "spo2_avg": r1(sp_w / sp_n) if sp_n else None,
                    "hr_delta": r1(mean(d_hr)), "spo2_delta": r1(mean(d_sp), 2)})
    return out


def correlation_matrix(nights: list[dict]) -> dict:
    keys = [m["key"] for m in METRICS]
    cols = {k: [(n.get("metrics") or {}).get(k) for n in nights] for k in keys}
    cells = []
    for i, a in enumerate(keys):
        for j, b in enumerate(keys):
            if j <= i:
                continue
            r, n = pearson(cols[a], cols[b])
            cells.append({"a": a, "b": b, "r": r1(r, 2), "n": n})
    return {"metrics": METRICS, "cells": cells, "min_nights": MIN_NIGHTS}


def strength(r: float) -> str:
    a = abs(r)
    return "strong" if a >= 0.6 else "moderate" if a >= 0.4 else "weak"


def insights(nights: list[dict], profile: list[dict], matrix: dict) -> list[dict]:
    """Plain-English findings, strongest first. Only cross-group pairs with enough nights."""
    out = []
    by = {p["stage"]: p for p in profile}
    name = lambda s: "REM" if s == "REM" else s.lower()  # noqa: E731
    signed = lambda v, d=1: f"{'+' if v >= 0 else '−'}{abs(v):.{d}f}"  # noqa: E731
    staged = [s for s in ("DEEP", "LIGHT", "REM") if s in by and by[s]["hr_delta"] is not None]
    if len(staged) >= 2:
        lo = min(staged, key=lambda s: by[s]["hr_delta"])
        hi = max(staged, key=lambda s: by[s]["hr_delta"])
        out.append({"kind": "stage",
                    "text": (f"Your heart rate is lowest in {name(lo)} sleep ({signed(by[lo]['hr_delta'])} bpm "
                             f"against the night's average) and highest in {name(hi)} sleep "
                             f"({signed(by[hi]['hr_delta'])} bpm)."),
                    "detail": f"Averaged over {max(by[s]['nights'] for s in staged)} nights."})
    sp = [s for s in ("DEEP", "LIGHT", "REM") if s in by and by[s]["spo2_delta"] is not None]
    if len(sp) >= 2:
        lo = min(sp, key=lambda s: by[s]["spo2_delta"])
        hi = max(sp, key=lambda s: by[s]["spo2_delta"])
        gap = by[hi]["spo2_delta"] - by[lo]["spo2_delta"]
        if gap >= 0.1:
            out.append({"kind": "stage",
                        "text": f"Your SpO2 runs lowest in {name(lo)} sleep, {gap:.1f} points below {name(hi)} sleep.",
                        "detail": "Small dips in REM are normal: breathing is less regular in that stage."
                        if lo == "REM" else "Measured against each night's own average."})
    rs = [n["metrics"]["hr_spo2_r"] for n in nights if (n.get("metrics") or {}).get("hr_spo2_r") is not None]
    if len(rs) >= 5:
        avg_r = sum(rs) / len(rs)
        if abs(avg_r) >= 0.1:
            out.append({"kind": "within",
                        "text": (f"Minute to minute, when your heart rate rises your SpO2 tends to "
                                 f"{'fall' if avg_r < 0 else 'rise'} slightly (average r = {signed(avg_r, 2)})."),
                        "detail": f"Within-night correlation, averaged over {len(rs)} nights."})

    meta = {m["key"]: m for m in METRICS}
    cands = [c for c in matrix["cells"] if c["r"] is not None and c["n"] >= MIN_NIGHTS
             and abs(c["r"]) >= INSIGHT_R and meta[c["a"]]["group"] != meta[c["b"]]["group"]]
    cands.sort(key=lambda c: -abs(c["r"]))
    seen, shown = set(), 0
    for c in cands:
        a, b = meta[c["a"]], meta[c["b"]]
        # Phrase it as "on nights with more <sleep thing>, your <body signal> was higher/lower".
        if a["group"] != "sleep" and b["group"] == "sleep":
            a, b = b, a
        # Avg and lowest HR move together, so one sentence per (driver, signal group) is enough.
        if (a["key"], b["group"]) in seen or shown >= 4:
            continue
        seen.add((a["key"], b["group"]))
        shown += 1
        noun = b.get("noun") or NOUNS.get(b["key"], b["label"].lower())
        direction = "higher" if c["r"] > 0 else "lower"
        if b["key"] == "bedtime_h":
            direction = "later" if c["r"] > 0 else "earlier"
        rtxt = signed(c["r"], 2)
        out.append({"kind": "corr", "a": a["key"], "b": b["key"], "r": c["r"], "n": c["n"],
                    "text": f"On nights with {a['more']}, your {noun} tended to be {direction}.",
                    "detail": f"{strength(c['r']).capitalize()} link: r = {rtxt} over {c['n']} nights."})
    return out
