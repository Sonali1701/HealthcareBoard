from app.importers.directory_fields import is_clinical_city_label, split_license_name
from app.importers.parsing import _title_city, is_real_name


def test_license_suffix_is_not_a_first_name():
    for suffix in ("Ph.D.", "LPCC", "ACNP-BC"):
        assert split_license_name(f"Alex J. Taylor, {suffix}") == (
            "Alex", "J. Taylor", "Alex J. Taylor"
        )
    assert split_license_name("Taylor, Alex J., Ph.D.") == ("Alex", "J. Taylor", "Alex J. Taylor")
    assert split_license_name("Taylor, Alex") == ("Alex", "Taylor", "Alex Taylor")
    assert split_license_name("Taylor, Ph.D.")[:2] == ("", "")


def test_do_not_guess_malformed_names():
    for mark in "_@=<>|":
        assert not is_real_name("Alex" + mark, "Taylor")
        assert not is_real_name("Alex", mark + "Taylor")
        assert split_license_name(f"Alex {mark} Taylor")[:2] == ("", "")
    assert is_real_name("Anne-Marie", "O'Neil")


def test_clinical_labels_are_not_cities():
    for city in ("Cardiac Cath Lab", " Med-Surg ", "LPN", "Registered Nurse", "ICU", "Education"):
        assert is_clinical_city_label(city)
        assert _title_city(city) is None
    assert not is_clinical_city_label("Nursing Hills")
    assert _title_city("New York") == "New York"


def test_role_filters_include_new_categories():
    from app.routers.recovered_data import _CATEGORIES
    assert {"Healthcare Administration & Support", "Integrative Health"} <= set(_CATEGORIES)
