"""Repair clear Data-tab name and false-MD defects using source evidence.

Dry-run by default. --apply writes an audit row before changing each profile.
Only NPI names also present in the stored resume header are trusted. A
non-physician's MD value from the old parser is replaced with a compatible
source role or cleared; a claimed MD in the header is left for review.
"""
from __future__ import annotations

import argparse
import re
import uuid
from collections import Counter
from pathlib import Path

import psycopg
from psycopg.rows import dict_row
from sqlalchemy.engine import make_url

from app.config import settings
from app.importers.parsing import _title_name, is_real_name, parse_resume


NAME_PROBLEM = re.compile(
    r"\b(?:LLC|INC|CORP|HOSPITAL|CLINIC|HEALTH CARE|URGENT CARE|"
    r"HOME HEALTH|PHARMACY|UNIVERSITY|INSTITUTE|MEDICAL CENTER)\b", re.I)
HONORIFIC = re.compile(r"^(?:dr|mr|mrs|ms|miss)\.?$", re.I)
BAD_SURNAME = re.compile(
    r"^(?:MD|DO|PHD|ED\.?D|RN|NP|PA|C\.?N\.?P|FASCP|FAGD|ATC|D\.?C|O\.?D|LLC|INC|CORP|"
    r"PHARMACY|JR|SR|IL|III|IV)\.?$", re.I)
SUFFIX_SURNAME = re.compile(r"^(?:JR|SR|IL|III|IV)\.?$", re.I)


def compatible(value: str | None, category: str | None) -> str | None:
    if not value:
        return None
    value = value.strip()
    code = re.sub(r"[^A-Z0-9]", "", value.upper())
    category = (category or "").lower()
    allowed = {
        "nursing": {"RN", "LPN", "LVN", "CNA"},
        "app": {"NP", "PA", "PAC", "CRNA", "CNM", "DNP", "FNP", "APRN"},
        "pharmacy": {"PHARMD", "PHARMACIST", "RPH"},
        "therapy": {"PT", "OT", "DPT", "OTRL", "COTA"},
        "dental": {"DDS", "DMD", "DENTIST"},
        "optometry": {"OD", "OPTOMETRIST"},
        "podiatry": {"DPM", "PODIATRIST"},
        "chiropractic": {"DC", "CHIROPRACTOR"},
    }
    if category in allowed and code in allowed[category]:
        return value
    return None


def name_is_bad(first: str | None, last: str | None) -> bool:
    full = f"{first or ''} {last or ''}"
    return bool(not is_real_name(first, last)
                or HONORIFIC.fullmatch(first or "") or BAD_SURNAME.fullmatch(last or "")
                or "@" in (last or "") or NAME_PROBLEM.search(full))


def name_in_header(first: str, last: str, header: str) -> bool:
    words = set(re.findall(r"[a-z]+", header[:700].casefold()))
    return all(part in words for part in re.findall(r"[a-z]+", (first + " " + last).casefold()))


def direct_url(raw: str, database: str | None = None) -> str:
    url = make_url(raw)
    if database:
        url = url.set(database=database)
    if url.get_backend_name() != "postgresql":
        raise SystemExit("Postgres is required")
    return url.render_as_string(hide_password=False).replace("postgresql+psycopg://", "postgresql://", 1)


def load_npi(npis: set[str]) -> dict[str, dict]:
    raw = settings.provider_directory_database_url or settings.database_url
    database = None if settings.provider_directory_database_url else settings.provider_directory_database_name
    url = direct_url(raw, database)
    if make_url(url).database != "healthcare_provider_directory":
        raise SystemExit("Refusing to read an unexpected provider database")
    found = {}
    with psycopg.connect(url, connect_timeout=15, row_factory=dict_row,
                         options="-c default_transaction_read_only=on") as db:
        items = sorted(npis)
        for start in range(0, len(items), 1000):
            with db.cursor() as cur:
                cur.execute("SELECT npi, first_name, last_name, credential FROM provider_directory WHERE npi=ANY(%s)",
                            (items[start:start + 1000],))
                found.update({row["npi"].strip(): row for row in cur})
    return found


AUDIT_DDL = '''CREATE TABLE IF NOT EXISTS public."New_provider_visible_repair_20261201" (
    provider_id uuid PRIMARY KEY,
    old_first_name text NOT NULL, old_last_name text NOT NULL,
    new_first_name text NOT NULL, new_last_name text NOT NULL,
    old_credential text, new_credential text,
    source_npi text, reasons text[] NOT NULL,
    repaired_at timestamptz NOT NULL DEFAULT now()
)'''


