"""Run the real app against an in-memory fake Google Health API, for local UI testing.

    python tests/py/dev_server.py [port]
"""
import math
import random
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import uvicorn  # noqa: E402

from app.db import DB  # noqa: E402
from app.main import create_app  # noqa: E402
from fake_google import FakeGoogle, exercise, iso, sleep_point  # noqa: E402

KINDS = [("WALKING", 25), ("ROWING_MACHINE", 30), ("SWIMMING", 18), ("STRENGTH_TRAINING", 60), ("RUNNING", 45)]


class DemoGoogle(FakeGoogle):
    configured = True

    def __init__(self, n=300):
        super().__init__(n_workouts=0)
        rnd = random.Random(7)
        t = 1_763_900_000
        for i in range(n):
            kind, mins = KINDS[rnd.randrange(len(KINDS))]
            mins = max(8, int(mins * rnd.uniform(0.5, 2.2)))
            t -= rnd.randint(9, 60) * 3600
            self.workouts.append(exercise(i, t, minutes=mins, kind=kind))
        self.rnd = rnd
        # ~90 nights of sleep with stages, per-minute SpO2 and overnight HR that follow the stages
        # (lower HR in deep sleep, higher and noisier in REM, small SpO2 dips in REM), plus
        # night-to-night links (later bedtime -> less deep sleep -> higher resting HR).
        import datetime as dt
        self.nights = []  # (start_ts, [(abs_start, abs_end, type)], resting_hr)
        for k in range(90):
            if rnd.random() < 0.08:
                continue  # band not worn
            late = rnd.gauss(0, 50)  # minutes later than usual
            bed = int(time.time()) // 86400 * 86400 + 4 * 3600 - (k + 1) * 86400 + int(late * 60)  # ~22:00 Chicago
            target = int(rnd.uniform(350, 510) - max(0, late) * 0.6)
            stages, m, cycle = [(rnd.randint(4, 16), "AWAKE")], 0, 0
            m = stages[0][0]
            deep_bias = rnd.uniform(0.6, 1.3) - late / 200
            while m < target:
                early = max(0.15, 1 - cycle * 0.25)
                seq = [(rnd.randint(18, 38), "LIGHT"),
                       (max(0, int(rnd.uniform(15, 45) * early * deep_bias)), "DEEP"),
                       (rnd.randint(8, 22), "LIGHT"),
                       (int(rnd.uniform(8, 18) + cycle * rnd.uniform(4, 9)), "REM")]
                if rnd.random() < 0.45:
                    seq.append((rnd.randint(1, 6), "AWAKE"))
                for mins, kind in seq:
                    if mins > 0:
                        stages.append((mins, kind))
                        m += mins
                cycle += 1
            stages.append((rnd.randint(2, 9), "AWAKE"))
            point = sleep_point(k, bed, stages, update=str(k % 10))
            self.sleeps.append(point)
            deep = sum(x for x, t in stages if t == "DEEP")
            rest = 58 - (deep - 70) * 0.06 + late * 0.03 + rnd.gauss(0, 2)
            abs_stages, t = [], bed
            for mins, kind in stages:
                abs_stages.append((t, t + mins * 60, kind))
                t += mins * 60
            self.nights.append((bed, abs_stages, rest))
            base = rnd.uniform(94.6, 96.6) - (rest - 58) * 0.08
            vals = []
            for a0, a1, kind in abs_stages:
                for ts in range(a0, a1, 60):
                    if rnd.random() < 0.12:
                        continue  # unreliable minutes are dropped by Google
                    v = base + {"REM": -0.9, "DEEP": 0.4, "LIGHT": 0.0, "AWAKE": 0.3}[kind] + rnd.uniform(-1, 1)
                    if k % 5 == 1 and kind == "REM" and rnd.random() < 0.15:
                        v -= rnd.uniform(3, 7)
                    v = round(min(100, v), 1)
                    self.spo2.append((ts, v))
                    vals.append(v)
            d = dt.datetime.fromtimestamp(t - 6 * 3600, dt.timezone.utc).date().isoformat()
            avg = sum(vals) / len(vals)
            self.spo2_daily[d] = (round(avg, 1), round(avg - 2.1, 1), round(min(100, avg + 1.9), 1))

    def sleep_hr(self, s, e, night):
        bed, stages, rest = night
        rnd = random.Random(bed)
        pts, t, i = [], s, 0
        span = stages[-1][1] - bed
        while t < e:
            while i < len(stages) - 1 and t >= stages[i][1]:
                i += 1
            kind = stages[i][2]
            drift = 3 - 6 * (t - bed) / span
            bpm = rest + drift + {"DEEP": -3, "LIGHT": 1, "REM": 5 + rnd.gauss(0, 3), "AWAKE": 13}[kind] + rnd.gauss(0, 1.6)
            pts.append({"heartRate": {"beatsPerMinute": str(int(round(bpm))), "sampleTime": {"physicalTime": iso(t)}}})
            t += rnd.choice([1, 2, 3])
        return pts

    def was_revoked(self):
        return False

    def auth_url(self):
        return "https://accounts.google.com/"

    def heart_rate(self, start, end):
        import datetime as dt
        s = dt.datetime.fromisoformat(start.replace("Z", "+00:00")).timestamp()
        e = dt.datetime.fromisoformat(end.replace("Z", "+00:00")).timestamp()
        for night in self.nights:
            if night[0] <= s < night[1][-1][1]:
                return self.sleep_hr(int(s), int(e), night)
        seed = int(s) % 1000
        if seed % 17 == 0:
            return []  # some workouts without HR
        pts, k = [], 0
        dur = e - s - 180
        while s + k < e:
            if seed % 5 == 0 and 0.4 * dur < k < 0.5 * dur:  # a data gap
                k += 3
                continue
            phase = min(1, k / 300) if k < dur else max(0, 1 - (k - dur) / 120)
            bpm = 85 + phase * (40 + 30 * math.sin(k / 240 + seed)) + random.uniform(-3, 3)
            pts.append({"heartRate": {"beatsPerMinute": str(int(bpm)), "sampleTime": {"physicalTime": iso(s + k)}}})
            k += random.choice([1, 2, 3])
        return pts


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8799
    tmp = Path(tempfile.mkdtemp())
    app = create_app(DB(tmp / "dev.sqlite3"), DemoGoogle())
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")
