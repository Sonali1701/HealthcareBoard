"""Separate APRN clinical specialties from prescribing/permit endorsements.

The source token list is closed: unexpected tokens are left unchanged for review.
Dry-run by default and every applied change is audited.
"""
from __future__ import annotations

import argparse
from collections import Counter
import psycopg
from sqlalchemy.engine import make_url
from app.config import settings

ENDORSEMENTS = {"Prescription Authority", "Independent Practice", "Controlled Substance",
                "Pro Bono Endorsement"}
CLINICAL = {
    "Family Nurse Practitioner": "Family Nurse Practitioner",
    "Psychiatric-Mental Health Nurse Practitioner": "Psychiatric-Mental Health Nurse Practitioner",
    "Adult Gerontology Nurse Practitioner": "Adult-Gerontology Nurse Practitioner",
    "Certified Registered Nurse Anesthetist": "Certified Registered Nurse Anesthetist",
    "Adult Nurse Practitioner": "Adult Nurse Practitioner",
    "Certified Nurse Midwife": "Certified Nurse Midwife",
    "Adult Gerontology Acute Care Nurse Practitioner": "Adult-Gerontology Acute Care Nurse Practitioner",
    "Women's Health/Gender Related": "Women's Health/Gender Related",
    "Family Psych & Mental Health Nurse Practitioner": "Family Psychiatric-Mental Health Nurse Practitioner",
    "Pediatric Nurse Practitioner": "Pediatric Nurse Practitioner",
    "Adult Psych & Mental Health Nurse Practitioner": "Adult Psychiatric-Mental Health Nurse Practitioner",
    "Acute Care Nurse Practitioner": "Acute Care Nurse Practitioner",
    "Adult Psych & Mental Health CNS": "Adult Psychiatric-Mental Health Clinical Nurse Specialist",
    "Gerontological Nurse Practitioner": "Gerontological Nurse Practitioner",
    "Neonatal Nurse Practitioner": "Neonatal Nurse Practitioner",
    "Child/Adolescent Psych & Mental Health CNS":
        "Child and Adolescent Psychiatric-Mental Health Clinical Nurse Specialist",
    "Pediatric Mental Health Specialist": "Pediatric Mental Health Specialist",
    "Emergency Nurse Practitioner": "Emergency Nurse Practitioner",
    "Orthopedic Nurse Practitioner": "Orthopedic Nurse Practitioner",
    "Oncology Nurse Practitioner": "Oncology Nurse Practitioner",
}


def normalize(value: str) -> str | None | bool:
    parts = [part.strip() for part in value.split(",")]
    if any(part not in ENDORSEMENTS and part not in CLINICAL for part in parts):
        return False  # not enough source certainty to change this row
    clinical = list(dict.fromkeys(CLINICAL[part] for part in parts if part in CLINICAL))
    return ", ".join(clinical) if clinical else None


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    url = make_url(settings.database_url)
    if url.get_backend_name() != "postgresql" or url.database != "neondb":
        raise SystemExit("Expected neondb")
    raw = url.render_as_string(hide_password=False).replace("postgresql+psycopg://", "postgresql://", 1)
    with psycopg.connect(raw, connect_timeout=15) as db:
        if not args.apply:
            db.read_only = True
        with db.cursor() as cur:
            cur.execute("SET statement_timeout='120000ms'")
            cur.execute('''SELECT license_record_id,specialty,job_category,profession
                FROM public."New_provider_license" WHERE review_status<>'rejected'
                  AND license_type='Advanced Practice Registered Nurse'
                  AND job_category='APP' AND specialty IS NOT NULL''')
            rows = cur.fetchall()
            changes = []
            skipped = []
            for rid, old, category, profession in rows:
                new = normalize(old)
                if new is False:
                    skipped.append(old)
                elif new != old:
                    changes.append((rid,old,new,category,profession))
            print("SOURCE_ROWS",len(rows),"CHANGES",len(changes),
                  "NEW_SPECIALTY",sum(r[2] is not None for r in changes),
                  "CLEAR_ENDORSEMENT_ONLY",sum(r[2] is None for r in changes),
                  "SKIPPED",len(skipped),flush=True)
            print("TOP_TARGETS",Counter(r[2] for r in changes).most_common(25),flush=True)
            print("SKIPPED_VALUES",Counter(skipped).most_common(12),flush=True)
            if not args.apply or not changes:
                return
            cur.execute('''CREATE TABLE IF NOT EXISTS public."New_provider_license_taxonomy_repair_20261201" (
                license_record_id bigint PRIMARY KEY,
                old_specialty text, new_specialty text,
                old_category text, new_category text,
                license_type text, profession text,
                repaired_at timestamptz NOT NULL DEFAULT now())''')
            cur.execute('''CREATE TEMP TABLE aprn_specialty_batch (
                license_record_id bigint PRIMARY KEY,old_specialty text,new_specialty text,
                old_category text,profession text
            ) ON COMMIT DROP''')
            with cur.copy('COPY aprn_specialty_batch FROM STDIN') as copy:
                for row in changes:
                    copy.write_row(row)
            cur.execute('''INSERT INTO public."New_provider_license_taxonomy_repair_20261201"
                (license_record_id,old_specialty,new_specialty,old_category,new_category,
                 license_type,profession)
                SELECT b.license_record_id,b.old_specialty,b.new_specialty,
                       b.old_category,b.old_category,'Advanced Practice Registered Nurse',b.profession
                FROM aprn_specialty_batch b JOIN public."New_provider_license" l USING (license_record_id)
                WHERE l.review_status<>'rejected' AND l.specialty=b.old_specialty
                  AND l.job_category=b.old_category
                ON CONFLICT DO NOTHING''')
            cur.execute('''UPDATE public."New_provider_license" l SET specialty=b.new_specialty,
                quality_flags=l.quality_flags || ARRAY['aprn_specialty_from_source_tokens']::text[]
                FROM aprn_specialty_batch b
                JOIN public."New_provider_license_taxonomy_repair_20261201" a
                  ON a.license_record_id=b.license_record_id AND a.old_specialty=b.old_specialty
                WHERE l.license_record_id=b.license_record_id AND l.review_status<>'rejected'
                  AND l.specialty=b.old_specialty AND l.job_category=b.old_category''')
            print("APPLIED",cur.rowcount,flush=True)
        db.commit()


if __name__ == "__main__":
    main()
