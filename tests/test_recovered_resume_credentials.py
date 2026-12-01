from pathlib import Path

from app.importers.parsing import parse_resume


def parsed(text: str) -> dict:
    return parse_resume(text, Path("source.txt"))


def test_pharmacist_in_maryland_is_not_assigned_md():
    result = parsed("Alex Tucker\nPharmacist - Baltimore, MD\n"
                    "Certifications & Licensure\nMD State Medical License")
    assert result["profession_type"] == "Pharmacist"


def test_physician_assistant_is_not_assigned_md():
    result = parsed("Amy Smith PA PA-C\nGastroenterology, Oakland, CA\n"
                    "Summary\nA certified physician assistant")
    assert result["profession_type"] == "PA-C"


def test_structured_name_discards_honorific_and_company_suffix():
    result = parsed("Dr. John Smith MD, INC\nInternal Medicine, Miami, FL\n"
                    "Certifications & Licensure\nFL State Medical License")
    assert (result["first_name"], result["last_name"]) == ("John", "Smith")
    assert result["profession_type"] == "MD"


def test_structured_name_without_degree_does_not_default_to_md():
    result = parsed("Mrs. Cristie Pellegrini BS PHARMACY\n"
                    "Pharmacist - Santa Rosa, CA\nProvider Information\n"
                    "Certifications & Licensure")
    assert (result["first_name"], result["last_name"]) == ("Cristie", "Pellegrini")
    assert result["profession_type"] == "Pharmacist"


def test_dotted_dmd_is_not_read_as_md():
    result = parsed("Dr. Zaida Pea-Alvarado D.M.D.\n"
                    "Dentist - General Practice, Orocovis, PR\n"
                    "Provider Information\nCredential: D.M.D.")
    assert result["profession_type"] == "DMD"
    assert result["first_name"] == "Zaida"


def test_junior_suffix_is_not_used_as_surname():
    result = parsed("Danny Joseph Eason Jr. CRNA\n"
                    "Certified Registered Nurse Anesthetist, Portsmouth, VA\n"
                    "Certifications & Licensure")
    assert (result["first_name"], result["last_name"]) == ("Danny", "Eason")
    assert result["profession_type"] == "CRNA"
