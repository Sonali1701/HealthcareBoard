"""Recruiter directory for the recovered, merged source records in neondb."""
from __future__ import annotations

import json
import re
import time
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy import bindparam, select, text
from sqlalchemy.exc import SQLAlchemyError

from ..config import settings
from ..database import SessionLocal, engine
from ..deps import CurrentUser, DbSession
from ..models import AuditLog, COST_REVEAL_CONTACT, Employer, EmployerMember, RecoveredDataContactLookupJob
from ..services import credits, quick_sourcer, storage

router = APIRouter(prefix="/api/data-directory", tags=["data-directory"])
_STATE = re.compile(r"^[A-Z]{2}$")
_ZIP = re.compile(r"^\d{5}$")
# Casing alone cannot distinguish a credential from a name or an ICU search.
_CREDENTIALS = frozenset("""
    MD DO MBBS RN LPN LVN CNA NP APRN CRNA CNM PA PA-C FNP FNP-C FNP-BC
    DNP CNS CNP PMHNP PMHNP-BC ARNP CRNP CPNP DPT PT PTA OT OTR OTR/L COTA
    SLP CCC-SLP RRT CRT RD RDH RDN EMT DMD DDS DPM OD DC RPH PHARMD CPHT
    PHD PSYD LCSW LMSW LICSW LPC LPCC LCPC LMHC LMFT LSW MSW BCBA RBT
    BSN MSN ADN LPN/LVN NP-C APN LMT AUD
""".split())
_UNITS = frozenset({"ICU", "NICU", "PICU", "PACU", "ER", "OR", "CCU", "CVICU"})
_ROLE_TERMS = {
    "RN": ("Registered Nurse", "Registered Nurse (RN)"),
    "LPN": ("Licensed Practical Nurse", "Licensed Practical Nurse (LPN)"),
    "LVN": ("Licensed Vocational Nurse", "Licensed Vocational Nurse (LVN)"),
    "CNA": ("Certified Nursing Assistant", "Certified Nurse Aide"),
    "NP": ("Nurse Practitioner", "Certified Nurse Practitioner"),
    "PA": ("Physician Assistant", "Physician Associate"),
    "CRNA": ("Certified Registered Nurse Anesthetist",),
    "CNM": ("Certified Nurse Midwife", "Nurse-Midwife"),
    "PT": ("Physical Therapist", "Physical Therapist (PT)"),
    "OT": ("Occupational Therapist", "Occupational Therapist (OT)"),
}
_ROLE_CODES = {label.casefold(): code for code, labels in _ROLE_TERMS.items() for label in labels}
_LICENSE_PATTERNS = {
    "RN": r"\m(registered nurse|RN)\M",
    "LPN": r"\m(licensed practical nurse|LPN)\M",
    "LVN": r"\m(licensed vocational nurse|LVN)\M",
    "CNA": r"\m(certified nursing assistant|certified nurse aide|CNA)\M",
    "NP": r"\m(nurse practitioner|NP|CNP|CRNP)\M",
    "PA": r"\m(physician (assistant|associate|asst)|PA)\M",
    "CRNA": r"\m(nurse anesthetist|CRNA)\M",
    "CNM": r"\m(nurse[ -]+midwife|CNM)\M",
    "PT": r"\mphysical therapist\M(?! assistant)",
    "OT": r"\moccupational therapist\M(?! assistant)",
}
_PROFILE_SEARCH = "(coalesce(first_name,'') || ' ' || coalesce(last_name,'') || ' ' || coalesce(specialty,'') || ' ' || coalesce(job_category,'') || ' ' || coalesce(credential,'') || ' ' || coalesce(city,'') || ' ' || coalesce(npi_number,''))"
_LICENSE_SEARCH = "(coalesce(full_name,'') || ' ' || coalesce(first_name,'') || ' ' || coalesce(last_name,'') || ' ' || coalesce(specialty,'') || ' ' || coalesce(job_category,'') || ' ' || coalesce(profession,'') || ' ' || coalesce(city,''))"
_FIELDS = """record_type, source_record_key, provider_id, license_record_id,
    display_name, first_name, last_name, credential, profession, specialty,
    job_category, years_experience, city, state_code, zip_code, npi_number,
    (resume_url IS NOT NULL AND NOT
        ('short_source_document'=ANY(coalesce(quality_flags,ARRAY[]::text[])))) AS has_resume,
    (resume_url IS NOT NULL AND
        'short_source_document'=ANY(coalesce(quality_flags,ARRAY[]::text[]))) AS has_source_document,
    email IS NOT NULL AS has_email,
    phone IS NOT NULL AS has_phone, license_type, license_status, review_status"""

# These screen results have direct evidence that identity or role could be
# misleading. Missing résumé, location, category, or specialty alone does not
# withhold a record; those values remain blank rather than being invented.
_UNSAFE_SCREEN = """NOT EXISTS (
    SELECT 1 FROM public."New_provider_resume_screen" AS screen
    WHERE screen.provider_id = {alias}.provider_id
      AND screen.flags ?| ARRAY['missing_name', 'malformed_name',
          'credential_as_surname', 'nonclinical_technical_header',
          'header_category_conflict']::text[]
)"""


_CATEGORIES = (
    "APP", "Allied", "Allied Health & Technicians", "Chiropractic", "Dental",
    "Healthcare Administration & Support", "Integrative Health",
    "Mental & Behavioral Health", "Mental & Behavioural Health", "Nursing",
    "Nutrition", "Optometry", "Pharmacy", "Physician", "Podiatry",
    "Social Work & Community Services", "Therapy",
)
_STATES = tuple("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI "
                "MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT "
                "VA WA WV WI WY".split())
_SPECIALTY_CACHE: dict[str, tuple[float, list[str]]] = {}


@router.get("/facets")
def data_facets(user: CurrentUser):
    _authorize(user)
    return {"categories": _CATEGORIES, "states": _STATES}


