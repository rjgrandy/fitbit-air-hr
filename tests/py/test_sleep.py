import datetime as dt
import json

from fastapi.testclient import TestClient

from app import sleep as S
from app.db import DB
from app.google import CORE_SCOPES, SCOPES, SLEEP_SCOPE, ApiError, GoogleHealth
from app.main import create_app
from app.sync import SyncManager, parse_sleep, per_minute
from fake_google import FakeGoogle, iso, sleep_point

# 2026-11-23 22:00 Chicago (UTC-6) = 2026-11-24 04:00Z
BED = int(dt.datetime(2026, 11, 24, 4, 0, tzinfo=dt.timezone.utc).timestamp())
NOW = BED + 2 * 86400
DAY = 86400
STAGES = [(10, "AWAKE"), (30, "LIGHT"), (40, "DEEP"), (20, "LIGHT"), (25, "REM"), (5, "AWAKE"), (60, "LIGHT"), (30, "REM")]


def make(**kw):
    g = FakeGoogle(n_workouts=1, base=NOW - DAY, **kw)
    db = DB(":memory:")
    return g, db, SyncManager(db, g, now=lambda: NOW)


def test_parse_sleep_keys_night_by_wake_date_and_sorts_stages():
    p = sleep_point(1, BED, STAGES)
    p["sleep"]["stages"].reverse()
    s = parse_sleep(p)
    assert s["id"] == "sl00001" and s["night"] == "2026-11-24"
    assert s["start_ts"] == BED and s["end_ts"] == BED + 220 * 60
    stages = json.loads(s["stages_json"])
    assert stages[0] == [BED, BED + 600, "AWAKE"] and stages[-1][2] == "REM"
    assert s["minutes_asleep"] == 205 and s["main_sleep"] == 1 and s["sleep_type"] == "STAGES"
    assert parse_sleep({"sleep": {}}) is None


def test_per_minute_averages_samples():
    assert per_minute([(BED, 60), (BED + 20, 62), (BED + 61, 70)]) == [(BED, 61.0), (BED + 60, 70.0)]


def test_night_metrics_split_hr_and_spo2_by_stage():
    p = parse_sleep(sleep_point(1, BED, STAGES))
    session = {**p, "stages": json.loads(p["stages_json"])}
    look = S.StageLookup(session["stages"])
    bpm = {"AWAKE": 75, "LIGHT": 60, "DEEP": 52, "REM": 66}
    o2 = {"AWAKE": 96, "LIGHT": 95, "DEEP": 96, "REM": 93}
    hr = [(t, bpm[look.at(t + 30)]) for t in range(BED, BED + 220 * 60, 60)]
    spo2 = [(t, o2[look.at(t)]) for t in range(BED, BED + 220 * 60, 60)]
    m = S.night_metrics(session, hr, spo2, anchor_ts=BED - 4 * 3600)
    assert m["deep_min"] == 40 and m["rem_min"] == 55 and m["awake_min"] == 15 and m["asleep_min"] == 205
    assert m["by_stage"]["DEEP"]["hr_avg"] == 52 and m["by_stage"]["REM"]["spo2_avg"] == 93
    assert m["hr_low"] == 52  # lowest 5-minute stretch is in deep sleep
    assert m["spo2_min"] == 93 and m["spo2_low_min"] == 0
    assert m["bedtime_h"] == 4.0  # 22:00 is 4 h after the 18:00 anchor
    assert m["hr_spo2_r"] < 0     # REM: HR up, SpO2 down


def test_pearson():
    assert S.pearson([1, 2, 3, 4], [2, 4, 6, 8])[0] == 1
    assert round(S.pearson([1, 2, 3, 4], [8, 6, 4, 2])[0], 6) == -1
    assert S.pearson([1, 1, 1], [1, 2, 3]) == (None, 3)
    assert S.pearson([1, None, 3], [1, 2, None]) == (None, 1)


def test_insights_need_enough_nights_and_skip_same_group_pairs():
    nights = [{"metrics": {"deep_min": d, "hr_low": 70 - d / 4, "asleep_min": 300 + d}} for d in range(20, 120, 8)]
    mat = S.correlation_matrix(nights)
    ins = S.insights(nights, [], mat)
    assert len(nights) >= S.MIN_NIGHTS
    texts = [i["text"] for i in ins]
    assert "On nights with more deep sleep, your lowest heart rate tended to be lower." in texts
    assert not any("total sleep" in t and "deep" in t for t in texts)  # same-group pair: arithmetic, not insight
    assert S.insights(nights[:5], [], S.correlation_matrix(nights[:5])) == []


def test_sync_fetches_sessions_and_overnight_hr():
    g, db, s = make()
    g.sleeps = [sleep_point(1, BED, STAGES), sleep_point(2, BED - DAY, STAGES),
                sleep_point(3, BED - 70 * DAY, STAGES),  # older history, found by the backfill
                sleep_point(4, BED + 14 * 3600, [(40, "LIGHT")], main=False, nap=True)]
    s.run()
    assert s.state["error"] is None and db.kv_get("sleep_error") is None
    sessions = db.sleep_sessions()
    assert {x["night"] for x in sessions} == {"2026-11-24", "2026-11-23", "2026-09-15"}
    assert all(x["hr_status"] == "ok" for x in sessions)
    assert len(db.sleep_hr(BED, BED + 220 * 60)) == 10  # the fake serves 10 min of HR per request
    assert db.kv_get("sleep_backfill_complete") is True
    hr_calls = len(g.hr_calls)
    s.run()  # nothing changed and the nights are settled: no HR re-fetch
    assert len(g.hr_calls) == hr_calls


