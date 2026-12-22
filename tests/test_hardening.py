"""Tests for the December 2026 review fixes (findings CBMAPI-1 to CBMAPI-17).

Like test_api.py, everything runs against a mocked database and a mocked
Anthropic client: no PostgreSQL, no network, no paid model calls.
"""

import json
import re
import threading
from pathlib import Path
from unittest.mock import MagicMock, patch

import psycopg2
import pytest
from starlette.requests import Request

import api.main as m
from tests.test_api import REVIEW_KEY, _mock_claude_response, _setup_cursor

# Fixtures `client` and `mock_pool` come from tests/conftest.py

MIGRATIONS = Path(__file__).resolve().parent.parent / "db" / "migrations"


def _run_handler(mock_pool, handler, cur=None, **kwargs):
    """Call an AI-search handler directly against the mock pool and return
    (result, [(sql, params), ...]) for every statement it executed."""
    cur = cur or _setup_cursor(mock_pool, fetchall=[])
    with patch("api.main._pool", mock_pool), patch("api.main._pool_sem", threading.BoundedSemaphore(10)):
        result = handler(**kwargs)
    calls = [(c[0][0], c[0][1] if len(c[0]) > 1 else None) for c in cur.execute.call_args_list]
    return result, [c for c in calls if c[0] != "SELECT 1"]  # skip connection liveness pings


def _aggregate_kwargs(**overrides):
    base = dict(
        countries=[],
        forms=[],
        year_min=None,
        year_max=None,
        organisms=[],
        keywords=[],
        bsl=[],
        legislation_category=None,
        user_query="q",
        api_key="test-key",
    )
    base.update(overrides)
    return base


# ── Schema read from the migration files (never from a database) ─────────────


def _table_columns(table: str) -> set[str]:
    """Columns of `table` as created and later added by db/migrations/*.sql."""
    cols: set[str] = set()
    for path in sorted(MIGRATIONS.glob("*.sql")):
        sql = path.read_text(encoding="utf-8")
        create = re.search(rf"CREATE TABLE (?:IF NOT EXISTS )?{table} \((.*?)\n\);", sql, re.S)
        if create:
            for line in create.group(1).splitlines():
                word = re.match(r"\s+([a-z_0-9]+)\s", line)
                if word and word.group(1) not in {"primary", "unique", "check", "constraint", "foreign"}:
                    cols.add(word.group(1))
        for alter in re.finditer(rf"ALTER TABLE {table}\b(.*?);", sql, re.S):
            cols.update(re.findall(r"ADD COLUMN (?:IF NOT EXISTS )?([a-z_0-9]+)", alter.group(1)))
    assert cols, f"no columns found for {table}"
    return cols


class TestSchemaAssumptions:
    def test_documents_has_year_and_no_submission_date(self):
        cols = _table_columns("documents")
        assert "year" in cols
        assert "submission_date" not in cols

    def test_area_columns_exist_on_facility_years(self):
        cols = _table_columns("facility_years")
        assert set(m._NQ_AREA_COLUMNS.values()) <= cols
        assert "bsl2_area_m2" not in cols  # why BSL-2 questions get no area figure

    def test_latest_fy_cte_uses_real_columns(self):
        cols = _table_columns("facility_years")
        used = {"canonical_facility_id", "year", "bsl4_area_m2", "bsl3_area_m2", "highest_containment"}
        assert used <= cols
        for word in used:
            assert word in m._NQ_LATEST_FY_CTE
        # Run with bound parameters, so it must hold no % and no placeholders
        assert "%" not in m._NQ_LATEST_FY_CTE


# ── CBMAPI-5: columns that do not exist ──────────────────────────────────────


class TestAggregateFormsYearFilter:
    def test_year_filter_uses_documents_year(self, mock_pool):
        cur = _setup_cursor(mock_pool, fetchone={"count": 7})
        result, calls = _run_handler(
            mock_pool, m._nq_aggregate_stats, cur, **_aggregate_kwargs(forms=["A1"], year_min=2023, year_max=2023)
        )
        sql, params = calls[0]
        assert "submission_date" not in sql
        assert "d.year >= %s" in sql and "d.year <= %s" in sql
        assert params == ["A1", 2023, 2023]
        assert result["answer"].startswith("7 countries")

    def test_every_documents_column_referenced_exists(self, mock_pool):
        cur = _setup_cursor(mock_pool, fetchone={"count": 1})
        _, calls = _run_handler(
            mock_pool, m._nq_aggregate_stats, cur, **_aggregate_kwargs(forms=["G"], year_min=2015, year_max=2020)
        )
        doc_cols = _table_columns("documents")
        for sql, _ in calls:
            assert set(re.findall(r"\bd\.([a-z_0-9]+)", sql)) <= doc_cols