@router.get("/specialties")
def data_specialties(user: CurrentUser, category: str = Query("", max_length=120)):
    _authorize(user)
    if category and category not in _CATEGORIES:
        raise HTTPException(422, "Unknown category")
    cached = _SPECIALTY_CACHE.get(category)
    if cached and cached[0] > time.monotonic():
        return {"specialties": cached[1]}
    try:
        with engine.connect() as conn:
            conn.execute(text("SET LOCAL statement_timeout = '20000ms'"))
            values = conn.execute(text(f'''SELECT specialty FROM (
                SELECT specialty, count(*) AS n FROM public."New_provider" p
                WHERE review_status <> 'rejected' AND specialty IS NOT NULL
                  AND btrim(specialty) <> '' AND (:category = '' OR job_category = :category)
                  AND {_UNSAFE_SCREEN.format(alias="p")}
                GROUP BY specialty
                UNION ALL
                SELECT specialty, count(*) AS n FROM public."New_provider_license"
                WHERE review_status <> 'rejected' AND specialty IS NOT NULL
                  AND btrim(specialty) <> '' AND (:category = '' OR job_category = :category)
                GROUP BY specialty
                ) AS matches GROUP BY specialty ORDER BY sum(n) DESC, specialty LIMIT 250'''),
                {"category": category}).scalars().all()
    except SQLAlchemyError as exc:
        raise HTTPException(503, "Specialties are temporarily unavailable") from exc
    result = sorted(values, key=str.casefold)
    _SPECIALTY_CACHE[category] = (time.monotonic() + 600, result)
    return {"specialties": result}


class LookupRequest(BaseModel):
    record_keys: list[str] = Field(min_length=1, max_length=50)


def _lookup_payload(job: RecoveredDataContactLookupJob) -> dict:
    result = {"job_id": job.job_id, "record_key": job.source_record_key,
              "status": job.status, "detail": job.detail, "source": job.source,
              "credits_charged": job.credits_charged,
              "credits_remaining": job.credits_remaining}
    if job.status == "completed":
        result.update(email=job.email, phone=job.phone, name=job.lookup_name)
    return result


def _masked_name(value: str | None) -> str:
    """Return only initials in an unrevealed Data listing."""
    words = re.findall(r"[^\W\d_]+", value or "", flags=re.UNICODE)
    if not words:
        return "Name unavailable"
    parts = (words[0], words[-1]) if len(words) > 1 else (words[0],)
    return " ".join(f"{word[0].upper()}." for word in parts)


@router.post("/contacts/lookup")
def enqueue_data_lookups(body: LookupRequest, user: CurrentUser, db: DbSession):
    _authorize(user)
    if not quick_sourcer.available():
        raise HTTPException(503, "Contact lookup is unavailable")
    keys = list(dict.fromkeys(body.record_keys))
    if any(not re.fullmatch(r"(?:profile:[0-9a-f-]{36}|license:[0-9]+)", k) for k in keys):
        raise HTTPException(422, "Invalid record key")
    profile_ids = [UUID(k[8:]) for k in keys if k.startswith("profile:")]
    license_ids = [int(k[8:]) for k in keys if k.startswith("license:")]
    records = {}
    if profile_ids:
        query = text(f'''SELECT provider_id::text AS id, first_name, last_name,
                               NULL::text AS full_name, city, state_code
                        FROM public."New_provider" AS p
                        WHERE provider_id IN :ids AND review_status <> 'rejected'
                          AND {_UNSAFE_SCREEN.format(alias='p')}''').bindparams(
            bindparam("ids", expanding=True))
        for r in db.execute(query, {"ids": profile_ids}).mappings():
            records["profile:" + r["id"]] = r
    if license_ids:
        query = text('''SELECT license_record_id::text AS id, first_name, last_name,
                               full_name, city, state_code
                        FROM public."New_provider_license" WHERE review_status <> 'rejected'
                          AND license_record_id IN :ids''').bindparams(
            bindparam("ids", expanding=True))
        for r in db.execute(query, {"ids": license_ids}).mappings():
            records["license:" + r["id"]] = r
    if len(records) != len(keys):
        raise HTTPException(404, "One or more records are unavailable")
    prior = db.scalars(select(RecoveredDataContactLookupJob).where(
        RecoveredDataContactLookupJob.requester_user_id == user.user_id,
        RecoveredDataContactLookupJob.source_record_key.in_(keys),
        RecoveredDataContactLookupJob.status.in_(("queued", "processing", "completed")),
    ).order_by(RecoveredDataContactLookupJob.created_at.desc())).all()
    existing = {}
    for job in prior:
        existing.setdefault(job.source_record_key, job)
    jobs = []
    for key in keys:
        if key in existing:
            cached = existing[key]
            if (cached.found and cached.status == "completed"
                    and getattr(user, "medhunt_nexus_enabled", False)):
                from ..services.contact_lookup_queue import _queue_found_contact
                _queue_found_contact(db, user, key, cached.lookup_name,
                                     cached.lookup_location or "", cached)
            jobs.append(cached)
            continue
        r = records[key]
        name = " ".join(str(r[v]).strip() for v in ("first_name", "last_name") if r[v] and str(r[v]).strip())
        if len(name.split()) < 2 and r["full_name"]:
            name = str(r["full_name"]).strip()
        if len(name.split()) < 2:
            raise HTTPException(400, f"Record {key} needs a first and last name for contact lookup")
        location = ", ".join(str(r[v]).strip() for v in ("city", "state_code") if r[v] and str(r[v]).strip())
        job = RecoveredDataContactLookupJob(
            requester_user_id=user.user_id, source_record_key=key,
            lookup_name=name, lookup_location=location or None, status="queued")
        db.add(job); jobs.append(job)
    db.commit()
    return {"jobs": [_lookup_payload(job) for job in jobs]}