def apply_batch(db, batch: list[tuple]) -> int:
    with db.cursor() as cur:
        cur.execute('''CREATE TEMP TABLE visible_repair_batch (
            provider_id uuid PRIMARY KEY, old_first text, old_last text,
            old_credential text, new_first text, new_last text,
            new_credential text, source_npi text, reasons text[]
        ) ON COMMIT DROP''')
        with cur.copy('COPY visible_repair_batch FROM STDIN') as copy:
            for row in batch:
                copy.write_row(row)
        cur.execute('''INSERT INTO public."New_provider_visible_repair_20261201"
            (provider_id,old_first_name,old_last_name,new_first_name,new_last_name,
             old_credential,new_credential,source_npi,reasons)
            SELECT b.provider_id,b.old_first,b.old_last,b.new_first,b.new_last,
                   b.old_credential,b.new_credential,b.source_npi,b.reasons
            FROM visible_repair_batch b JOIN public."New_provider" p USING (provider_id)
            WHERE p.first_name IS NOT DISTINCT FROM b.old_first
              AND p.last_name IS NOT DISTINCT FROM b.old_last
              AND p.credential IS NOT DISTINCT FROM b.old_credential
              AND p.review_status <> 'rejected'
            ON CONFLICT (provider_id) DO UPDATE SET
                new_first_name=excluded.new_first_name,
                new_last_name=excluded.new_last_name,
                new_credential=excluded.new_credential,
                reasons=(SELECT array_agg(DISTINCT reason)
                         FROM unnest(public."New_provider_visible_repair_20261201".reasons || excluded.reasons) reason),
                repaired_at=now()''')
        cur.execute('''UPDATE public."New_provider" p SET
            first_name=b.new_first, last_name=b.new_last,
            credential=b.new_credential,
            quality_flags=p.quality_flags || b.reasons,
            updated_at=now()
            FROM visible_repair_batch b
            JOIN public."New_provider_visible_repair_20261201" a USING (provider_id)
            WHERE p.provider_id=b.provider_id AND p.review_status <> 'rejected'
              AND p.first_name IS NOT DISTINCT FROM b.old_first
              AND p.last_name IS NOT DISTINCT FROM b.old_last
              AND p.credential IS NOT DISTINCT FROM b.old_credential''')
        changed = cur.rowcount
    db.commit()
    return changed


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    url = direct_url(settings.database_url)
    if make_url(url).database != "neondb":
        raise SystemExit("Refusing to access a database other than neondb")
    sql = '''SELECT provider_id,first_name,last_name,credential,job_category,npi_number,
                    left(extracted_text,1800) AS source_header
             FROM public."New_provider" WHERE provider_id >= %s AND provider_id < %s
             AND review_status <> 'rejected'
             AND source_kind='resume' AND parser_version='r2-recovery-1'
             AND ((upper(btrim(credential))='MD' AND job_category<>'Physician')
                OR first_name ~* '^(Dr|Mr|Mrs|Ms|Miss|Name)\\.?$'
                OR first_name ~* '^(Dentist|Nurse|Pharmacist|Physician|Psychologist|Therapist|Registered|Certified|Licensed|Clinical|Medical|Technician|Specialist)\\.?$'
                OR last_name ~* '^(MD|DO|PHD|ED\\.?D|RN|NP|PA|C\\.?N\\.?P|FASCP|ATC|LLC|INC|CORP|PHARMACY|JR|SR|IL|III|IV)\\.?$'
                OR concat_ws(' ',first_name,last_name) ~* '(LLC|INC|CORP|HOSPITAL|CLINIC|HEALTH CARE|URGENT CARE|HOME HEALTH|PHARMACY|UNIVERSITY|INSTITUTE|MEDICAL CENTER)')'''
    rows = []
    with psycopg.connect(url, connect_timeout=15, row_factory=dict_row,
                         options="-c default_transaction_read_only=on") as db:
        with db.cursor() as cur:
            cur.execute("SET statement_timeout='120000ms'")
            for prefix in range(16):
                lower = uuid.UUID(int=prefix << 124)
                upper = uuid.UUID(int=(prefix + 1) << 124) if prefix < 15 else uuid.UUID(int=(1 << 128) - 1)
                cur.execute(sql, (lower, upper))
                batch = cur.fetchall()
                rows.extend(batch)
                print("SCAN_PREFIX", format(prefix, "x"), len(batch), flush=True)
    npis = {r["npi_number"] for r in rows if r["npi_number"]}
    registry = load_npi(npis)
    counts = Counter()
    fixes = []
    for row in rows:
        first, last, old_credential = row["first_name"], row["last_name"], row["credential"]
        new_first, new_last, new_credential = first, last, old_credential
        header = row["source_header"] or ""
        npi = row["npi_number"]
        source = registry.get(npi) if npi else None
        proven_npi = bool(source and npi in header and
                          name_in_header(source["first_name"], source["last_name"], header))
        reasons = []
        if name_is_bad(first, last) or (first, last) == ("Name", "Alemayehu"):
            counts["bad_names_seen"] += 1
            if (first, last) == ("Name", "Alemayehu") and re.search(
                    r"(?im)^\s*NAME\s+ALEMAYEHU\s*$", header[:150]):
                # This source spells the two names on successive header lines.
                if re.search(r"(?im)^\s*ASSEFA\s*$", header[:150]):
                    new_first, new_last = "Alemayehu", "Assefa"
                    reasons.append("name_from_explicit_resume_header")
            elif proven_npi and is_real_name(source["first_name"], source["last_name"]):
                new_first = _title_name(source["first_name"])
                new_last = _title_name(source["last_name"])
                if (new_first, new_last) != (first, last):
                    reasons.append("name_from_matching_npi_and_resume_header")
            elif SUFFIX_SURNAME.fullmatch(last or "") and header:
                parsed_name = parse_resume(header, Path("source.txt"))
                candidate = parsed_name.get("last_name")
                first_line = header.splitlines()[0]
                if (candidate and candidate.casefold() != (last or "").casefold()
                        and parsed_name.get("first_name", "").casefold() == (first or "").casefold()
                        and is_real_name(first, candidate)
                        and re.search(rf"\b{re.escape(candidate)}\b", first_line, re.I)):
                    new_last = candidate
                    reasons.append("surname_from_resume_header_before_suffix")
                else:
                    counts["name_unresolved"] += 1
            elif HONORIFIC.fullmatch(first or "") and header:
                parsed_name = parse_resume(header, Path("source.txt"))
                candidate_first = parsed_name.get("first_name")
                candidate_last = parsed_name.get("last_name")
                old_last = (last or "").casefold().strip(" .")
                if (candidate_first and candidate_last
                        and is_real_name(candidate_first, candidate_last)
                        and name_in_header(candidate_first, candidate_last, header[:350])
                        and (old_last == candidate_last.casefold()
                             or old_last.endswith(" " + candidate_last.casefold())
                             or BAD_SURNAME.fullmatch(last or ""))):
                    new_first, new_last = candidate_first, candidate_last
                    reasons.append("name_from_resume_header_with_matching_surname")
                else:
                    counts["name_unresolved"] += 1
            elif npi and npi in header and header and not is_real_name(first, last):
                parsed_name = parse_resume(header, Path("source.txt"))
                candidate_first = parsed_name.get("first_name")
                candidate_last = parsed_name.get("last_name")
                if (candidate_first and candidate_last
                        and is_real_name(candidate_first, candidate_last)
                        and name_in_header(candidate_first, candidate_last, header[:350])):
                    new_first, new_last = candidate_first, candidate_last
                    reasons.append("name_from_npi_labeled_resume_header")
                else:
                    counts["name_unresolved"] += 1
            else:
                counts["name_unresolved"] += 1
        if (old_credential or "").strip().upper() == "MD" and row["job_category"] != "Physician":
            counts["nonphysician_md_seen"] += 1
            parsed = parse_resume(header, Path("source.txt")).get("profession_type") if header else None
            if (parsed or "").upper() == "MD":
                counts["md_source_claim_or_ambiguous"] += 1
            else:
                registry_credential = compatible(source["credential"], row["job_category"]) if proven_npi else None
                new_credential = registry_credential or compatible(parsed, row["job_category"])
                if new_credential != old_credential:
                    reasons.append("false_md_removed_from_nonphysician_resume")
        if reasons:
            fixes.append((row["provider_id"], first, last, old_credential,
                          new_first, new_last, new_credential,
                          npi if proven_npi else None, reasons))
            for reason in reasons:
                counts[reason] += 1
    print("SCANNED", len(rows), "NPI_MATCHES", len(registry), "COUNTS", dict(counts), flush=True)
    if not args.apply:
        return
    with psycopg.connect(url, connect_timeout=15) as db:
        with db.cursor() as cur:
            cur.execute(AUDIT_DDL)
        db.commit()
        changed = 0
        for start in range(0, len(fixes), 2000):
            changed += apply_batch(db, fixes[start:start + 2000])
            print("APPLIED", changed, "OF", len(fixes), flush=True)
    print("DONE", changed, flush=True)


if __name__ == "__main__":
    main()
