"""Read-only recruiter API for the separate NPI-backed provider directory."""
from __future__ import annotations

import json
import math
import re
import time
from pathlib import Path
from threading import Lock

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import bindparam, create_engine, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import SQLAlchemyError

from ..config import settings
from ..deps import CurrentUser, DbSession
from ..models import ProviderDirectoryContactLookupJob
from ..services import quick_sourcer, team_access

router = APIRouter(prefix="/api/provider-directory", tags=["provider-directory"])
_ZIP = re.compile(r"^\d{5}$")
_STATE = re.compile(r"^[A-Z]{2}$")
# Short codes must be resolved before broad text matching: RN must not match
# letters inside "Internal Medicine", and MD must not match a person's name.
_CREDENTIAL_SEARCHES = frozenset({
    "MD", "DO", "RN", "NP", "FNP", "LPN", "LVN", "CNA", "PA", "CRNA",
    "CNM", "DNP", "DPT", "PT", "OT", "DDS", "DMD", "DPM", "PHARMD",
    "RPH", "PHD", "PA-C", "APRN", "APN", "ARNP", "CRNP", "FNP-C",
    "CPNP", "PMHNP-BC", "LCSW", "LCSW-C", "LMSW", "LLMSW", "LICSW",
    "LISW", "MSW", "LPC", "LPCC", "LCPC", "LMHC", "LMFT", "MFT",
    "LAC", "BCBA", "RBT", "COTA", "OTR/L", "RDH", "ATC", "AUD",
    "OD", "DC", "PSYD", "LMT", "MBBS", "RDN", "RPT", "APNP",
    "FNP-BC", "NP-C", "CCC-SLP", "LSW", "COTA/L", "CPHT",
})
_COMPACT_CREDENTIAL_SEARCHES = {
    re.sub(r"[^A-Z0-9]", "", code): code for code in _CREDENTIAL_SEARCHES
}
# Generated from column D of the supplied NPI credential inventory. A keyword
# may intentionally map to multiple recorded credential values when the source
# sheet associates it with multiple credentials.
_CREDENTIAL_KEYWORDS = json.loads(
    (Path(__file__).resolve().parents[1] / "data" /
     "npi_credential_keyword_map.json").read_text(encoding="utf-8")
)
# These aliases describe professions in the NPI taxonomy. A credential alone
# is not enough to identify a profession: RN appears on some NP and CRNA rows.
# Prefixes include the taxonomy's specialty variants; codes select one role.
_ROLE_SEARCHES = {
    "rn": ("prefix", "163W"), "registered nurse": ("prefix", "163W"),
    "registered nurses": ("prefix", "163W"),
    "np": ("prefix", "363L"), "nurse practitioner": ("prefix", "363L"),
    "nurse practitioners": ("prefix", "363L"),
    "fnp": ("code", "363LF0000X"),
    "family nurse practitioner": ("code", "363LF0000X"),
    "pa": ("prefix", "363A"), "physician assistant": ("prefix", "363A"),
    "crna": ("code", "367500000X"),
    "certified registered nurse anesthetist": ("code", "367500000X"),
    "nurse anesthetist": ("code", "367500000X"),
    "lpn": ("prefix", "164W"), "licensed practical nurse": ("prefix", "164W"),
    "lvn": ("prefix", "164X"), "licensed vocational nurse": ("prefix", "164X"),
    "pt": ("prefix", "2251"), "physical therapist": ("prefix", "2251"),
    "ot": ("prefix", "225X"), "occupational therapist": ("prefix", "225X"),
    "pta": ("prefix", "2252"),
    "physical therapy assistant": ("prefix", "2252"),
    "physical therapist assistant": ("prefix", "2252"),
    "ota": ("prefix", "224Z"),
    "occupational therapy assistant": ("prefix", "224Z"),
    "slp": ("prefix", "235Z"),
    "speech language pathologist": ("prefix", "235Z"),
    "slpa": ("code", "2355S0801X"),
    "speech language assistant": ("code", "2355S0801X"),
    "rrt": ("prefix", "2279"),
    "registered respiratory therapist": ("prefix", "2279"),
    "crt": ("prefix", "2278"),
    "certified respiratory therapist": ("prefix", "2278"),
    "rd": ("prefix", "133V"),
    "registered dietitian": ("prefix", "133V"),
    "nnp": ("code", "363LN0000X"),
    "neonatal nurse practitioner": ("code", "363LN0000X"),
    "pnp": ("code", "363LP0200X"),
    "pediatric nurse practitioner": ("code", "363LP0200X"),
    "pmhnp": ("code", "363LP0808X"),
    "psychiatric mental health nurse practitioner": ("code", "363LP0808X"),
    "psychiatric nurse practitioner": ("code", "363LP0808X"),
    "pharm tech": ("code", "183700000X"),
    "pharmacy technician": ("code", "183700000X"),
    "cns": ("prefix", "364S"),
    "clinical nurse specialist": ("prefix", "364S"),
    # EMT has two taxonomy codes. The nearby 146L/146E/146D codes are
    # paramedics and emergency attendants, not emergency medical technicians.
    "emt": ("codes", ("146N00000X", "146M00000X")),
    "emergency medical technician": ("codes", ("146N00000X", "146M00000X")),
    "emt b": ("code", "146N00000X"),
    "basic emergency medical technician": ("code", "146N00000X"),
    "emt i": ("code", "146M00000X"),
    "intermediate emergency medical technician": ("code", "146M00000X"),
}
_CREDENTIAL_PHRASES = {
    "certified nursing assistant": "CNA",
    "certified nurse midwife": "CNM",
    "licensed clinical social worker": "LCSW",
    "licensed professional counselor": "LPC",
    "board certified behavior analyst": "BCBA",
    "registered behavior technician": "RBT",
    "registered dental hygienist": "RDH",
    # Specific expansions from the supplied credential-keyword workbook.
    # Broad words such as "doctor", "nurse", "therapist" and "rehab" are
    # deliberately excluded: several credentials share those keywords.
    "doctor of medicine": "MD",
    "doctor of osteopathic medicine": "DO",
    "doctor of dental surgery": "DDS",
    "doctor of dental medicine": "DMD",
    "doctor of pharmacy": "PHARMD",
    "doctor of physical therapy": "DPT",
    "doctor of chiropractic": "DC",
    "doctor of optometry": "OD",
    "doctor of podiatric medicine": "DPM",
    "doctor of audiology": "AUD",
    "doctor of psychology": "PSYD",
    "doctor of nursing practice": "DNP",
    "doctor of philosophy": "PHD",
    "registered pharmacist": "RPH",
    "certified physician assistant": "PA-C",
    "physician assistant certified": "PA-C",
    "licensed master social worker": "LMSW",
    "licensed marriage and family therapist": "LMFT",
    "licensed mental health counselor": "LMHC",
    "licensed professional clinical counselor": "LPCC",
    "licensed independent clinical social worker": "LICSW",
    "licensed massage therapist": "LMT",
    "certified occupational therapy assistant": "COTA",
    "certified athletic trainer": "ATC",
    "certified pharmacy technician": "CPHT",
    "certified pediatric nurse practitioner": "CPNP",
    "certificate of clinical competence in speech language pathology": "CCC-SLP",
    "family nurse practitioner board certified": "FNP-BC",
    "nurse practitioner certified": "NP-C",
}