@router.get("/contacts/lookup/status")
def data_lookup_status(job_ids: str, user: CurrentUser, db: DbSession):
    _authorize(user)
    ids = list(dict.fromkeys(part for part in job_ids.split(",") if part))
    if not ids or len(ids) > 50:
        raise HTTPException(422, "Request between 1 and 50 lookup jobs")
    jobs = db.scalars(select(RecoveredDataContactLookupJob).where(
        RecoveredDataContactLookupJob.job_id.in_(ids),
        RecoveredDataContactLookupJob.requester_user_id == user.user_id,
    )).all()
    return {"jobs": [_lookup_payload(job) for job in jobs]}


@router.get("/contacts/lookup/records")
def data_lookup_records(record_keys: str, user: CurrentUser, db: DbSession):
    _authorize(user)
    keys = list(dict.fromkeys(k for k in record_keys.split(",") if k))
    if not keys or len(keys) > 60 or any(
            not re.fullmatch(r"(?:profile:[0-9a-f-]{36}|license:[0-9]+)", k) for k in keys):
        raise HTTPException(422, "Request between 1 and 60 valid record keys")
    jobs = db.scalars(select(RecoveredDataContactLookupJob).where(
        RecoveredDataContactLookupJob.requester_user_id == user.user_id,
        RecoveredDataContactLookupJob.source_record_key.in_(keys),
    ).order_by(RecoveredDataContactLookupJob.created_at.desc())).all()
    latest = {}
    for job in jobs:
        latest.setdefault(job.source_record_key, job)
    return {"jobs": [_lookup_payload(job) for job in latest.values()]}


def _authorize(user: CurrentUser) -> None:
    if user.role.value not in {"recruiter", "admin"}:
        raise HTTPException(403, "Data is available to recruiters only")


def _extension_owner_ids(user: CurrentUser, db: DbSession) -> list[str] | None:
    """A recruiter sees captures from their own organization; admins see all."""
    if user.role.value == "admin":
        return None
    organization_ids = set(db.scalars(select(Employer.employer_id).where(
        Employer.owner_user_id == user.user_id)).all())
    organization_ids.update(db.scalars(select(EmployerMember.employer_id).where(
        EmployerMember.user_id == user.user_id)).all())
    owners = {user.user_id}
    if organization_ids:
        candidate_owners = set(db.scalars(select(Employer.owner_user_id).where(
            Employer.employer_id.in_(organization_ids))).all())
        candidate_owners.update(db.scalars(select(EmployerMember.user_id).where(
            EmployerMember.employer_id.in_(organization_ids))).all())
        affiliations: dict[str, set[str]] = {}
        for uid, org_id in db.execute(select(Employer.owner_user_id, Employer.employer_id).where(
                Employer.owner_user_id.in_(candidate_owners))):
            affiliations.setdefault(uid, set()).add(org_id)
        for uid, org_id in db.execute(select(EmployerMember.user_id, EmployerMember.employer_id).where(
                EmployerMember.user_id.in_(candidate_owners))):
            affiliations.setdefault(uid, set()).add(org_id)
        # Captures lack an organization ID. Do not share a multi-org teammate's
        # captures with every organization they belong to.
        owners.update(uid for uid in candidate_owners
                      if len(affiliations.get(uid, ())) == 1
                      and next(iter(affiliations[uid])) in organization_ids)
    return sorted(owners)


def _extension_visible(candidate_id: int, user: CurrentUser, db: DbSession) -> bool:
    owners = _extension_owner_ids(user, db)
    condition = "" if owners is None else "AND user_id = ANY(:owners)"
    return bool(db.execute(text(f"""SELECT 1 FROM medhunt.medhunt_ats_routes
        WHERE candidate_id = :id {condition} LIMIT 1"""),
        {"id": candidate_id, "owners": owners}).first())


def _contact_values(raw: str | None) -> list[str]:
    try:
        values = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    if not isinstance(values, list):
        return []
    return [value.strip() for value in values if isinstance(value, str) and value.strip()]