class TestBsl2HasNoAreaColumn:
    def test_area_column_mapping(self):
        assert m._nq_area_column("BSL-4") == "bsl4_area_m2"
        assert m._nq_area_column("BSL-3") == "bsl3_area_m2"
        assert m._nq_area_column("BSL-2") is None
        assert m._nq_area_column("enhanced BSL-2") is None
        assert m._nq_area_column("unknown") is None

    def test_aggregate_bsl2_counts_without_area(self, mock_pool):
        cur = _setup_cursor(
            mock_pool, fetchall=[{"country_iso3": "DEU", "country_name": "Germany", "facility_count": 4}]
        )
        result, calls = _run_handler(mock_pool, m._nq_aggregate_stats, cur, **_aggregate_kwargs(bsl=["BSL-2"]))
        sql = calls[0][0]
        assert "bsl2_area_m2" not in sql
        assert "area_m2" not in sql
        assert "Germany leads with 4 BSL-2 facilities" in result["answer"]
        assert "area_m2" not in result["data"][0]

    def test_comparative_bsl2_counts_without_area(self, mock_pool):
        cur = _setup_cursor(mock_pool, fetchall=[{"country_iso3": "DEU", "country_name": "Germany", "count": 4}])
        result, calls = _run_handler(
            mock_pool, m._nq_comparative, cur, countries=[], forms=[], bsl=["BSL-2"], keywords=[]
        )
        sql = calls[0][0]
        assert "bsl2_area_m2" not in sql
        assert "ORDER BY count DESC" in sql
        assert "Germany leads with 4 BSL-2 facilities" in result["answer"]


# ── CBMAPI-6: floor space counted once per facility ──────────────────────────


class TestLatestDeclaredFloorspace:
    def test_aggregate_sums_latest_year_only(self, mock_pool):
        cur = _setup_cursor(
            mock_pool,
            fetchall=[
                {"country_iso3": "USA", "country_name": "United States", "facility_count": 5, "total_area_m2": 3200.0}
            ],
        )
        result, calls = _run_handler(mock_pool, m._nq_aggregate_stats, cur, **_aggregate_kwargs(bsl=["BSL-4"]))
        sql = calls[0][0]
        assert "latest_fy AS" in sql
        assert "DISTINCT ON (canonical_facility_id)" in sql
        assert "SUM(lfy.bsl4_area_m2)" in sql
        assert "SUM(fy." not in sql  # the old per-year sum
        assert "latest declared" in result["answer"]

    def test_aggregate_single_country_says_latest_declared(self, mock_pool):
        cur = _setup_cursor(
            mock_pool,
            fetchall=[
                {"country_iso3": "GBR", "country_name": "United Kingdom", "facility_count": 2, "total_area_m2": 900.0}
            ],
        )
        result, _ = _run_handler(
            mock_pool, m._nq_aggregate_stats, cur, **_aggregate_kwargs(bsl=["BSL-4"], countries=["GBR"])
        )
        assert "latest declared" in result["answer"]
        assert "900 m" in result["answer"]

    def test_aggregate_several_countries_says_latest_declared(self, mock_pool):
        cur = _setup_cursor(
            mock_pool,
            fetchall=[
                {"country_iso3": "GBR", "country_name": "United Kingdom", "facility_count": 2, "total_area_m2": 900.0},
                {"country_iso3": "DEU", "country_name": "Germany", "facility_count": 1, "total_area_m2": 400.0},
            ],
        )
        result, _ = _run_handler(
            mock_pool, m._nq_aggregate_stats, cur, **_aggregate_kwargs(bsl=["BSL-3"], countries=["GBR", "DEU"])
        )
        assert "latest declared" in result["answer"]

    def test_comparative_sums_latest_year_only(self, mock_pool):
        cur = _setup_cursor(
            mock_pool,
            fetchall=[{"country_iso3": "USA", "country_name": "United States", "count": 5, "area_m2": 3200.0}],
        )
        result, calls = _run_handler(
            mock_pool, m._nq_comparative, cur, countries=["USA"], forms=[], bsl=["BSL-4"], keywords=[]
        )
        sql, params = calls[0]
        assert "latest_fy AS" in sql
        assert "SUM(lfy.bsl4_area_m2)" in sql
        assert "LEFT JOIN facility_years fy" not in sql  # the join that multiplied areas
        assert params == ["%BSL-4%", "USA"]
        assert "latest declared" in result["answer"]