def _search_role(q: str | None) -> tuple[str, str | tuple[str, ...]] | None:
    if not q:
        return None
    phrase = re.sub(r"[\s/-]+", " ", q.casefold()).strip()
    return _ROLE_SEARCHES.get(phrase) or _ROLE_SEARCHES.get(
        re.sub(r"[^a-z0-9]", "", phrase)
    )


def _normalize_credential_keyword(q: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", q.casefold()).strip()


def _search_credential(q: str | None) -> tuple[str, ...]:
    if not q:
        return ()
    phrase = _normalize_credential_keyword(q)
    # Single-character items in the source keyword column are mostly initials
    # and import noise; keep one-letter searches available for name lookup.
    if len(phrase) < 2:
        return ()
    mapped = _CREDENTIAL_KEYWORDS.get(phrase)
    if mapped:
        return tuple(mapped)
    # Keep hand-curated role/credential phrases that are intentionally more
    # precise than the workbook's broad resume keyword lists.
    curated_phrase = re.sub(r"[\s/-]+", " ", q.casefold()).strip()
    curated = _CREDENTIAL_PHRASES.get(curated_phrase)
    if curated:
        return (curated,)
    compact = re.sub(r"[^A-Z0-9]", "", q.upper())
    direct = _COMPACT_CREDENTIAL_SEARCHES.get(compact)
    if direct:
        return (direct,)
    return ()


class DirectoryContactLookupRequest(BaseModel):
    npis: list[str] = Field(min_length=1, max_length=20)


class DirectoryCopilotQuery(BaseModel):
    message: str = Field(min_length=1, max_length=500)
    context: dict | None = None


_AI_FILLER = frozenset({
    "find", "show", "me", "providers", "provider", "people", "candidates",
    "candidate", "in", "near", "from", "with", "who", "have", "has",
    "the", "a", "an", "and", "of", "for", "only", "please", "search",
    "year", "years", "experience", "experienced", "at", "least", "over",
    "under", "within", "miles", "mile", "mi", "licensed", "license",
    "specialist", "specialists", "clinician", "clinicians", "need", "want",
    "looking", "doctors", "doctor", "physician", "physicians",
})
_AI_SPECIALTY_ALIASES = {"icu": "critical care", "er": "emergency"}
_AI_QUERY_ALIASES = {
    "cardiologist": "cardio", "cardiologists": "cardio",
    "hematologist": "hematology", "hematologists": "hematology",
    "oncologist": "oncology", "oncologists": "oncology",
}


def _copilot_directory_filters(message: str, context: dict | None = None) -> tuple[dict, list[str]]:
    """Extract only fields the NPI directory can actually verify."""
    from .profiles import _STATE_NAMES, _copilot_rule_filters

    parsed = _copilot_rule_filters(message)
    prior = context if isinstance(context, dict) else {}
    filters = {key: prior[key] for key in ("q", "state_code", "zip", "radius_mi", "specialty_text")
               if prior.get(key)}
    if re.search(r"\b(new search|start over|reset|clear filters)\b", message, re.I):
        filters.clear()
    for key in ("state_code", "zip", "radius_mi"):
        if parsed.get(key):
            filters[key] = parsed[key]

    lowered = message.casefold()
    role = next((phrase for phrase in sorted(_ROLE_SEARCHES, key=len, reverse=True)
                 if re.search(r"(?<!\w)" + re.escape(phrase) + r"s?(?!\w)", lowered)), None)
    if role is None and re.search(r"\bnurses?\b", lowered):
        role = "registered nurse"
    credential = parsed.get("license_title")
    if role:
        filters["q"] = role
    elif credential:
        filters["q"] = credential
    else:
        if filters.get("state_code"):
            for state_name, state_code in _STATE_NAMES.items():
                if state_code == filters["state_code"]:
                    lowered = re.sub(r"\b" + re.escape(state_name) + r"\b", " ", lowered)
            lowered = re.sub(r"(?<!\w)" + re.escape(filters["state_code"].casefold()) +
                             r"(?!\w)", " ", lowered)
        terms = [_AI_QUERY_ALIASES.get(word, word)
                 for word in re.findall(r"[a-z][a-z/-]+", lowered)
                 if word not in _AI_FILLER and word not in {"nurses", "nurse"}]
        if terms:
            filters["q"] = " ".join(terms[:4])
        elif "nurse" in lowered or "nurses" in lowered:
            filters["q"] = "nurse"
        elif re.search(r"\b(?:doctors?|physicians?)\b", lowered):
            filters["q"] = "physician"

    # A role can coexist with a specialty in natural language. The standard
    # provider search has one text box, so apply the extra specialty here.
    specialty_terms = []
    if role:
        remaining = re.sub(r"(?<!\w)" + re.escape(role) + r"s?(?!\w)", " ", lowered)
        for state_name in sorted(_STATE_NAMES, key=len, reverse=True):
            remaining = re.sub(r"\b" + re.escape(state_name) + r"\b", " ", remaining)
        specialty_terms = [word for word in re.findall(r"[a-z][a-z/-]+", remaining)
                           if word not in _AI_FILLER and word not in {"nurses", "nurse"}
                           and word.upper() != filters.get("state_code")]
    if specialty_terms:
        filters["specialty_text"] = " ".join(
            _AI_SPECIALTY_ALIASES.get(term, term) for term in specialty_terms[:3])
    elif role:
        filters.pop("specialty_text", None)

    unsupported = []
    if parsed.get("min_experience") is not None or parsed.get("max_experience") is not None:
        unsupported.append("years of experience")
    if parsed.get("contact_available"):
        unsupported.append("contact availability")
    if parsed.get("resume_status"):
        unsupported.append("resume availability")
    if parsed.get("licensed_state") or parsed.get("compact"):
        unsupported.append("license eligibility")
    if parsed.get("travel_experience") or parsed.get("worked_at"):
        unsupported.append("work history")
    if parsed.get("city") and not filters.get("zip"):
        unsupported.append("city distance (enter a ZIP for radius search)")
    return filters, unsupported


def _contact_lookup_payload(job: ProviderDirectoryContactLookupJob) -> dict:
    payload = {
        "job_id": job.job_id, "npi": job.npi, "status": job.status,
        "found": job.found, "detail": job.detail, "source": job.source,
        "credits_charged": job.credits_charged,
        "credits_remaining": job.credits_remaining,
    }
    # Contact values are only returned on a completed job and only to its owner.
    if job.status == "completed":
        payload.update({"email": job.email, "phone": job.phone})
    return payload


def _normalized_database_url(raw: str):
    if raw.startswith("postgres://"):
        raw = "postgresql+psycopg://" + raw[len("postgres://"):]
    elif raw.startswith("postgresql://"):
        raw = "postgresql+psycopg://" + raw[len("postgresql://"):]
    return make_url(raw)


def _directory_engine():
    """Use an explicit directory URL, or the app's Neon role on its new DB."""
    raw = settings.provider_directory_database_url or settings.database_url
    url = _normalized_database_url(raw)
    if url.get_backend_name() != "postgresql":
        return None
    if not settings.provider_directory_database_url:
        url = url.set(database=settings.provider_directory_database_name)
    return create_engine(
        url,
        pool_pre_ping=True,
        pool_recycle=180,
        pool_size=5,
        max_overflow=10,
        connect_args={"connect_timeout": 10, "keepalives": 1,
                      "keepalives_idle": 30, "keepalives_interval": 10,
                      "keepalives_count": 5},
    )


_engine = _directory_engine()


def _authorize(user: CurrentUser) -> None:
    if user.role.value not in {"recruiter", "admin"}:
        raise HTTPException(status_code=403, detail="Providers are available to recruiters only")


_SPECIALTY_QUERIES = frozenset({
    "allergy", "anesthesiology", "cardiology", "cardiovascular disease",
    "dermatology", "emergency medicine", "endocrinology", "family medicine",
    "gastroenterology", "general surgery", "geriatrics", "hematology",
    "hospitalist", "infectious disease", "internal medicine", "nephrology",
    "neurology", "neurosurgery", "obstetrics", "oncology", "ophthalmology",
    "orthopedic surgery", "otolaryngology", "pathology", "pediatrics",
    "psychiatry", "pulmonology", "radiology", "rheumatology", "urology",
})


def _conditions(*, q: str | None, specialty: str | None,
                state_code: str | None, zip_code: str | None,
                radius_mi: float | None, center: tuple[float, float] | None):
    clauses = ["p.status = 'ACTIVE'"]
    params: dict[str, object] = {}
    if specialty:
        clauses.append("p.specialty = :specialty")
        params["specialty"] = specialty
    if state_code:
        clauses.append("p.state_code = :state_code")
        params["state_code"] = state_code
    if zip_code and radius_mi is None:
        clauses.append("p.zip_code = :zip_code")
        params["zip_code"] = zip_code
    q = (q or "").strip()
    # Treat LIKE metacharacters literally, even when removing punctuation
    # would turn the input into a known workbook alias.
    literal_search = any(ch in q for ch in "%_\\")
    role = None if literal_search else _search_role(q)
    credential_query = () if literal_search else _search_credential(q)
    phrase = " ".join(q.casefold().split())
    if re.fullmatch(r"[0-9]{10}", q):
        clauses.append("p.npi = :npi")
        params["npi"] = q
    elif phrase in _SPECIALTY_QUERIES or phrase == "cardiologist":
        # The credential workbook also contains specialty words such as
        # cardiology. A credential search alone can silently return no rows.
        if phrase in ("cardiology", "cardiologist"):
            clauses.append("(lower(p.specialty) LIKE :cardiology OR lower(p.specialty) LIKE :cardiovascular)")
            params.update(cardiology="%cardiology%", cardiovascular="%cardiovascular disease%")
        else:
            clauses.append("lower(p.specialty) LIKE :clinical_field")
            params["clinical_field"] = "%" + phrase + "%"
    elif role:
        kind, value = role
        if kind == "prefix":
            clauses.append("left(p.taxonomy_code, 4) = :role_prefix")
            params["role_prefix"] = value
        elif kind == "codes":
            clauses.append("p.taxonomy_code IN (:role_code_0, :role_code_1)")
            params["role_code_0"], params["role_code_1"] = value
        else:
            clauses.append("p.taxonomy_code = :role_code")
            params["role_code"] = value
    elif credential_query and not (len(q) > 4 and q.isalpha()
                                   and q.upper() not in _CREDENTIAL_SEARCHES
                                   and credential_query == (q.upper(),)):
        clauses.append("upper(btrim(p.credential)) = ANY(:credentials)")
        params["credentials"] = list(credential_query)
    elif q:
        for index, token in enumerate(q.strip().split()[:6]):
            key = f"q{index}"
            # Two-letter fragments are too broad for an infix specialty match.
            # For example, RN occurs inside "Internal" and pulls in physicians.
            literal = token.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            specialty_match = (literal.casefold() + "%" if len(token) < 3
                               else "%" + literal.casefold() + "%")
            clauses.append(
                f"(lower(p.first_name) LIKE :{key}_name "
                f"OR lower(p.middle_name) LIKE :{key}_name "
                f"OR lower(p.last_name) LIKE :{key}_name "
                f"OR lower(p.specialty) LIKE :{key}_text "
                f"OR lower(p.city) LIKE :{key}_name "
                f"OR p.npi LIKE :{key}_npi "
                f"OR p.taxonomy_code LIKE :{key}_npi)"
            )
            params[f"{key}_name"] = literal.casefold() + "%"
            params[f"{key}_text"] = specialty_match
            params[f"{key}_npi"] = literal.upper() + "%"
    if radius_mi is not None and zip_code:
        if center is None:
            clauses.append("FALSE")
        else:
            lat, lng = center
            lat_delta = radius_mi / 69.0
            cos_lat = max(0.01, abs(math.cos(math.radians(lat))))
            lng_delta = min(180.0, radius_mi / (69.0 * cos_lat))
            clauses.extend((
                "p.lat BETWEEN :min_lat AND :max_lat",
                "p.lng BETWEEN :min_lng AND :max_lng",
                "(3958.7613 * acos(least(1.0, greatest(-1.0, "
                "cos(radians(:center_lat)) * cos(radians(p.lat)) * "
                "cos(radians(p.lng - :center_lng)) + "
                "sin(radians(:center_lat)) * sin(radians(p.lat)))))) <= :radius_mi",
            ))
            params.update({
                "min_lat": lat - lat_delta, "max_lat": lat + lat_delta,
                "min_lng": lng - lng_delta, "max_lng": lng + lng_delta,
                "center_lat": lat, "center_lng": lng,
                "radius_mi": radius_mi,
            })
    return " AND ".join(clauses), params


def _engine_or_503():
    if _engine is None:
        raise HTTPException(status_code=503, detail="NPI provider directory is not configured")
    return _engine


def _indexed_expression_estimate(conn, index_name: str, column: str,
                                 value: str) -> int | None:
    """Use a partial index's sampled frequency for a fast role/degree estimate.

    PostgreSQL's EXPLAIN gives the same default row estimate for every value
    of this expression, even after ANALYZE. The index statistics preserve the
    distinct frequencies of common values without counting millions of
    matching rows on every page request.
    """
    return conn.execute(text("""
        SELECT round((s.most_common_freqs[
            array_position(s.most_common_vals::text::text[], :value)
        ] * c.reltuples)::numeric)::bigint
        FROM pg_stats s
        JOIN pg_class c
          ON c.oid = to_regclass(:index_name)
        WHERE s.schemaname = current_schema()
          AND s.tablename = :index_name
          AND s.attname = :column
    """), {"index_name": index_name, "column": column,
           "value": value}).scalar_one_or_none()


@router.get("")
def search_provider_directory(
    user: CurrentUser,
    q: str | None = Query(None, max_length=120),
    specialty: str | None = Query(None, max_length=160),
    state_code: str | None = Query(None, min_length=2, max_length=2),
    zip: str | None = Query(None, min_length=5, max_length=5),
    radius_mi: float | None = Query(None, ge=5, le=250),
    count: bool = False,
    limit: int = Query(60, ge=1, le=100),
    offset: int = Query(0, ge=0, le=1000000),
):
    _authorize(user)
    if state_code and not _STATE.fullmatch(state_code.upper()):
        raise HTTPException(status_code=422, detail="Use a two-letter state code")
    if zip and not _ZIP.fullmatch(zip):
        raise HTTPException(status_code=422, detail="Use a five-digit ZIP code")
    if radius_mi is not None and not zip:
        raise HTTPException(status_code=422, detail="A ZIP code is required for distance search")

    engine = _engine_or_503()
    try:
        with engine.connect() as conn:
            center = None
            if zip and radius_mi is not None:
                point = conn.execute(text(
                    "SELECT lat, lng FROM zip_centroids WHERE zip = :zip"
                ), {"zip": zip}).first()
                center = (float(point.lat), float(point.lng)) if point else None
            where, params = _conditions(
                q=q, specialty=specialty, state_code=state_code.upper() if state_code else None,
                zip_code=zip, radius_mi=radius_mi, center=center,
            )
            rows = conn.execute(text(f"""
                SELECT npi, first_name, middle_name, last_name, credential,
                       status, specialty, taxonomy_code, city, state_code,
                       zip_code
                FROM provider_directory p
                WHERE {where}
                ORDER BY lower(last_name), lower(first_name), npi
                LIMIT :take OFFSET :offset
            """), {**params, "take": limit + 1, "offset": offset}).mappings().all()
            has_next = len(rows) > limit
            items = [dict(row) for row in rows[:limit]]
            minimum_total = offset + len(items) + (1 if has_next else 0)
            estimated_total = None
            estimate_is_lower_bound = False
            total = None
            if count:
                total = conn.execute(text(
                    f"SELECT count(*) FROM provider_directory p WHERE {where}"
                ), params).scalar_one()
            elif not has_next and (offset == 0 or items):
                # The last page already tells us the exact number of matches.
                total = offset + len(items)
                estimated_total = total
            elif any(key in params for key in (
                "credential", "role_prefix", "role_code", "role_code_0"
            )):
                # EXPLAIN can give the same fallback estimate for distinct
                # credentials and rare taxonomy codes. Use sampled frequencies
                # where available; otherwise show a truthful lower bound.
                if not (specialty or state_code or zip):
                    if "credential" in params:
                        estimated_total = _indexed_expression_estimate(
                            conn, "provider_directory_active_credential_name_idx",
                            "upper", params["credential"],
                        )
                    elif "role_prefix" in params:
                        estimated_total = _indexed_expression_estimate(
                            conn, "provider_directory_active_role_name_idx",
                            "left", params["role_prefix"],
                        )
                    elif "role_code" in params:
                        estimated_total = _indexed_expression_estimate(
                            conn, "provider_directory", "taxonomy_code",
                            params["role_code"],
                        )
                    else:
                        estimates = [
                            _indexed_expression_estimate(
                                conn, "provider_directory", "taxonomy_code",
                                params[key],
                            ) for key in ("role_code_0", "role_code_1")
                        ]
                        if all(value is not None for value in estimates):
                            estimated_total = sum(estimates)
                if estimated_total is None:
                    estimated_total = minimum_total
                    estimate_is_lower_bound = has_next
                elif estimated_total < minimum_total:
                    estimated_total = minimum_total
                    estimate_is_lower_bound = has_next
            else:
                plan = conn.execute(text(
                    f"EXPLAIN (FORMAT JSON) SELECT npi FROM provider_directory p WHERE {where}"
                ), params).scalar_one()
                if isinstance(plan, str):
                    plan = json.loads(plan)
                estimated_total = int(plan[0]["Plan"]["Plan Rows"])
                if estimated_total < minimum_total:
                    estimated_total = minimum_total
                    estimate_is_lower_bound = has_next
        return {"items": items, "total": total,
                "estimated_total": estimated_total, "estimate_is_lower_bound": estimate_is_lower_bound,
                "has_next": has_next}
    except SQLAlchemyError as exc:
        raise HTTPException(status_code=503, detail="Provider directory is temporarily unavailable") from exc


@router.post("/copilot")
def copilot_provider_directory(body: DirectoryCopilotQuery, user: CurrentUser):
    """Search current NPI providers with supported natural-language filters."""
    _authorize(user)
    filters, unsupported = _copilot_directory_filters(body.message, body.context)
    q = str(filters.get("q") or "")[:120]
    state = str(filters.get("state_code") or "").upper()
    zip_code = str(filters.get("zip") or "")
    specialty_text = str(filters.get("specialty_text") or "")[:80]
    try:
        radius = float(filters["radius_mi"]) if filters.get("radius_mi") else None
    except (TypeError, ValueError):
        radius = None
    if not _STATE.fullmatch(state):
        state = ""
    if not _ZIP.fullmatch(zip_code):
        zip_code = ""
    if not zip_code:
        radius = None
    if radius is not None:
        radius = max(5, min(250, radius))
    specialty_text = re.sub(r"[^a-zA-Z /-]", "", specialty_text).strip()
    # The workbook maps some specialty phrases (for example cardiology and
    # internal medicine) to credential strings. In AI Search an unqualified
    # specialty request should search the actual specialty column instead.
    if (q and not specialty_text and not _search_role(q)
            and _search_credential(q)
            and re.sub(r"[^A-Z0-9]", "", q.upper()) not in _COMPACT_CREDENTIAL_SEARCHES
            and q.casefold() not in _CREDENTIAL_PHRASES):
        specialty_text, q = q, ""
    filters = {"q": q, "state_code": state, "zip": zip_code,
               "radius_mi": radius, "specialty_text": specialty_text}
    filters = {key: value for key, value in filters.items() if value}
    if not filters:
        return {"answer": "Try a profession, specialty, state, or ZIP code.",
                "filters": {}, "items": [], "total": 0, "has_next": False}
    engine = _engine_or_503()
    try:
        with engine.connect() as conn:
            center = None
            if zip_code and radius is not None:
                point = conn.execute(text(
                    "SELECT lat, lng FROM zip_centroids WHERE zip = :zip"
                ), {"zip": zip_code}).first()
                center = (float(point.lat), float(point.lng)) if point else None
            where, params = _conditions(
                q=q or None, specialty=None, state_code=state or None,
                zip_code=zip_code or None, radius_mi=radius, center=center,
            )
            if specialty_text:
                where += " AND lower(p.specialty) LIKE :specialty_text"
                params["specialty_text"] = "%" + specialty_text.casefold() + "%"
            rows = conn.execute(text(f"""
                SELECT npi, first_name, middle_name, last_name, credential,
                       status, specialty, taxonomy_code, city, state_code, zip_code
                FROM provider_directory p WHERE {where}
                LIMIT 13
            """), params).mappings().all()
    except SQLAlchemyError as exc:
        raise HTTPException(status_code=503, detail="Provider directory is temporarily unavailable") from exc
    items = [dict(row) for row in rows[:12]]
    note = (" I could not filter by " + ", ".join(unsupported) +
            " because the directory does not hold verified values for those fields.") if unsupported else ""
    answer = (f"Showing {len(items)} matching providers" +
              (" (more available)." if len(rows) > 12 else ".") + note) if items else (
                  "No providers matched those filters. Try a broader specialty or location." + note)
    return {"answer": answer, "filters": filters, "items": items,
            "total": len(items), "has_next": len(rows) > 12}


_FACET_LOCK = Lock()
_FACET_CACHE = None


# Seek the next distinct value in index order instead of grouping millions of
# rows. Only the displayed approximate total uses planner statistics. If the
# active-only index is unavailable or not analyzed, count active rows directly.
_ACTIVE_OPTIONS = """
    WITH RECURSIVE specialties(value) AS (
        (SELECT specialty FROM provider_directory
         WHERE status = 'ACTIVE' AND specialty IS NOT NULL ORDER BY specialty LIMIT 1)
        UNION ALL
        SELECT (SELECT specialty FROM provider_directory
                WHERE status = 'ACTIVE' AND specialty > s.value ORDER BY specialty LIMIT 1)
        FROM specialties s WHERE s.value IS NOT NULL
    ), states(value) AS (
        (SELECT state_code FROM provider_directory
         WHERE status = 'ACTIVE' AND state_code IS NOT NULL ORDER BY state_code LIMIT 1)
        UNION ALL
        SELECT (SELECT state_code FROM provider_directory
                WHERE status = 'ACTIVE' AND state_code > s.value ORDER BY state_code LIMIT 1)
        FROM states s WHERE s.value IS NOT NULL
    )
    SELECT value, NULL, 0 FROM specialties WHERE value IS NOT NULL
    UNION ALL SELECT NULL, value, 0 FROM states WHERE value IS NOT NULL
    UNION ALL SELECT NULL, NULL, COALESCE(
        (SELECT c.reltuples::bigint FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
         WHERE c.oid = to_regclass('public.halo_active_facets')
           AND i.indrelid = 'provider_directory'::regclass AND i.indisvalid AND c.reltuples > 0),
        (SELECT count(*) FROM provider_directory WHERE status = 'ACTIVE'))
"""


@router.get("/facets")
def provider_directory_facets(user: CurrentUser):
    global _FACET_CACHE
    _authorize(user)
    engine = _engine_or_503()
    # Cache only aggregate menu options, never a recruiter's search results.
    with _FACET_LOCK:
        if _FACET_CACHE and _FACET_CACHE[0] is engine and time.monotonic() < _FACET_CACHE[1]:
            return _FACET_CACHE[2]
        try:
            with engine.connect() as conn:
                query = _ACTIVE_OPTIONS if conn.dialect.name == "postgresql" else """
                    SELECT specialty, state_code, count(*) FROM provider_directory
                    WHERE status = 'ACTIVE' GROUP BY specialty, state_code
                """
                groups = conn.execute(text(query)).all()
        except SQLAlchemyError as exc:
            raise HTTPException(status_code=503, detail="Provider directory is temporarily unavailable") from exc
        result = {"estimated_total": int(sum(r[2] for r in groups)),
                  "specialties": sorted({r[0] for r in groups if r[0]}),
                  "states": sorted({r[1] for r in groups if r[1]}), "source": "NPI Registry"}
        _FACET_CACHE = (engine, time.monotonic() + 120, result)
        return result


@router.post("/contacts/lookup")
def enqueue_directory_contact_lookups(
    body: DirectoryContactLookupRequest, user: CurrentUser, db: DbSession,
    employer_id: str | None = None,
):
    """Queue up to 20 contact searches using server-verified NPI directory data."""
    _authorize(user)
    if not quick_sourcer.available():
        raise HTTPException(status_code=503, detail="Contact lookup is not switched on for this deployment.")
    employer_id = team_access.lookup_organization_id(db, user, employer_id)
    npis = list(dict.fromkeys(str(npi).strip() for npi in body.npis))
    if any(not re.fullmatch(r"\d{10}", npi) for npi in npis):
        raise HTTPException(status_code=422, detail="Each NPI must contain 10 digits.")
    engine = _engine_or_503()
    try:
        with engine.connect() as conn:
            query = text("""
                SELECT npi, first_name, middle_name, last_name, city, state_code
                FROM provider_directory
                WHERE npi IN :npis AND status = 'ACTIVE'
            """).bindparams(bindparam("npis", expanding=True))
            rows = conn.execute(query, {"npis": npis}).mappings().all()
    except SQLAlchemyError as exc:
        raise HTTPException(status_code=503, detail="Provider directory is temporarily unavailable") from exc
    provider_by_npi = {r["npi"]: r for r in rows}
    if len(provider_by_npi) != len(npis):
        raise HTTPException(status_code=404, detail="One or more selected providers are unavailable.")

    jobs: list[ProviderDirectoryContactLookupJob] = []
    prior_jobs = db.scalars(select(ProviderDirectoryContactLookupJob).where(
        ProviderDirectoryContactLookupJob.requester_user_id == user.user_id,
        ProviderDirectoryContactLookupJob.npi.in_(npis),
        ProviderDirectoryContactLookupJob.status.in_(("queued", "processing", "completed")),
    ).order_by(ProviderDirectoryContactLookupJob.created_at.desc())).all()
    prior_by_npi = {}
    for prior_job in prior_jobs:
        prior_by_npi.setdefault(prior_job.npi, prior_job)
    for npi in npis:
        prior = prior_by_npi.get(npi)
        if prior:
            if employer_id and prior.employer_id is None and prior.status in {"queued", "processing"}:
                prior.employer_id = employer_id
            jobs.append(prior)
            continue
        p = provider_by_npi[npi]
        name = " ".join(str(v).strip() for v in (
            p["first_name"], p["middle_name"], p["last_name"]
        ) if v and str(v).strip())
        if len(name.split()) < 2:
            raise HTTPException(status_code=400, detail=f"Provider {npi} needs a first and last name for lookup.")
        location = ", ".join(str(v).strip() for v in (p["city"], p["state_code"]) if v and str(v).strip())
        job = ProviderDirectoryContactLookupJob(
            requester_user_id=user.user_id, employer_id=employer_id,
            npi=npi, lookup_name=name,
            lookup_location=location or None, status="queued",
        )
        db.add(job)
        jobs.append(job)
    db.commit()
    for job in jobs:
        db.refresh(job)
    return {"jobs": [_contact_lookup_payload(job) for job in jobs]}


@router.get("/contacts/lookup/status")
def directory_contact_lookup_status(job_ids: str, user: CurrentUser, db: DbSession):
    _authorize(user)
    ids = list(dict.fromkeys(part for part in job_ids.split(",") if part))
    if not ids or len(ids) > 50:
        raise HTTPException(status_code=422, detail="Request between 1 and 50 lookup jobs.")
    found = db.scalars(select(ProviderDirectoryContactLookupJob).where(
        ProviderDirectoryContactLookupJob.job_id.in_(ids),
        ProviderDirectoryContactLookupJob.requester_user_id == user.user_id,
    )).all()
    by_id = {job.job_id: job for job in found}
    return {"jobs": [_contact_lookup_payload(by_id[job_id]) for job_id in ids if job_id in by_id]}