def _search_extension(user: CurrentUser, *, q: str, category: str, specialty: str,
                      specialty_exact: bool, state_code: str, zip_code: str,
                      radius_mi: float | None, resume: str, contact: str,
                      cursor: str, limit: int) -> dict:
    with SessionLocal() as db:
        owners = _extension_owner_ids(user, db)
        filters = ["c.id > :after"]
        params = {"after": int(cursor[2:]) if cursor else 0, "take": limit + 1,
                  "owners": owners}
        if owners is not None:
            filters.append("r.user_id = ANY(:owners)")
        if q:
            filters.append("(c.name ILIKE :term OR c.location ILIKE :term OR c.source_id ILIKE :term OR "
                           "r.eligibility ILIKE :term)")
            params["term"] = f"%{_escape_like(q)}%"
        if category:
            filters.append("r.eligibility::jsonb->'nexus_classification'->>'offering' = :category")
            params["category"] = "Advanced Practice" if category == "APP" else category
        if specialty:
            field = "r.eligibility::jsonb->'nexus_classification'->>'specialty'"
            filters.append(f"{field} = :specialty" if specialty_exact else f"{field} ILIKE :specialty")
            params["specialty"] = specialty if specialty_exact else f"%{_escape_like(specialty)}%"
        if state_code:
            filters.append("upper(coalesce(c.location,'')) LIKE :state_pattern")
            params["state_pattern"] = f"%, {state_code}%"
        if zip_code:
            if radius_mi is None:
                filters.append("c.location LIKE :zip_pattern")
                params["zip_pattern"] = f"%{zip_code}%"
            else:
                nearby = db.execute(text('''SELECT z.zip::text FROM public.data_zip_centroids z
                    JOIN public.data_zip_centroids center ON center.zip = :zip
                    WHERE z.lat BETWEEN center.lat - :radius / 69.0 AND center.lat + :radius / 69.0
                      AND 3958.7613 * acos(least(1.0, greatest(-1.0,
                      sin(radians(center.lat)) * sin(radians(z.lat)) +
                      cos(radians(center.lat)) * cos(radians(z.lat)) *
                      cos(radians(z.lng) - radians(center.lng))))) <= :radius'''),
                    {"zip": zip_code, "radius": radius_mi}).scalars().all()
                if not nearby:
                    raise HTTPException(422, "This ZIP code has no location coordinates")
                filters.append("substring(c.location from '[0-9]{5}') = ANY(:nearby_zips)")
                params["nearby_zips"] = nearby
        if resume == "with":
            filters.append("resume.id IS NOT NULL")
        elif resume == "without":
            filters.append("resume.id IS NULL")
        if contact == "with":
            filters.append("(c.emails NOT IN ('','[]') OR c.phones NOT IN ('','[]'))")
        elif contact == "without":
            filters.append("(c.emails IN ('','[]') AND c.phones IN ('','[]'))")
        owner_filter = "" if owners is None else "WHERE user_id = ANY(:owners)"
        sql = f'''WITH owned AS (
            SELECT DISTINCT ON (candidate_id) candidate_id, user_id, eligibility
            FROM medhunt.medhunt_ats_routes
            {owner_filter}
            ORDER BY candidate_id, updated DESC
        )
        SELECT c.id, c.name, c.location, c.source, c.source_id, c.emails, c.phones,
               r.eligibility, resume.id AS resume_id
        FROM medhunt.candidates c
        JOIN owned r ON r.candidate_id = c.id
        LEFT JOIN LATERAL (SELECT id FROM medhunt.resumes WHERE candidate_id = c.id
                           AND storage_provider = 'r2' AND nullif(object_key,'') IS NOT NULL
                           ORDER BY created DESC, id DESC LIMIT 1) resume ON true
        WHERE {" AND ".join(filters)} ORDER BY c.id LIMIT :take'''
        rows = db.execute(text(sql), params).mappings().all()
    page = []
    for row in rows[:limit]:
        try:
            classification = json.loads(row["eligibility"] or "{}").get("nexus_classification") or {}
        except (TypeError, ValueError):
            classification = {}
        page.append({
            "record_type": "extension", "source_record_key": f"extension:{row['id']}",
            "provider_id": f"extension:{row['id']}", "display_name": _masked_name(row["name"]),
            "credential": classification.get("profession"),
            "profession": classification.get("profession"),
            "specialty": classification.get("specialty"),
            "job_category": ("APP" if classification.get("offering") == "Advanced Practice"
                             else classification.get("offering")),
            "city": (row["location"] or "").strip(), "state_code": None, "zip_code": None,
            "npi_number": row["source_id"] if row["source"] == "npino" else None,
            "has_resume": row["resume_id"] is not None, "has_source_document": False,
            "has_email": bool(_contact_values(row["emails"])),
            "has_phone": bool(_contact_values(row["phones"])),
            "review_status": "source",
        })
    return {"items": page, "has_next": len(rows) > limit,
            "next_cursor": f"e:{rows[limit - 1]['id']}" if len(rows) > limit else None}


def _conditions(q, category, specialty, state_code, zip_code, radius_mi, resume, contact, source,
                min_experience=None, max_experience=None, specialty_exact=False, *, kind=None):
    clauses = ["review_status <> 'rejected'"]
    # For a single source PostgreSQL can use an indexed anti-join. Keep the
    # same exclusion for callers that build filters for the combined view.
    screen = _UNSAFE_SCREEN.format(alias="u")
    if kind == "profile":
        clauses.append(screen)
    elif kind != "license":
        clauses.append(f"(record_type <> 'profile' OR {screen})")
    params = {}
    if category:
        clauses.append("job_category = :category")
        params["category"] = category
    if specialty:
        # A dropdown selects one stored label. Copilot can still send a fragment.
        clauses.append("specialty = :specialty" if specialty_exact else "specialty ILIKE :specialty")
        params["specialty"] = specialty if specialty_exact else f"%{_escape_like(specialty)}%"
    if state_code:
        clauses.append("state_code = :state_code")
        params["state_code"] = state_code
    if zip_code and radius_mi is None:
        clauses.append("zip_code = :zip_code")
        params["zip_code"] = zip_code
    elif zip_code:
        clauses.append("zip_code = ANY(:nearby_zips)")
    if resume == "with":
        clauses.append("resume_url IS NOT NULL AND NOT ('short_source_document'=ANY(coalesce(quality_flags,ARRAY[]::text[])))")
    elif resume == "without":
        clauses.append("(resume_url IS NULL OR 'short_source_document'=ANY(coalesce(quality_flags,ARRAY[]::text[])))")
    if contact == "with":
        clauses.append("(email IS NOT NULL OR phone IS NOT NULL)")
    elif contact == "without":
        clauses.append("email IS NULL AND phone IS NULL")
    if source:
        clauses.append("record_type = :source")
        params["source"] = source
    if min_experience is not None:
        clauses.append("years_experience >= :min_experience")
        params["min_experience"] = min_experience
    if max_experience is not None:
        clauses.append("years_experience <= :max_experience")
        params["max_experience"] = max_experience
    return clauses, params