# ── CBMAPI-1: response cache ─────────────────────────────────────────────────


class TestResponseCache:
    def test_junk_query_parameters_share_one_entry(self, client):
        c, pool = client
        cur = _setup_cursor(pool, fetchall=[])
        assert c.get("/api/map/defence").status_code == 200
        queries = cur.execute.call_count
        for i in range(5):
            assert c.get(f"/api/map/defence?junk={i}").status_code == 200
        assert cur.execute.call_count == queries  # all served from the cache
        assert len(m._cache) == 1

    def test_notable_changes_keyed_on_min_years_only(self, client):
        c, pool = client
        _setup_cursor(pool, fetchall=[])
        c.get("/api/changes/notable?min_years=3")
        c.get("/api/changes/notable?min_years=3&junk=x")
        c.get("/api/changes/notable")  # default min_years is 3
        assert len(m._cache) == 1
        c.get("/api/changes/notable?min_years=4")
        assert len(m._cache) == 2

    def test_cache_is_capped(self):
        cache = m._Cache(ttl=3600, max_entries=3)
        for i in range(10):
            cache.set(f"k{i}", i)
        assert len(cache) == 3
        assert cache.get("k0") is None
        assert cache.get("k9") == 9

    def test_expired_entries_are_dropped(self):
        cache = m._Cache(ttl=10, max_entries=50)
        with patch.object(m._time, "time", return_value=1000.0):
            cache.set("old", 1)
        with patch.object(m._time, "time", return_value=1011.0):
            assert cache.get("old") is None
            assert len(cache) == 0
            cache.set("a", 1)
        with patch.object(m._time, "time", return_value=1015.0):
            cache.set("b", 2)
        with patch.object(m._time, "time", return_value=1022.0):
            cache.set("c", 3)  # "a" has expired and is dropped on write
        assert len(cache) == 2


# ── CBMAPI-3: review-key lockout and note length ─────────────────────────────


class TestReviewKeyLockout:
    def test_ten_wrong_keys_lock_the_address_out(self, client):
        c, pool = client
        _setup_cursor(pool, fetchall=[])
        attacker = {"X-Forwarded-For": "203.0.113.9"}
        for _ in range(10):
            assert c.get("/api/flagged", headers={**attacker, "X-Review-Key": "guess"}).status_code == 401
        r = c.get("/api/flagged", headers={**attacker, "X-Review-Key": REVIEW_KEY})
        assert r.status_code == 429  # even the right key is refused while locked out
        assert 0 < int(r.headers["retry-after"]) <= 15 * 60
        # Another address is unaffected
        other = c.get("/api/flagged", headers={"X-Forwarded-For": "198.51.100.7", "X-Review-Key": REVIEW_KEY})
        assert other.status_code == 200

    def test_success_clears_the_count(self, client):
        c, pool = client
        _setup_cursor(pool, fetchall=[])
        h = {"X-Forwarded-For": "203.0.113.10"}
        for _ in range(9):
            c.get("/api/flagged", headers={**h, "X-Review-Key": "guess"})
        assert c.get("/api/flagged", headers={**h, "X-Review-Key": REVIEW_KEY}).status_code == 200
        for _ in range(9):
            assert c.get("/api/flagged", headers={**h, "X-Review-Key": "guess"}).status_code == 401

    def test_missing_key_is_not_counted(self, client):
        c, _ = client
        h = {"X-Forwarded-For": "203.0.113.11"}
        for _ in range(12):
            assert c.get("/api/flagged", headers=h).status_code == 401

    def test_lockout_expires(self):
        lock = m._FailureLockout(max_failures=3, lockout_seconds=900)
        with patch.object(m._time, "time", return_value=0.0):
            for _ in range(3):
                lock.record_failure("a")
            assert lock.retry_after("a") == 900
        with patch.object(m._time, "time", return_value=899.5):
            assert lock.retry_after("a") == 1
        with patch.object(m._time, "time", return_value=900.0):
            assert lock.retry_after("a") == 0

    def test_failures_outside_the_window_do_not_add_up(self):
        lock = m._FailureLockout(max_failures=3, lockout_seconds=900)
        with patch.object(m._time, "time", return_value=0.0):
            lock.record_failure("a")
            lock.record_failure("a")
        with patch.object(m._time, "time", return_value=1000.0):
            lock.record_failure("a")
            assert lock.retry_after("a") == 0

    def test_tracking_is_bounded(self):
        lock = m._FailureLockout(max_failures=10, lockout_seconds=900, max_tracked=5)
        for i in range(50):
            lock.record_failure(f"addr{i}")
        assert len(lock._state) <= 5

    def test_non_ascii_key_is_rejected_not_500(self, client):
        c, _ = client
        r = c.get("/api/flagged", headers={"X-Review-Key": "clé".encode()})
        assert r.status_code == 401

    def test_flag_note_length_is_capped(self, client):
        c, pool = client
        _setup_cursor(pool, rowcount=1)
        url = "/api/entity/GBR_001/flag/2022"
        h = {"X-Review-Key": REVIEW_KEY}
        assert c.post(url, json={"flag": True, "note": "x" * 1001}, headers=h).status_code == 422
        assert c.post(url, json={"flag": True, "note": "x" * 1000}, headers=h).status_code == 200


