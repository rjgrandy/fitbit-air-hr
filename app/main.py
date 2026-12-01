"""Fitbit Air HR web app (single user, tailnet-only).

History comes from the Google Health API (read-only) and is cached in SQLite.
The live page (Web Bluetooth) runs entirely in the browser and never talks to this server.
"""
from __future__ import annotations

import csv
import datetime as dt
import io
import json
import time
from pathlib import Path
from zoneinfo import ZoneInfo

from fastapi import Body, FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from . import config
from . import sleep as S
from . import zones as Z
from .db import DB
from .google import SLEEP_SCOPE, GoogleHealth
from .sync import SyncManager

STATIC = Path(__file__).parent / "static"


def create_app(db: DB | None = None, client: GoogleHealth | None = None) -> FastAPI:
    db = db or DB(config.DB_PATH)
    client = client or GoogleHealth(config.GOOGLE_CLIENT_ID, config.GOOGLE_CLIENT_SECRET, config.TOKEN_PATH)
    sync = SyncManager(db, client)
    app = FastAPI(title="Fitbit Air HR", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.db, app.state.client, app.state.sync = db, client, sync

    def zones_for(w: dict, settings: dict) -> tuple[list[dict], str]:
        if w.get("zones_json"):
            return json.loads(w["zones_json"]), "google"
        return Z.fallback_zones(settings["fallback_max_hr"]), "fallback"

    @app.get("/healthz")
    def healthz():
        return {"ok": True}

    @app.get("/api/status")
    def status():
        if not client.configured:
            auth = "unconfigured"
        elif client.has_token():
            auth = "ok"
        else:
            auth = "revoked" if client.was_revoked() else "needed"
        has_sleep = getattr(client, "has_scope", lambda s: None)(SLEEP_SCOPE)
        return {"auth": auth, "sync": sync.status(), "settings": db.settings(), "tz": config.DISPLAY_TZ,
                "scopes": {"sleep": has_sleep is not False}}

    @app.get("/api/auth/url")
    def auth_url():
        if not client.configured:
            raise HTTPException(400, "GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are missing from .env")
        return {"url": client.auth_url()}

    @app.post("/api/auth/code")
    def auth_code(payload: dict = Body(...)):
        try:
            info = client.exchange_code(str(payload.get("code", "")))
        except ValueError as e:
            raise HTTPException(400, str(e))
        sync.start()
        return {"ok": True, **info}

    @app.post("/api/sync")
    def start_sync():
        started = sync.start()
        return {"started": started, "sync": sync.status()}

    @app.get("/api/workouts")
    def workouts():
        s = db.settings()
        pins, tags = db.annotations()
        out = []
        for w in db.workouts():
            zs, src = zones_for(w, s)
            w.pop("zones_json", None)
            w["zones"], w["zones_source"] = zs, src
            w["pinned"], w["tags"] = w["id"] in pins, tags.get(w["id"], [])
            out.append(w)
        return JSONResponse(out)

    @app.get("/api/hr")
    def hr_batch(ids: str = Query(..., description="comma-separated workout ids (max 50)")):
        """Samples + time-in-zone for several workouts at once (used by lazily rendered rows)."""
        s = db.settings()
        res = {}
        for wid in ids.split(",")[:50]:
            w = db.workout(wid)
            if not w:
                continue
            samples = db.samples(wid)
            zs, src = zones_for(w, s)
            res[wid] = {
                "start_ts": w["start_ts"], "end_ts": w["end_ts"], "hr_status": w["hr_status"],
                # offsets in seconds from workout start (includes the post-workout window)
                "t": [t - w["start_ts"] for t, _ in samples],
                "bpm": [b for _, b in samples],
                "zones": zs, "zones_source": src,
                "time_in_zones": Z.time_in_zones(samples, zs, w["start_ts"], w["end_ts"], config.GAP_SECONDS),
            }
        return JSONResponse(res)

    DETAIL_FIELDS = ("id", "start_ts", "end_ts", "civil_date", "activity_type", "display_name", "duration_s",
                     "active_duration_s", "calories", "avg_hr", "max_hr", "min_hr", "sample_count", "hr_status",
                     "zones_date")

    def load(wid: str) -> dict:
        w = db.workout(wid)
        if not w:
            raise HTTPException(404, "Workout not found")
        return w

    @app.get("/api/workouts/{wid}")
    def workout_detail(wid: str):
        w = load(wid)
        s = db.settings()
        samples = db.samples(wid)
        zs, src = zones_for(w, s)
        tiz = Z.time_in_zones(samples, zs, w["start_ts"], w["end_ts"], config.GAP_SECONDS)
        return {
            **{k: w[k] for k in DETAIL_FIELDS},
            "zones": zs, "zones_source": src,
            "t": [t - w["start_ts"] for t, _ in samples], "bpm": [b for _, b in samples],
            "time_in_zones": tiz,
            "zone_breakdown": Z.zone_breakdown(tiz, zs),
            "recovery": Z.recovery_hr(samples, w["end_ts"]),
            "post_window_s": config.POST_WORKOUT_SECONDS,
            "pinned": db.is_pinned(wid), "tags": db.tags_for(wid),
        }

    @app.put("/api/workouts/{wid}/pin")
    def put_pin(wid: str, payload: dict = Body(...)):
        load(wid)
        db.set_pinned(wid, bool(payload.get("pinned")), int(time.time()))
        return {"pinned": db.is_pinned(wid)}

    @app.put("/api/workouts/{wid}/tags")
    def put_tags(wid: str, payload: dict = Body(...)):
        load(wid)
        tags = payload.get("tags")
        if not isinstance(tags, list):
            raise HTTPException(400, "tags must be a list of strings")
        return {"tags": db.set_tags(wid, tags)}

    @app.get("/api/zones/current")
    def current_zones():
        """Most recent Google zones cached by sync (for the Live page), else the max-HR fallback."""
        r = db.q("SELECT date, zones_json FROM daily_zones ORDER BY date DESC LIMIT 1")
        if r:
            return {"zones": json.loads(r[0]["zones_json"]), "source": "google", "date": r[0]["date"],
                    "settings": db.settings()}
        s = db.settings()
        return {"zones": Z.fallback_zones(s["fallback_max_hr"]), "source": "fallback", "date": None, "settings": s}

    @app.get("/api/tags")
    def get_tags():
        return db.all_tags()

    # ------------------------------------------------------------ SpO2 ----
    @app.get("/api/spo2")
    def spo2_nights():
        """Nights newest first: stats from the per-minute samples plus Google's nightly summary."""
        nights = db.spo2_nights(config.SPO2_LOW_PCT)
        tz = ZoneInfo(config.DISPLAY_TZ)
        for n in nights:
            # 18:00 local the evening before: the zero point of the night's clock-time x axis.
            n["anchor_ts"] = int((dt.datetime.combine(dt.date.fromisoformat(n["night"]), dt.time(0), tz)
                                  - dt.timedelta(hours=6)).timestamp())
            # Samples are one per minute, so the count of low samples is minutes below the threshold.
            n["low_minutes"] = n.pop("low_count") or 0
        return {"nights": nights, "low_pct": config.SPO2_LOW_PCT, "gap_seconds": config.SPO2_GAP_SECONDS,
                "error": db.kv_get("spo2_error"),
                "backfill_complete": bool(db.kv_get("spo2_backfill_complete", False))}

    @app.get("/api/spo2/samples")
    def spo2_samples(nights: str = Query(..., description="comma-separated night dates (max 50)")):
        res = {}
        for night in nights.split(",")[:50]:
            samples = db.spo2_samples(night)
            res[night] = {"ts": [t for t, _ in samples], "pct": [p for _, p in samples]}
        return JSONResponse(res)

    @app.get("/api/spo2/export.csv")
    def spo2_export():
        tz = ZoneInfo(config.DISPLAY_TZ)
        buf = io.StringIO()
        wr = csv.writer(buf)
        wr.writerow(["night", "time_utc", "time_local", "spo2_pct"])
        for r in db.q("SELECT ts, pct, night FROM spo2_samples ORDER BY ts"):
            utc = dt.datetime.fromtimestamp(r["ts"], dt.timezone.utc)
            wr.writerow([r["night"], utc.strftime("%Y-%m-%dT%H:%M:%SZ"), utc.astimezone(tz).isoformat(), r["pct"]])
        return Response(buf.getvalue(), media_type="text/csv",
                        headers={"Content-Disposition": 'attachment; filename="spo2-samples.csv"'})

    # ----------------------------------------------------------- sleep ----
    def anchor_for(night: str) -> int:
        """18:00 local the evening before the night's date: the zero point of its clock-time axis."""
        tz = ZoneInfo(config.DISPLAY_TZ)
        return int((dt.datetime.combine(dt.date.fromisoformat(night), dt.time(0), tz)
                    - dt.timedelta(hours=6)).timestamp())

    def pick_main(sessions: list[dict]) -> dict:
        """Google's main sleep for the night, else the longest that isn't a nap."""
        flagged = [s for s in sessions if s["main_sleep"] and not s["nap"]]
        pool = flagged or [s for s in sessions if not s["nap"]] or sessions
        return max(pool, key=lambda s: s["end_ts"] - s["start_ts"])

    def sleep_by_night() -> dict[str, list[dict]]:
        by: dict[str, list[dict]] = {}
        for s in db.sleep_sessions():
            by.setdefault(s["night"], []).append(s)
        return by

    def night_summary(night: str, sessions: list[dict]) -> dict:
        main = pick_main(sessions)
        anchor = anchor_for(night)
        hr = db.sleep_hr(main["start_ts"], main["end_ts"])
        spo2 = db.spo2_between(main["start_ts"], main["end_ts"])
        others = [s for s in sessions if s is not main]
        return {"night": night, "session_id": main["id"], "start_ts": main["start_ts"], "end_ts": main["end_ts"],
                "anchor_ts": anchor, "sleep_type": main["sleep_type"], "hr_status": main["hr_status"],
                "naps": len(others), "nap_minutes": round(sum(s["end_ts"] - s["start_ts"] for s in others) / 60),
                "metrics": S.night_metrics(main, hr, spo2, anchor, config.SPO2_LOW_PCT),
                "_main": main, "_hr": hr, "_spo2": spo2}

    def public(n: dict) -> dict:
        return {k: v for k, v in n.items() if not k.startswith("_")}

    @app.get("/api/sleep")
    def sleep_nights():
        """Every night (newest first) with its stage totals, HR and SpO2, plus how they correlate."""
        nights = [public(night_summary(k, v)) for k, v in sleep_by_night().items()]
        nights.sort(key=lambda n: n["night"], reverse=True)
        profile = S.stage_profile(nights)
        matrix = S.correlation_matrix(nights)
        err = db.kv_get("sleep_error")
        has_sleep = getattr(client, "has_scope", lambda s: None)(SLEEP_SCOPE)
        return {"nights": nights, "stage_profile": profile, "correlations": matrix,
                "insights": S.insights(nights, profile, matrix),
                "low_pct": config.SPO2_LOW_PCT,
                "scope_ok": has_sleep is not False and not (err and err.get("kind") == "scope"),
                "error": err.get("message") if err and err.get("kind") == "api" else None,
                "backfill_complete": bool(db.kv_get("sleep_backfill_complete", False))}

    @app.get("/api/sleep/night/{night}")
    def sleep_night(night: str):
        sessions = sleep_by_night().get(night)
        if not sessions:
            raise HTTPException(404, "No sleep recorded for that night")
        n = night_summary(night, sessions)
        main = n["_main"]
        return {**public(n), "stages": main["stages"],
                "hr": {"ts": [t for t, _ in n["_hr"]], "bpm": [b for _, b in n["_hr"]]},
                "spo2": {"ts": [t for t, _ in n["_spo2"]], "pct": [p for _, p in n["_spo2"]]},
                "low_pct": config.SPO2_LOW_PCT, "spo2_gap_seconds": config.SPO2_GAP_SECONDS}

    @app.get("/api/sleep/export.csv")
    def sleep_export():
        tz = ZoneInfo(config.DISPLAY_TZ)
        cols = ["asleep_min", "in_bed_min", "deep_min", "rem_min", "light_min", "awake_min", "efficiency",
                "hr_avg", "hr_low", "spo2_avg", "spo2_min", "spo2_low_min", "hr_spo2_r"]
        buf = io.StringIO()
        wr = csv.writer(buf)
        wr.writerow(["night", "bedtime_local", "wake_local", *cols])
        for k, v in sorted(sleep_by_night().items()):
            n = night_summary(k, v)
            m = n["metrics"]
            wr.writerow([k, dt.datetime.fromtimestamp(n["start_ts"], tz).isoformat(),
                         dt.datetime.fromtimestamp(n["end_ts"], tz).isoformat(), *[m.get(c) for c in cols]])
        return Response(buf.getvalue(), media_type="text/csv",
                        headers={"Content-Disposition": 'attachment; filename="sleep-nights.csv"'})

    def export_rows(w: dict):
        tz = ZoneInfo(config.DISPLAY_TZ)
        for t, b in db.samples(w["id"]):
            utc = dt.datetime.fromtimestamp(t, dt.timezone.utc)
            yield {"time_utc": utc.strftime("%Y-%m-%dT%H:%M:%SZ"), "time_local": utc.astimezone(tz).isoformat(),
                   "elapsed_s": t - w["start_ts"], "bpm": b,
                   "phase": "workout" if t < w["end_ts"] else "after"}

    def export_name(w: dict, ext: str) -> str:
        stamp = dt.datetime.fromtimestamp(w["start_ts"], ZoneInfo(config.DISPLAY_TZ)).strftime("%Y-%m-%d-%H%M")
        return f"workout-{stamp}-{w['activity_type'].lower()}-hr.{ext}"

    @app.get("/api/workouts/{wid}/export.csv")
    def export_csv(wid: str):
        w = load(wid)
        buf = io.StringIO()
        wr = csv.DictWriter(buf, fieldnames=["time_utc", "time_local", "elapsed_s", "bpm", "phase"])
        wr.writeheader()
        wr.writerows(export_rows(w))
        return Response(buf.getvalue(), media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="{export_name(w, "csv")}"'})

    @app.get("/api/workouts/{wid}/export.json")
    def export_json(wid: str):
        w = load(wid)
        body = {"workout": {k: w[k] for k in DETAIL_FIELDS if k not in ("hr_status",)},
                "start_utc": dt.datetime.fromtimestamp(w["start_ts"], dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "end_utc": dt.datetime.fromtimestamp(w["end_ts"], dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "samples": list(export_rows(w))}
        return Response(json.dumps(body, indent=1), media_type="application/json",
                        headers={"Content-Disposition": f'attachment; filename="{export_name(w, "json")}"'})

    @app.get("/api/settings")
    def get_settings():
        return db.settings()

    @app.put("/api/settings")
    def put_settings(payload: dict = Body(...)):
        clean = {}
        for k in ("y_min", "y_max", "fallback_max_hr"):
            if k in payload:
                try:
                    clean[k] = int(payload[k])
                except (TypeError, ValueError):
                    raise HTTPException(400, f"{k} must be a number")
        s = {**db.settings(), **clean}
        if not (0 <= s["y_min"] < s["y_max"] <= 260):
            raise HTTPException(400, "Y-axis range must satisfy 0 ≤ min < max ≤ 260")
        if not (100 <= s["fallback_max_hr"] <= 240):
            raise HTTPException(400, "Max HR must be between 100 and 240")
        return db.save_settings(clean)

    @app.get("/", include_in_schema=False)
    def index():
        return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})

    app.mount("/", StaticFiles(directory=STATIC, html=True), name="static")
    return app

