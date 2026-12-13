"""Regression tests for Data and Provider search interpretation."""
from app.routers import provider_directory as directory
from app.routers import recovered_data as data


def provider_filters(query, **options):
    args = dict(specialty=None, state_code=None, zip_code=None, radius_mi=None, center=None)
    return directory._conditions(q=query, **{**args, **options})


def test_uppercase_name_is_not_a_credential():
    for kind in ("profile", "license"):
        params = {}
        assert "ILIKE" in data._search_clause(kind, "SMITH", params)
        assert params == {"term": "%SMITH%"}
    assert provider_filters("SMITH") == provider_filters("smith")


def test_dropdown_is_exact_and_copilot_can_still_search_fragments():
    args = ("", "Nursing", "ICU", "TX", "", None, "", "", "")
    clauses, params = data._conditions(*args, specialty_exact=True)
    assert "specialty = :specialty" in clauses
    assert "review_status <> 'rejected'" in clauses
    assert params == {"category": "Nursing", "specialty": "ICU", "state_code": "TX"}
    clauses, params = data._conditions(*args)
    assert "specialty ILIKE :specialty" in clauses
    assert params["specialty"] == "%ICU%"


def test_unit_search_uses_word_boundaries():
    params = {}
    assert data._search_clause("profile", "icu", params) == "specialty ~* :unit"
    assert params == {"unit": r"\mICU\M"}


def test_source_specific_filters_keep_profile_screen_and_reject_hidden_records():
    for kind in ("profile", "license"):
        clauses, _ = data._conditions("", "", "", "", "", None, "", "", "", kind=kind)
        assert "review_status <> 'rejected'" in clauses
        assert any("New_provider_resume_screen" in c for c in clauses) == (kind == "profile")


def test_role_lookup_is_case_insensitive_and_separates_advanced_practice():
    for kind in ("profile", "license"):
        for query in ("rn", "Registered Nurse", "RN"):
            params = {}
            clause = data._search_clause(kind, query, params)
            assert "job_category = 'Nursing'" in clause
            assert params["code"] == "RN"
            if kind == "license":
                assert "registered nurse" in params["role_pattern"]
            else:
                assert "REGISTERED NURSE" in params["titles"]
    assert provider_filters("rn") == provider_filters("Registered Nurse")


def test_literal_wildcards_are_escaped():
    params = {}
    data._search_clause("profile", "abc_%", params)
    assert params["term"] == r"%abc\_\%%"
    _, params = provider_filters("abc_%")
    assert params["q0_name"] == r"abc\_\%%"


def test_npi_lookup_is_exact():
    number = "1234567893"
    params = {}
    assert data._search_clause("profile", number, params) == "npi_number = :npi"
    assert data._search_clause("license", number, {}) == "FALSE"
    clause, p = provider_filters(number)
    assert "p.npi = :npi" in clause
    assert p == params == {"npi": number}


def test_cardiology_search_uses_specialty_and_preserves_state_and_visibility():
    sql, params = provider_filters("Cardiology", state_code="NY")
    assert "p.status = 'ACTIVE'" in sql
    assert "p.specialty" in sql and "credential" not in sql
    assert params["state_code"] == "NY"
    assert params["cardiovascular"] == "%cardiovascular disease%"
    assert provider_filters("cardiologist", state_code="NY") == (sql, params)


def test_unknown_radius_center_does_not_expand_to_everywhere():
    sql, _ = provider_filters("RN", zip_code="00000", radius_mi=10)
    assert "FALSE" in sql