# ── CBMAPI-13: hardening ─────────────────────────────────────────────────────


class TestBodySizeLimit:
    URL = "/api/entity/GBR_001/flag/2022"

    def _headers(self):
        return {"X-Review-Key": REVIEW_KEY, "Content-Type": "application/json"}

    def test_large_body_rejected_by_content_length(self, client):
        c, pool = client
        _setup_cursor(pool, rowcount=1)
        body = json.dumps({"flag": True, "note": "x" * (11 * 1024)})
        r = c.post(self.URL, content=body, headers=self._headers())
        assert r.status_code == 413
        assert r.headers.get("x-content-type-options") == "nosniff"  # still gets security headers
        pool.getconn.assert_not_called()

    def test_large_chunked_body_rejected(self, client):
        c, pool = client
        _setup_cursor(pool, rowcount=1)
        body = json.dumps({"flag": True, "note": "x" * (11 * 1024)}).encode()

        def chunks():
            for i in range(0, len(body), 1024):
                yield body[i : i + 1024]

        r = c.post(self.URL, content=chunks(), headers=self._headers())
        assert r.status_code == 413
        pool.getconn.assert_not_called()

    def test_small_body_accepted(self, client):
        c, pool = client
        _setup_cursor(pool, rowcount=1)
        r = c.post(self.URL, content=json.dumps({"flag": True, "note": "ok"}), headers=self._headers())
        assert r.status_code == 200


class TestLikeEscaping:
    def test_wildcards_are_escaped(self):
        assert m._like_contains("plain") == "%plain%"
        assert m._like_contains("100%") == "%100\\%%"
        assert m._like_contains("sars_cov") == "%sars\\_cov%"
        assert m._like_contains("a\\b") == "%a\\\\b%"

    def test_search_endpoint_escapes_input(self, client):
        c, pool = client
        cur = _setup_cursor(pool, fetchall=[])
        assert c.get("/api/search", params={"q": "%_"}).status_code == 200
        params = cur.execute.call_args_list[-1][0][1]
        assert set(params) == {"%\\%\\_%"}

    def test_ai_search_terms_are_escaped(self, mock_pool):
        _, calls = _run_handler(
            mock_pool, m._nq_facility_search, countries=["POL"], organisms=["50%"], keywords=[], bsl=[]
        )
        params = [p for _, ps in calls for p in (ps or []) if isinstance(p, str) and p.startswith("%")]
        assert params and all(p == "%50\\%%" for p in params)


class TestStatementTimeout:
    def test_pool_requests_statement_timeout(self):
        with patch("psycopg2.pool.ThreadedConnectionPool") as pool_cls:
            m._make_pool(1, 2)
        assert pool_cls.call_args.kwargs["options"] == "-c statement_timeout=10000"
        assert pool_cls.call_args.kwargs["keepalives"] == 1

    def test_falls_back_when_options_refused(self):
        with patch("psycopg2.pool.ThreadedConnectionPool") as pool_cls:
            pool_cls.side_effect = [psycopg2.OperationalError("unsupported startup parameter: options"), MagicMock()]
            m._make_pool(1, 2)
        assert pool_cls.call_count == 2
        assert "options" not in pool_cls.call_args.kwargs