def _escape_like(value):
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _search_clause(kind, search, params):
    code = _ROLE_CODES.get(search.casefold(), search.upper())
    if re.fullmatch(r"[0-9]{10}", search):
        params["npi"] = search
        return "npi_number = :npi" if kind == "profile" else "FALSE"
    if code in _UNITS:
        params["unit"] = rf"\m{code}\M"
        return "specialty ~* :unit"
    if code in _CREDENTIALS:
        params["code"] = code
        if kind == "license":
            if code in _LICENSE_PATTERNS:
                params["role_pattern"] = _LICENSE_PATTERNS[code]
                clause = "(coalesce(license_type,'') || ' ' || coalesce(profession,'')) ~* :role_pattern"
                if code == "RN":
                    clause += " AND job_category = 'Nursing'"
                return clause
            return "(upper(profession) = :code OR upper(license_type) = :code)"
        if code not in _ROLE_TERMS:
            return "upper(credential) = :code"
        params["titles"] = [code, *(s.upper() for s in _ROLE_TERMS[code])]
        match = ("(upper(credential) = :code OR "
                 "(credential IS NULL AND upper(headline) = ANY(:titles)))")
        if code == "RN":
            match += " AND job_category = 'Nursing'"
        return match
    params["term"] = f"%{_escape_like(search)}%"
    if kind == "profile":
        return f"{_PROFILE_SEARCH} ILIKE :term"
    # full_name is only present on the underlying license table.
    return ('license_record_id IN (SELECT license_record_id FROM public."New_provider_license" '
            f'WHERE {_LICENSE_SEARCH} ILIKE :term)')


@router.get("")
def search_data(
    user: CurrentUser,
    q: str = Query("", max_length=120),
    category: str = Query("", max_length=120),
    specialty: str = Query("", max_length=160),
    specialty_exact: bool = False,
    state_code: str = Query("", max_length=2),
    zip_code: str = Query("", max_length=5),
    radius_mi: float | None = Query(None, ge=5, le=250),
    resume: str = Query("", pattern="^(|with|without)$"),
    contact: str = Query("", pattern="^(|with|without)$"),
    source: str = Query("", pattern="^(|profile|license|extension)$"),
    min_experience: int | None = Query(None, ge=0, le=80),
    max_experience: int | None = Query(None, ge=0, le=80),
    cursor: str = Query("", max_length=90),
    limit: int = Query(40, ge=1, le=60),
):
    _authorize(user)
    state_code = state_code.upper()
    if state_code and (not _STATE.fullmatch(state_code) or state_code not in _STATES):
        raise HTTPException(422, "Use a two-letter state code")
    q = q.strip()
    if q and sum(ch.isalnum() for ch in q) < 3 and q.upper() not in _CREDENTIALS | _UNITS:
        raise HTTPException(422, "Enter at least three letters or a credential")
    if zip_code and not _ZIP.fullmatch(zip_code):
        raise HTTPException(422, "Use a five-digit ZIP code")
    if radius_mi is not None and not zip_code:
        raise HTTPException(422, "Enter a ZIP code to use distance")
    if cursor and not re.fullmatch(r"(?:p:[0-9a-f-]{36}|l:[0-9]+|e:[0-9]+|m:(?:0|[0-9]+):(?:0|p:[0-9a-f-]{36}|l:[0-9]+))", cursor):
        raise HTTPException(422, "Invalid cursor")
    if not source:
        # Reserve rows for both sources so neither sits behind thousands of
        # pages from the other source after removing the record-type filter.
        if cursor and not cursor.startswith("m:"):
            raise HTTPException(422, "Invalid combined cursor")
        _, extension_after, recovered_after = cursor.split(":", 2) if cursor else ("m", "", "")
        extension_active = extension_after != "0" and min_experience is None and max_experience is None
        recovered_active = recovered_after != "0"
        extension_page = {"items": [], "has_next": False, "next_cursor": None}
        if extension_active:
            try:
                extension_page = _search_extension(
                    user, q=q, category=category.strip(), specialty=specialty.strip(),
                    specialty_exact=specialty_exact, state_code=state_code,
                    zip_code=zip_code, radius_mi=radius_mi, resume=resume,
                    contact=contact, cursor=f"e:{extension_after}" if extension_after else "",
                    limit=min(10, limit) if recovered_active else limit)
            except SQLAlchemyError as exc:
                raise HTTPException(503, "Extension directory is temporarily unavailable") from exc
        recovered_page = {"items": [], "has_next": False, "next_cursor": None}
        if recovered_active:
            remaining = limit - len(extension_page["items"])
            if remaining:
                recovered_page = search_data(
                    user=user, q=q, category=category, specialty=specialty,
                    specialty_exact=specialty_exact, state_code=state_code,
                    zip_code=zip_code, radius_mi=radius_mi, resume=resume, contact=contact,
                    source="recovered", min_experience=min_experience,
                    max_experience=max_experience, cursor=recovered_after, limit=remaining)
            else:
                recovered_page = {"items": [], "has_next": True,
                                  "next_cursor": recovered_after or "p:00000000-0000-0000-0000-000000000000"}
        extension_next = extension_page["next_cursor"].split(":", 1)[1] if extension_page["has_next"] else "0"
        recovered_next = recovered_page["next_cursor"] if recovered_page["has_next"] else "0"
        has_next = extension_page["has_next"] or recovered_page["has_next"]
        return {"items": extension_page["items"] + recovered_page["items"],
                "has_next": has_next,
                "next_cursor": f"m:{extension_next}:{recovered_next}" if has_next else None}
    if source == "extension":
        if cursor and not cursor.startswith("e:"):
            raise HTTPException(422, "Invalid extension cursor")
        try:
            return _search_extension(user, q=q, category=category.strip(), specialty=specialty.strip(),
                                     specialty_exact=specialty_exact, state_code=state_code,
                                     zip_code=zip_code, radius_mi=radius_mi, resume=resume,
                                     contact=contact, cursor=cursor, limit=limit)
        except SQLAlchemyError as exc:
            raise HTTPException(503, "Extension directory is temporarily unavailable") from exc
    if cursor.startswith(("e:", "m:")):
        raise HTTPException(422, "Invalid cursor for this source")
    recovered_source = "" if source == "recovered" else source
    # Scan one indexed primary-key range at a time. No full-table COUNT or
    # OFFSET sort is required for the initial page or subsequent pages.
    rows = []
    try:
        with engine.connect() as conn:
            conn.execute(text("SET LOCAL statement_timeout = '30000ms'"))
            if radius_mi is not None:
                nearby = conn.execute(text('''SELECT z.zip::text FROM public.data_zip_centroids z
                    JOIN public.data_zip_centroids center ON center.zip = :zip
                    WHERE z.lat BETWEEN center.lat - :radius / 69.0 AND center.lat + :radius / 69.0
                      AND 3958.7613 * acos(least(1.0, greatest(-1.0,
                      sin(radians(center.lat)) * sin(radians(z.lat)) +
                      cos(radians(center.lat)) * cos(radians(z.lat)) *
                      cos(radians(z.lng) - radians(center.lng))))) <= :radius'''),
                    {"zip": zip_code, "radius": radius_mi}).scalars().all()
                if not nearby:
                    raise HTTPException(422, "This ZIP code has no location coordinates")
            for kind, code, pk in (("profile", "p", "provider_id"),
                                   ("license", "l", "license_record_id")):
                if recovered_source and recovered_source != kind:
                    continue
                if cursor and ((cursor[0] == "l" and code == "p") or
                               (cursor[0] == "p" and code == "l" and len(rows) >= limit + 1)):
                    continue
                filters, params = _conditions(
                    q, category.strip(), specialty.strip(), state_code, zip_code,
                    radius_mi, resume, contact, recovered_source, min_experience, max_experience,
                    specialty_exact, kind=kind)
                if radius_mi is not None:
                    params["nearby_zips"] = nearby
                filters.append("record_type = :kind")
                local = dict(params, kind=kind, take=limit + 1 - len(rows))
                if q:
                    filters.append(_search_clause(kind, q, local))
                if cursor and cursor[0] == code:
                    filters.append(f"{pk} > CAST(:after AS {'uuid' if code == 'p' else 'bigint'})")
                    local["after"] = cursor[2:]
                sql = f'''SELECT {_FIELDS} FROM public."New_provider_unified" AS u
                    WHERE {" AND ".join(filters)} ORDER BY {pk} LIMIT :take'''
                rows.extend(dict(r) for r in conn.execute(text(sql), local).mappings())
                if len(rows) >= limit + 1:
                    break
    except SQLAlchemyError as exc:
        raise HTTPException(503, "Data directory is temporarily unavailable") from exc
    has_next = len(rows) > limit
    page = rows[:limit]
    for row in page:
        row["provider_id"] = str(row["provider_id"]) if row["provider_id"] else None
        # Never return contact values or raw storage locations in a listing.
        row["display_name"] = _masked_name(row["display_name"])
        row.pop("first_name", None)
        row.pop("last_name", None)
    last = page[-1] if page else None
    next_cursor = (("p:" + last["provider_id"]) if last and last["record_type"] == "profile"
                   else ("l:" + str(last["license_record_id"])) if last else None)
    return {"items": page, "has_next": has_next, "next_cursor": next_cursor}


