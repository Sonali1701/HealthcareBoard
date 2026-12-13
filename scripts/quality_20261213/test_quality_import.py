from scripts.import_npi_provider_directory_20261112 import parse_source_row


def parse(code, label, last="Example"):
    row = dict(npi="1234567893", first_name="Alex", last_name=last,
               status="ACTIVE", specialty=label, taxonomy_code=code,
               city="New York", state="NY", zip="10001")
    return parse_source_row(row, {"10001": (40.75, -73.99)})


def test_exclude_organization_and_unrelated_work():
    for code, label in [("251E00000X", "Home Health Agency"),
                        ("172A00000X", "Driver"), ("174M00000X", "Veterinarian")]:
        assert "not_an_approved_individual_role" in parse(code, label)[1]
    assert "organization_name" in parse("163W00000X", "Registered Nurse", "Example LLC")[1]


def test_prevent_specialty_conflicts():
    assert "specialty_taxonomy_mismatch" in parse("163W00000X", "Dentist")[1]
    assert parse("207Q00000X", "Family Medicine")[0][7] == "Family Medicine Physician"


def test_preserve_individual_healthcare_roles():
    for code, label in [("163W00000X", "Registered Nurse"),
                        ("3747P1801X", "Personal Care Attendant"),
                        ("390200000X", "Student in an Organized Health Care Education/Training Program")]:
        assert parse(code, label)[1] == []


def test_directory_facets_and_total_exclude_holds():
    from types import SimpleNamespace
    from unittest.mock import patch
    from sqlalchemy import create_engine
    from app.routers import provider_directory as route

    engine = create_engine("sqlite://")
    with engine.begin() as con:
        con.exec_driver_sql("CREATE TABLE provider_directory (specialty TEXT, state_code TEXT, status TEXT)")
        con.exec_driver_sql(
            "INSERT INTO provider_directory VALUES "
            "('Registered Nurse','MA','ACTIVE'),('Registered Nurse','MA','ACTIVE'),"
            "('Driver','NY','REVIEW_HOLD')"
        )
    user = SimpleNamespace(role=SimpleNamespace(value="recruiter"))
    with patch.object(route, "_engine_or_503", return_value=engine):
        result = route.provider_directory_facets(user)
    assert result["specialties"] == ["Registered Nurse"]
    assert result["states"] == ["MA"]
    assert result["estimated_total"] == 2
    engine.dispose()