class TestMetricsNeedsKey:
    def test_metrics_without_key_rejected(self, client):
        c, _ = client
        assert c.get("/metrics").status_code == 401

    def test_metrics_with_key(self, client):
        c, _ = client
        r = c.get("/metrics", headers={"X-Review-Key": REVIEW_KEY})
        assert r.status_code == 200
        assert "requests_total" in r.json()


class TestRequestId:
    def test_short_plain_id_is_echoed(self, client):
        c, _ = client
        assert c.get("/health", headers={"X-Request-ID": "abc-123_XYZ"}).headers["x-trace-id"] == "abc-123_XYZ"

    @pytest.mark.parametrize("bad", ["a" * 65, "has space", "semi;colon", "<script>", "a.b"])
    def test_other_ids_are_replaced(self, client, bad):
        c, _ = client
        trace = c.get("/health", headers={"X-Request-ID": bad}).headers["x-trace-id"]
        assert trace != bad
        assert re.fullmatch(r"[0-9a-f]{8}", trace)

    def test_missing_id_gets_generated(self, client):
        c, _ = client
        assert re.fullmatch(r"[0-9a-f]{8}", c.get("/health").headers["x-trace-id"])


# ── CBMAPI-10: get_client_ip ─────────────────────────────────────────────────


def _request(xff=None, client_addr=("192.0.2.1", 5000), real_ip=None):
    headers = [(b"x-forwarded-for", xff.encode())] if xff is not None else []
    if real_ip is not None:
        headers.append((b"x-real-ip", real_ip.encode()))
    return Request({"type": "http", "method": "GET", "path": "/", "headers": headers, "client": client_addr})


class TestGetClientIp:
    def test_prefers_real_ip_on_railway(self, monkeypatch):
        monkeypatch.setenv("RAILWAY_ENVIRONMENT", "production")
        assert m.get_client_ip(_request("6.6.6.6, 10.0.0.1", real_ip=" 203.0.113.9 ")) == "203.0.113.9"

    def test_real_ip_ignored_off_railway(self, monkeypatch):
        monkeypatch.delenv("RAILWAY_ENVIRONMENT", raising=False)
        assert m.get_client_ip(_request("203.0.113.5", real_ip="6.6.6.6")) == "203.0.113.5"

    def test_invalid_real_ip_falls_back(self, monkeypatch):
        monkeypatch.setenv("RAILWAY_ENVIRONMENT", "production")
        assert m.get_client_ip(_request("203.0.113.5", real_ip="not-an-address")) == "203.0.113.5"
        assert m.get_client_ip(_request("203.0.113.5", real_ip="")) == "203.0.113.5"

    def test_uses_rightmost_forwarded_entry(self):
        # Leftmost entries are supplied by the client and can be forged
        assert m.get_client_ip(_request("6.6.6.6, 10.0.0.1, 203.0.113.5")) == "203.0.113.5"

    def test_single_entry_is_stripped(self):
        assert m.get_client_ip(_request("  203.0.113.5  ")) == "203.0.113.5"

    def test_falls_back_to_socket_address(self):
        assert m.get_client_ip(_request()) == "192.0.2.1"

    def test_no_client_at_all(self):
        assert m.get_client_ip(_request(client_addr=None)) == "127.0.0.1"


# ── CBMAPI-7: BWC membership list ────────────────────────────────────────────


class TestBwcMembershipFile:
    def test_endpoint_serves_the_data_file(self, client):
        c, _ = client
        data = json.loads(m._BWC_MEMBERSHIP_FILE.read_text(encoding="utf-8"))
        body = c.get("/api/bwc-membership").json()
        assert body["membership"] == data["membership"]
        assert body["last_updated"] == data["last_checked"]
        assert body["source"].startswith("https://disarmament.unoda.org/")

    def test_states_that_have_joined_are_not_labelled_non_party(self):
        for iso3 in ("NAM", "SSD", "FSM", "TUV", "COM"):
            assert iso3 not in m._BWC_MEMBERSHIP

    def test_matches_the_unoda_counts(self):
        statuses = list(m._BWC_MEMBERSHIP.values())
        assert statuses.count("signatory") == 4
        assert statuses.count("non_party") == 4

    def test_malformed_file_is_refused(self, tmp_path):
        bad = tmp_path / "bwc.json"
        bad.write_text(json.dumps({"source": "x", "last_checked": "2026-12-22", "membership": {"NAM": "maybe"}}))
        with pytest.raises(ValueError):
            m._load_bwc_membership(bad)


# ── CBMAPI-8: no word blocklist ──────────────────────────────────────────────