class DataCopilotQuery(BaseModel):
    message: str = Field(min_length=1, max_length=500)
    context: dict | None = None


_AI_DATA_ROLES = {
    "rn": "Registered Nurse", "registered nurses": "Registered Nurse",
    "np": "Nurse Practitioner", "nurse practitioners": "Nurse Practitioner",
    "fnp": "Family Nurse Practitioner",
    "pt": "Physical Therapist", "physical therapists": "Physical Therapist",
    "ot": "Occupational Therapist", "occupational therapists": "Occupational Therapist",
    "lpn": "Licensed Practical Nurse", "lvn": "Licensed Vocational Nurse",
    "pa": "Physician Assistant", "crna": "Nurse Anesthetist",
}


def _copilot_data_filters(message: str, context: dict | None = None) -> tuple[dict, list[str]]:
    """Translate a natural-language request into filters supported by Data."""
    from .profiles import _copilot_rule_filters
    from .provider_directory import _copilot_directory_filters

    prior = context if isinstance(context, dict) else {}
    if re.search(r"\b(new search|start over|reset|clear filters)\b", message, re.I):
        prior = {}
    allowed = ("q", "category", "specialty", "state_code", "zip_code", "radius_mi",
               "resume", "contact", "min_experience", "max_experience")
    filters = {key: prior[key] for key in allowed if prior.get(key) is not None and prior.get(key) != ""}
    parsed = _copilot_rule_filters(message)
    common, _ = _copilot_directory_filters(message, {
        "q": filters.get("q"), "state_code": filters.get("state_code"),
        "zip": filters.get("zip_code"), "radius_mi": filters.get("radius_mi"),
        "specialty_text": filters.get("specialty"),
    })
    if common.get("q"):
        query = str(common["q"]).strip()
        filters["q"] = _AI_DATA_ROLES.get(query.casefold(), query)
    if parsed.get("npi_number"):
        filters["q"] = parsed["npi_number"]
    if parsed.get("category") in _CATEGORIES:
        filters["category"] = parsed["category"]
    for source_key, target_key in (("state_code", "state_code"), ("zip", "zip_code"),
                                   ("radius_mi", "radius_mi")):
        if common.get(source_key):
            filters[target_key] = common[source_key]
    if common.get("specialty_text"):
        specialty = common["specialty_text"]
        # Source records commonly use ICU/ER/PACU rather than the NPI wording.
        if re.search(r"\bicu\b", message, re.I):
            specialty = "ICU"
        elif re.search(r"\bpacu\b", message, re.I):
            specialty = "PACU"
        elif re.search(r"\ber\b", message, re.I):
            specialty = "Emergency"
        filters["specialty"] = specialty
    if parsed.get("resume_status"):
        filters["resume"] = "with" if parsed["resume_status"] == "with_resume" else "without"
    if parsed.get("contact_available"):
        filters["contact"] = "with"
    for key in ("min_experience", "max_experience"):
        if parsed.get(key) is not None:
            filters[key] = parsed[key]
    notes = []
    if parsed.get("licensed_state") or parsed.get("compact"):
        notes.append("license eligibility")
    if parsed.get("travel_experience") or parsed.get("worked_at"):
        notes.append("work history")
    if parsed.get("contact_available") in {"both", "email", "phone"}:
        notes.append("specific email or phone availability")
    if parsed.get("city") and not filters.get("zip_code"):
        notes.append("city distance (enter a ZIP for radius search)")
    if not filters.get("zip_code"):
        filters.pop("radius_mi", None)
    return filters, notes


