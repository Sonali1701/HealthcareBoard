"""Regression checks for person labels, active listings and pagination."""
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from sqlalchemy import create_engine, event

from app.importers.parsing import _guess_name, is_real_name
from app.routers import provider_directory as directory


@pytest.mark.parametrize("first,last", [
    ("Cardiac", "Cath"), ("Long Term", "Care"), ("Jane", "PMHNP-BC"),
    ("First Name", "Smith"), ("Patient", "Records"), ("Jane", "LCSW"),
])
def test_labels_cannot_become_person_names(first, last):
    assert not is_real_name(first, last)


@pytest.mark.parametrize("last", ["Long", "West", "Bachelor", "Colon", "Cath"])
def test_real_surname_not_rejected_by_partial_match(last):
    assert is_real_name("Jane", last)


@pytest.mark.parametrize("suffix", ["PMHNP-BC", "AGACNP-BC", "FNP-C", "LCSW", "RPh"])
def test_header_uses_name_before_credential(suffix):
    assert _guess_name(f"Cardiac Cath\nJane E. Example, {suffix}", Path("x.pdf")) == ("Jane", "Example")


def test_active_page_uses_one_query_and_never_counts_held_rows():
    db = create_engine("sqlite://")
    with db.begin() as conn:
        conn.exec_driver_sql("""CREATE TABLE provider_directory (
            npi TEXT, first_name TEXT, middle_name TEXT, last_name TEXT, credential TEXT,
            status TEXT, specialty TEXT, taxonomy_code TEXT, city TEXT, state_code TEXT, zip_code TEXT)""")
        conn.exec_driver_sql("""INSERT INTO provider_directory (npi, last_name, status, state_code)
            VALUES ('1','Example','ACTIVE','TX'),('2','Smith','ACTIVE','TX'),
            ('3','Other','REVIEW_HOLD','TX')""")
    statements = []
    event.listen(db, "before_cursor_execute", lambda *args: statements.append(args[2]))
    user = SimpleNamespace(role=SimpleNamespace(value="recruiter"))
    args = dict(q=None, specialty=None, state_code="TX", zip=None, radius_mi=None, limit=1)
    with patch.object(directory, "_engine_or_503", return_value=db):
        first = directory.search_provider_directory(user, **args, offset=0)
        assert len(statements) == 1
        assert first["estimate_is_lower_bound"] and first["estimated_total"] == 2
        last = directory.search_provider_directory(user, **args, offset=1)
        assert not last["has_next"] and last["total"] == 2
        exact = directory.search_provider_directory(user, **args, offset=0, count=True)
        assert exact["total"] == 2 and not exact["estimate_is_lower_bound"]
        assert directory.provider_directory_facets(user)["estimated_total"] == 2


def test_zip_center_cache_does_not_cross_databases():
    for lat in (40, 42):
        with create_engine("sqlite://").begin() as conn:
            conn.exec_driver_sql("CREATE TABLE zip_centroids (zip TEXT, lat REAL, lng REAL)")
            conn.exec_driver_sql("INSERT INTO zip_centroids VALUES ('10001', ?, -74)", (lat,))
            assert directory._zip_center(conn, "10001") == (lat, -74)
            assert directory._zip_center(conn, "00000") is None
            conn.exec_driver_sql("DROP TABLE zip_centroids")
            assert directory._zip_center(conn, "10001") == (lat, -74)