class TestNoBlocklist:
    def test_select_agents_is_kept(self):
        assert m._nq_clean_list(["Select Agents", "update", "drop"]) == ["Select Agents", "update", "drop"]

    def test_length_and_count_limits_still_apply(self):
        cleaned = m._nq_clean_list(["x" * 200] + ["y"] * 20)
        assert len(cleaned) == 10
        assert cleaned[0] == "x" * 100

    def test_non_list_and_non_strings_dropped(self):
        assert m._nq_clean_list("anthrax") == []
        assert m._nq_clean_list(["anthrax", 5, None]) == ["anthrax"]


# ── CBMAPI-17: map rate limit ────────────────────────────────────────────────


class TestMapRateLimit:
    def test_limit_value(self):
        assert m._MAP_RATE_LIMIT == "120/minute"

    def test_a_room_of_people_is_not_blocked(self, client):
        c, pool = client
        _setup_cursor(pool, fetchall=[])
        codes = {c.get("/api/map/vaccines").status_code for _ in range(30)}
        assert codes == {200}


# ── CBMAPI-12: AI-search questions are not logged; model reply validation ────


def _post_nq(c, question, classification):
    with patch.dict("os.environ", {"ANTHROPIC_API_KEY": "test-key"}):
        with patch("api.main._anthropic.Anthropic") as mock_cls:
            mock_cls.return_value.beta.messages.create.return_value = _mock_claude_response(
                classification if isinstance(classification, str) else json.dumps(classification)
            )
            return c.post("/api/natural-query", json={"q": question})


class TestNaturalQueryLogging:
    def test_question_text_is_not_logged(self, client, caplog):
        c, pool = client
        _setup_cursor(pool, fetchall=[])
        secret = "zebra unicorn confidential line of enquiry"
        with caplog.at_level("INFO", logger="cbm-api"):
            r = _post_nq(c, secret, {"query_type": "facility_search", "organisms": ["anthrax"]})
        assert r.status_code == 200
        assert "zebra" not in caplog.text
        assert "classified as facility_search" in caplog.text
        assert f"({len(secret)} chars)" in caplog.text

    def test_question_not_logged_on_failure(self, client, caplog):
        c, _ = client
        with caplog.at_level("INFO", logger="cbm-api"):
            r = _post_nq(c, "zebra secret", "not json")
        assert r.status_code == 500
        assert "zebra" not in caplog.text

    def test_non_object_reply_is_treated_as_unknown(self, client):
        c, _ = client
        r = _post_nq(c, "anthrax labs", '["facility_search"]')
        assert r.status_code == 200
        assert r.json()["query_type"] == "unknown"


# ── Reviewer notes are visible to the reviewer only ─────────────────────────


def _entity_rows(pool):
    from tests.test_api import _setup_cursor

    cur = _setup_cursor(pool)
    cur.fetchone.return_value = {
        "canonical_facility_id": "DEU_001",
        "canonical_name": "Example",
        "country_iso3": "DEU",
        "all_names": ["Example"],
        "years_declared": [2024],
        "latest_containment": "BSL-3",
        "latest_area_m2": 100,
        "country_name": "Germany",
    }
    cur.fetchall.return_value = [
        {
            "year": 2024,
            "document_id": 1,
            "facility_name": "Example",
            "source_url": None,
            "flagged_for_review": True,
            "flag_note": "internal reviewer note",
        }
    ]


class TestReviewNotesPrivate:
    def test_public_visitor_sees_no_flag_or_note(self, client):
        c, pool = client
        _entity_rows(pool)
        r = c.get("/api/entity/DEU_001")
        assert r.status_code == 200
        rec = r.json()["year_records"][0]
        assert "flag_note" not in rec
        assert "flagged_for_review" not in rec
        assert "internal reviewer note" not in r.text

    def test_wrong_key_sees_no_note(self, client):
        c, pool = client
        _entity_rows(pool)
        r = c.get("/api/entity/DEU_001", headers={"X-Review-Key": "wrong"})
        assert r.status_code == 200
        assert "internal reviewer note" not in r.text

    def test_reviewer_sees_flag_and_note_uncached(self, client):
        c, pool = client
        _entity_rows(pool)
        r = c.get("/api/entity/DEU_001", headers={"X-Review-Key": REVIEW_KEY})
        assert r.status_code == 200
        rec = r.json()["year_records"][0]
        assert rec["flagged_for_review"] is True
        assert rec["flag_note"] == "internal reviewer note"
        assert r.headers["cache-control"] == "private, no-store"
