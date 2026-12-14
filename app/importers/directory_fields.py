"""Shared field checks for Data imports. Keep in sync with guard_data_fields.sql."""
import re

_NON_CITY = frozenset({
    'cardiac cath', 'cardiac cath lab', 'cath lab', 'intensive care', 'emergency department',
    'emergency room', 'medical surgical', 'operating room', 'internal medicine',
    'family medicine', 'registered nurse', 'travel nurse', 'medical assistant',
    'licensed practical nurse', 'nurse practitioner', 'critical care',
    'labor and delivery', 'med surg', 'icu', 'nicu', 'picu', 'telemetry', 'dialysis',
    'radiology', 'oncology', 'nursing', 'rn', 'lpn', 'physical therapy',
    'pharmacy technician', 'work experience', 'professional summary', 'curriculum vitae',
    'bachelor of science', 'long term care', 'nursing assistant', 'patient care',
    'medical center', 'certifications', 'resume', 'nursing home', 'contact information',
    'surgery', 'emergency medicine', 'emergency services', 'pediatrics', 'hospital',
    'cardiology', 'patient care technician', 'registered nurse rn', 'education',
    'professional experience', 'employment history', 'clinical experience', 'employment',
    'certification', 'objective', 'licensed vocational nurse', 'psychiatry', 'obstetrics',
    'respiratory therapy', 'rehabilitation', 'healthcare', 'neurology',
    'operating theatre', 'cardiac intensive care', 'medical surgical unit', 'home health',
    'surgical services', 'cardiac catheterization', 'critical care unit',
    'critical care nurse', 'intensive care unit',
})


def is_clinical_city_label(value: str | None) -> bool:
    return re.sub(r"[^a-z]+", " ", (value or "").lower()).strip() in _NON_CITY


def split_license_name(full: str) -> tuple[str, str, str]:
    """Preserve middle names and strip suffixes before handling surname-first rows."""
    full = " ".join(full.split())
    full = re.sub(r"(?i),\s*(?:ph\.?d\.?|lpcc|acnp-bc)$", "", full)
    if "," in full:
        surname, given = full.split(",", 1)
        full = f"{given.strip()} {surname.strip()}".strip()
    parts = full.split(None, 1)
    if len(parts) != 2 or re.search(r"[0-9@<>|_=]", full):
        return "", "", full
    return parts[0], parts[1], full