@router.post("/copilot")
def copilot_data(body: DataCopilotQuery, user: CurrentUser):
    _authorize(user)
    filters, unsupported = _copilot_data_filters(body.message, body.context)
    if not filters:
        return {"answer": "Try a profession, specialty, state, or ZIP code.",
                "filters": {}, "items": [], "total": 0, "has_next": False, "unsupported": unsupported}
    page = search_data(
        user=user, q=str(filters.get("q") or "")[:120],
        category=str(filters.get("category") or ""),
        specialty=str(filters.get("specialty") or ""),
        state_code=str(filters.get("state_code") or ""),
        zip_code=str(filters.get("zip_code") or ""),
        radius_mi=filters.get("radius_mi"),
        resume=str(filters.get("resume") or ""),
        contact=str(filters.get("contact") or ""),
        source="", min_experience=filters.get("min_experience"),
        max_experience=filters.get("max_experience"), cursor="", limit=12,
    )
    items = page["items"]
    note = (" I could not filter by " + ", ".join(unsupported) +
            " because these fields are not verified in Data.") if unsupported else ""
    answer = (f"Showing {len(items)} matching Data records" +
              (" (more available)." if page["has_next"] else ".") + note) if items else (
                  "No Data records matched those filters." + note)
    return {"answer": answer, "filters": filters, "items": items, "unsupported": unsupported,
            "total": len(items), "has_next": page["has_next"]}


@router.post("/contact/{provider_id}")
def data_contact(provider_id: str, request: Request, user: CurrentUser, db: DbSession):
    _authorize(user)
    if not re.fullmatch(r"[0-9a-f-]{36}", provider_id):
        raise HTTPException(404, "Record not found")
    row = db.execute(text(f'''SELECT first_name, last_name, email, phone, resume_url,
                                    ('short_source_document'=ANY(coalesce(quality_flags,ARRAY[]::text[]))) AS short_source
                             FROM public."New_provider" AS p
                             WHERE provider_id = :id AND review_status <> 'rejected'
                               AND {_UNSAFE_SCREEN.format(alias='p')}'''),
                     {"id": provider_id}).mappings().first()
    if not row:
        raise HTTPException(404, "Record not found")
    if not (row["email"] or row["phone"] or row["resume_url"]):
        raise HTTPException(404, "No contact or resume on file")
    charge = {"cost": 0, "balance": None}
    if settings.credits_enabled:
        try:
            charge = credits.charge(db, user.user_id, COST_REVEAL_CONTACT,
                                    entity_type="recovered_profile", entity_id=provider_id,
                                    idempotency_key=f"data-contact:{user.user_id}:profile:{provider_id}",
                                    note="Recovered data contact reveal")
        except credits.InsufficientCredits as exc:
            raise HTTPException(402, f"You need {exc.needed} credit(s) and have {exc.balance}.") from exc
    db.add(AuditLog(actor_user_id=user.user_id, action="recovered_data_contact_released",
                    entity_type="recovered_profile", entity_id=provider_id,
                    ip_address=request.client.host if request.client else None))
    db.commit()
    name = " ".join(part.strip() for part in (row["first_name"], row["last_name"]) if part and part.strip())
    return {"name": name or None, "email": row["email"], "phone": row["phone"],
            "has_resume": bool(row["resume_url"] and not row["short_source"]),
            "has_source_document": bool(row["resume_url"] and row["short_source"]),
            "credits_charged": charge.get("cost", 0), "credits_remaining": charge.get("balance")}


@router.post("/extension/contact/{candidate_id}")
def extension_contact(candidate_id: int, request: Request, user: CurrentUser, db: DbSession):
    _authorize(user)
    if not _extension_visible(candidate_id, user, db):
        raise HTTPException(404, "Record not found")
    row = db.execute(text("""SELECT name, emails, phones FROM medhunt.candidates
        WHERE id = :id"""), {"id": candidate_id}).mappings().first()
    if not row:
        raise HTTPException(404, "Record not found")
    emails, phones = _contact_values(row["emails"]), _contact_values(row["phones"])
    has_resume = bool(db.execute(text("""SELECT 1 FROM medhunt.resumes
        WHERE candidate_id = :id AND storage_provider = 'r2'
          AND nullif(object_key,'') IS NOT NULL LIMIT 1"""), {"id": candidate_id}).first())
    if not (emails or phones or has_resume):
        raise HTTPException(404, "No contact or resume on file")
    charge = {"cost": 0, "balance": None}
    if settings.credits_enabled:
        try:
            charge = credits.charge(db, user.user_id, COST_REVEAL_CONTACT,
                entity_type="medhunt_candidate", entity_id=str(candidate_id),
                idempotency_key=f"data-extension:{user.user_id}:{candidate_id}",
                note="Extension candidate contact reveal")
        except credits.InsufficientCredits as exc:
            raise HTTPException(402, f"You need {exc.needed} credit(s) and have {exc.balance}.") from exc
    db.add(AuditLog(actor_user_id=user.user_id, action="extension_contact_released",
        entity_type="medhunt_candidate", entity_id=str(candidate_id),
        ip_address=request.client.host if request.client else None))
    db.commit()
    return {"name": row["name"], "email": emails[0] if emails else None,
            "phone": phones[0] if phones else None, "has_resume": has_resume,
            "credits_charged": charge.get("cost", 0), "credits_remaining": charge.get("balance")}