def test_changed_or_deleted_session_is_refreshed():
    g, db, s = make()
    g.sleeps = [sleep_point(1, BED - DAY, STAGES), sleep_point(2, BED, STAGES)]  # both inside the re-check window
    s.run()
    g.sleeps = [sleep_point(1, BED - DAY + 600, STAGES, update="2")]
    s.run()
    sessions = db.sleep_sessions()
    assert [x["id"] for x in sessions] == ["sl00001"] and sessions[0]["start_ts"] == BED - DAY + 600


def test_missing_sleep_scope_skips_without_calls():
    g, db, s = make()
    g.sleep_scope = False
    s.run()
    assert s.state["error"] is None and g.sleep_calls == []
    assert db.kv_get("sleep_error") == {"kind": "scope"}


def test_sleep_api_error_does_not_break_sync():
    class G(FakeGoogle):
        def sleep_sessions(self, a, b):
            raise ApiError(403, '{"error":{"message":"Request had insufficient authentication scopes.","status":"PERMISSION_DENIED"}}')
    g = G(n_workouts=2, base=NOW - 5 * DAY)
    db = DB(":memory:")
    s = SyncManager(db, g, now=lambda: NOW)
    s.run()
    assert s.state["error"] is None and db.kv_get("last_synced_at") == NOW
    assert db.kv_get("sleep_error") == {"kind": "scope"}


def test_api_nights_detail_and_export():
    g = FakeGoogle(n_workouts=0)
    g.configured = True
    g.was_revoked = lambda: False
    g.sleeps = [sleep_point(1, BED, STAGES), sleep_point(2, BED + 13 * 3600, [(45, "LIGHT")], main=False, nap=True)]
    g.spo2 = [(BED + k * 60, 95.0 if k % 2 else 96.0) for k in range(200)]
    app = create_app(DB(":memory:"), g)
    app.state.sync.now = lambda: NOW
    app.state.sync.run()
    c = TestClient(app)
    r = c.get("/api/sleep").json()
    assert r["scope_ok"] is True and r["error"] is None
    n = r["nights"][0]
    assert n["night"] == "2026-11-24" and n["naps"] == 1 and n["nap_minutes"] == 45
    assert n["anchor_ts"] == BED - 4 * 3600 and n["metrics"]["spo2_minutes"] == 200
    assert {p["stage"] for p in r["stage_profile"]} == {"AWAKE", "LIGHT", "DEEP", "REM"}
    assert len(r["correlations"]["cells"]) == len(S.METRICS) * (len(S.METRICS) - 1) // 2
    d = c.get("/api/sleep/night/2026-11-24").json()
    assert d["session_id"] == "sl00001" and len(d["stages"]) == 8 and len(d["spo2"]["ts"]) == 200
    assert c.get("/api/sleep/night/2020-01-01").status_code == 404
    csv = c.get("/api/sleep/export.csv").text.splitlines()
    assert csv[0].startswith("night,bedtime_local,wake_local,asleep_min") and len(csv) == 2
    assert c.get("/sleep.html").status_code == 200
    assert c.get("/api/status").json()["scopes"] == {"sleep": True}


def test_exchange_code_accepts_token_without_sleep(tmp_path):
    g = GoogleHealth("cid", "secret", tmp_path / "token.json", sleep=lambda s: None)
    g._post_form = lambda url, data: {"access_token": "a", "refresh_token": "r", "scope": " ".join(CORE_SCOPES)}
    assert g.exchange_code("abc")["sleep_granted"] is False
    assert g.has_scope(SLEEP_SCOPE) is False
    g._post_form = lambda url, data: {"access_token": "a", "refresh_token": "r", "scope": " ".join(SCOPES)}
    assert g.exchange_code("abc")["sleep_granted"] is True and g.has_scope(SLEEP_SCOPE) is True
    # A refresh response without `scope` keeps what was granted.
    g._save_token({"access_token": "b", "expires_in": 3600})
    assert g.has_scope(SLEEP_SCOPE) is True


def test_sleep_filter_uses_end_time():
    g = GoogleHealth("cid", "secret", "/nonexistent")
    seen = {}
    g._all = lambda t, p: seen.update(t=t, **p) or []
    g.sleep_sessions(iso(BED)[:19] + "Z", iso(NOW)[:19] + "Z")
    assert seen["t"] == "sleep" and seen["filter"].startswith('sleep.interval.end_time >= "2026-11-24T04:00:00Z"')


def test_staged_night_without_deep_counts_zero_not_missing():
    p = parse_sleep(sleep_point(1, BED, [(10, "AWAKE"), (200, "LIGHT")]))
    m = S.night_metrics({**p, "stages": json.loads(p["stages_json"])}, [], [], anchor_ts=BED - 4 * 3600)
    assert m["deep_min"] == 0 and m["rem_min"] == 0 and m["light_min"] == 200
    classic = {"start_ts": BED, "end_ts": BED + 3600, "sleep_type": "CLASSIC",
               "stages": [[BED, BED + 3600, "ASLEEP"]]}
    assert S.night_metrics(classic, [], [], anchor_ts=BED)["deep_min"] is None