@router.get("/extension/resume/{candidate_id}")
def extension_resume(candidate_id: int, user: CurrentUser, db: DbSession):
    _authorize(user)
    if not _extension_visible(candidate_id, user, db):
        raise HTTPException(404, "Record not found")
    if (settings.credits_enabled and user.role.value != "admin" and
            not credits.already_charged(db, f"data-extension:{user.user_id}:{candidate_id}")):
        raise HTTPException(403, "Reveal this record's contact first to view its resume")
    row = db.execute(text("""SELECT object_key, bucket FROM medhunt.resumes
        WHERE candidate_id = :id AND storage_provider = 'r2'
          AND nullif(object_key,'') IS NOT NULL
        ORDER BY created DESC, id DESC LIMIT 1"""),
        {"id": candidate_id}).mappings().first()
    if not row:
        raise HTTPException(404, "No cloud resume on file")
    if row["bucket"] != settings.s3_bucket or not settings.storage_enabled:
        raise HTTPException(503, "Resume storage is not configured for this bucket")
    try:
        url = storage.presigned_url(row["object_key"], expires=120)
    except Exception as exc:
        raise HTTPException(503, "Resume is temporarily unavailable") from exc
    db.add(AuditLog(actor_user_id=user.user_id, action="extension_resume_opened",
        entity_type="medhunt_candidate", entity_id=str(candidate_id)))
    db.commit()
    return {"url": url}


@router.get("/resume/{provider_id}")
def data_resume(provider_id: str, user: CurrentUser, db: DbSession):
    _authorize(user)
    if not re.fullmatch(r"[0-9a-f-]{36}", provider_id):
        raise HTTPException(404, "Record not found")
    row = db.execute(text(f'''SELECT resume_url, first_name, last_name, credential,
                                  headline, specialty, job_category, years_experience,
                                  city, state_code, zip_code, npi_number, work_authorization,
                                  resume_sections, work_history, education, skills,
                                  certifications, licenses, extracted_text
                           FROM public."New_provider" AS p
                             WHERE provider_id = :id AND review_status <> 'rejected'
                               AND {_UNSAFE_SCREEN.format(alias='p')}'''),
                     {"id": provider_id}).mappings().first()
    if not row or not row["resume_url"]:
        raise HTTPException(404, "No resume on file")
    # The same paid entitlement covers the résumé and contact. An admin may
    # inspect a recovered file for review without charging a personal account.
    if settings.credits_enabled and user.role.value != "admin" and not credits.already_charged(
            db, f"data-contact:{user.user_id}:profile:{provider_id}"):
        raise HTTPException(403, "Reveal this record's contact first to view its resume")
    key, is_local = storage.key_from_url(row["resume_url"])
    if is_local:
        raise HTTPException(404, "Local resume is unavailable")
    try:
        url = storage.presigned_url(key, expires=120)
    except Exception as exc:
        raise HTTPException(503, "Resume is temporarily unavailable") from exc
    db.add(AuditLog(actor_user_id=user.user_id, action="recovered_data_resume_opened",
                    entity_type="recovered_profile", entity_id=provider_id))
    db.commit()
    def resume_line(item):
        if isinstance(item, dict):
            return " · ".join(str(value).strip() for value in item.values()
                              if isinstance(value, (str, int, float)) and str(value).strip())
        return str(item).strip()

    sections = {}
    section_names = {
        "summary": "Professional Summary", "professional_summary": "Professional Summary",
        "experience": "Experience", "work_experience": "Experience",
        "education": "Education & Training", "training": "Education & Training",
        "skills": "Skills", "languages": "Languages",
        "certifications": "Certifications & Licensure", "licenses": "Certifications & Licensure",
    }
    for key, value in (row["resume_sections"] or {}).items():
        if key in {"source", "pages", "text_complete"}:
            continue
        label = section_names.get(key.casefold().replace(" ", "_"), key)
        lines = value if isinstance(value, list) else [value]
        sections.setdefault(label, []).extend(line for item in lines
                                               if (line := resume_line(item)))
    if not any(sections.values()) and row["extracted_text"]:
        sections["Professional Summary"] = [line.strip() for line in row["extracted_text"].splitlines()
                                             if line.strip()][:120]
    work = [({"title": item.get("title") or item.get("job_title"),
              "employer": item.get("employer") or item.get("employer_name"),
              "location": item.get("location"), "start": item.get("start") or item.get("start_date"),
              "end": item.get("end") or item.get("end_date")}
             if isinstance(item, dict) else {"title": resume_line(item)})
            for item in (row["work_history"] or [])]
    education = [({"degree": item.get("degree") or item.get("qualification"),
                  "field": item.get("field"),
                  "institution": item.get("institution") or item.get("school"),
                  "year": item.get("year")}
                 if isinstance(item, dict) else {"degree": resume_line(item)})
                 for item in (row["education"] or [])]
    skills = [resume_line(item) for item in (row["skills"] or []) if resume_line(item)]
    certifications = [resume_line(item) for item in (row["certifications"] or [])
                      if resume_line(item)]
    if certifications:
        sections.setdefault("Certifications & Licensure", []).extend(certifications)
    source_licenses = [resume_line(item) for item in (row["licenses"] or [])
                       if resume_line(item)]
    if source_licenses:
        sections.setdefault("Certifications & Licensure", []).extend(source_licenses)
    location = ", ".join(str(row[field]) for field in ("city", "state_code", "zip_code") if row[field])
    return {
        "name": " ".join(part for part in (row["first_name"], row["last_name"]) if part) or "Provider",
        "role": row["headline"] or row["specialty"] or row["job_category"],
        "location": location, "credential": row["credential"],
        "years_experience": row["years_experience"], "npi_number": row["npi_number"],
        "work_authorization": row["work_authorization"],
        "sections": sections, "work_history": work, "education": education,
        "skills": skills, "licenses": [],
        "can_download": False, "has_resume_file": False, "withheld": False,
        "original_url": url,
    }
