"""Repair only exact, source-supported license taxonomy labels.

Dry-run by default. Every update is recorded with the original values.
Generic role licenses do not imply a clinical specialty.
"""
from __future__ import annotations

import argparse
import json

import psycopg
from sqlalchemy.engine import make_url

from app.config import settings


# license_type, profession, required category, specialty, replacement category.
# The required category is an additional guard against rewriting unrelated rows.
MAP = [
    ("Medical Physician Asst", "Medicine", "Physician", None, "APP"),
    ("Psych/Mental Health NP", "Nursing", "Nursing", "Psychiatric-Mental Health Nurse Practitioner", "APP"),
    ("Adult/Gerontology NP", "Nursing", "Nursing", "Adult-Gerontology Nurse Practitioner", "APP"),
    ("Pediatric NP", "Nursing", "Nursing", "Pediatric Nurse Practitioner", "APP"),
    ("Psych/Mental Health CNS", "Nursing", "Nursing", "Psychiatric-Mental Health Clinical Nurse Specialist", "APP"),
    ("Adult/Gerontology CNS", "Nursing", "Nursing", "Adult-Gerontology Clinical Nurse Specialist", "APP"),
    ("Pediatric CNS", "Nursing", "Nursing", "Pediatric Clinical Nurse Specialist", "APP"),
    ("Oncology CNS", "Nursing", "Nursing", "Oncology Clinical Nurse Specialist", "APP"),
    ("Neonatal CNS", "Nursing", "Nursing", "Neonatal Clinical Nurse Specialist", "APP"),
    ("Clinical Nurse Specialist", "Nursing", "Nursing", None, "APP"),
    ("APRN CNP Adult/gerontology", "Nursing", "APP", "Adult-Gerontology Nurse Practitioner", None),
    ("APRN CNP Psychiatric/mental health", "Nursing", "APP", "Psychiatric-Mental Health Nurse Practitioner", None),
    ("APRN CNP Pediatric", "Nursing", "APP", "Pediatric Nurse Practitioner", None),
    ("APRN CNP Neonatal", "Nursing", "APP", "Neonatal Nurse Practitioner", None),
    ("APRN CNS Psychiatric/mental health", "Nursing", "APP", "Psychiatric-Mental Health Clinical Nurse Specialist", None),
    ("APRN CNS Adult/gerontology", "Nursing", "APP", "Adult-Gerontology Clinical Nurse Specialist", None),
    ("Mental Health Counselor, Art Therapy Specialty (LMHC-AS)", None,
     "Mental & Behavioral Health", "Art Therapy", None),
    ("Chemical Dependency Professional", "Mental Health", None, None, "Mental & Behavioral Health"),
    ("Associate Counselor of Mental Health", "Mental Health", None, None, "Mental & Behavioral Health"),
    ("Conditional Clinical MH Counselor", "Mental Health", None, None, "Mental & Behavioral Health"),
    ("Pastoral Psychotherapist", "Mental Health", None, None, "Mental & Behavioral Health"),
    ("Professional Art Therapist", "Mental Health", None, "Art Therapy", "Mental & Behavioral Health"),
    ("Professional Art Therapist (LPAT)", None, None, "Art Therapy", "Mental & Behavioral Health"),
    ("Nuclear Medicine Technologist", None, None, "Nuclear Medicine Technology", "Allied Health & Technicians"),
    ("Physicians Assistant", None, None, None, "APP"),
    ("Psychoanalyst", None, None, None, "Mental & Behavioral Health"),
    ("Psychoanalyst - Interim Telehealth Registration", None, None, None, "Mental & Behavioral Health"),
    ("Assistant Behavioral Analyst License", None, None, None, "Therapy"),
    ("Perfusionist", "Medicine", None, None, "Allied Health & Technicians"),
    ("Orthotist", "Medicine", None, None, "Allied Health & Technicians"),
    ("Prosthetist", "Medicine", None, None, "Allied Health & Technicians"),
    ("Polysomnographer", "Medical Practice", None, None, "Allied Health & Technicians"),
    ("Orthotic Fitter", "Medicine", None, None, "Allied Health & Technicians"),
    ("Pedorthist", "Medicine", None, None, "Allied Health & Technicians"),
    ("Nuclear Medicine Technologist - Provisional", None, None,
     "Nuclear Medicine Technology", "Allied Health & Technicians"),
    ("Limited Speech Pathologist License", None, None, None, "Therapy"),
    ("Speech/Lang. Path.-Provisional", "Speech Language Path./Audio", None, None, "Therapy"),
    ("Temporary Speech/Language", "Speech and Hearing", None, None, "Therapy"),
    ("Denturist License", None, None, None, "Dental"),
    ("Psychological Assistant", "Psychology", None, None, "Mental & Behavioral Health"),
    ("Certified Professional Midwife", "Medical Practice", None, None, "APP"),
    ("Mental Health Interstate Telehealth Registration", "Mental Health", None, None,
     "Mental & Behavioral Health"),
    ("Temporary MD License", "Medicine", None, None, "Physician"),
    ("Medical Interstate Telehealth Registration-MD-DO", "Medical Practice", None, None,
     "Physician"),
    # The PA board calls this a behavioral treatment role; the product's
    # existing behavior-role taxonomy groups these roles under Therapy.
    ("Behavior Specialist", "Medicine", None, None, "Therapy"),
]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    url = make_url(settings.database_url)
    if url.get_backend_name() != "postgresql" or url.database != "neondb":
        raise SystemExit("Refusing to access a database other than neondb")
    raw = url.render_as_string(hide_password=False).replace("postgresql+psycopg://", "postgresql://", 1)
    mapping = json.dumps([dict(license_type=t, profession=p, required_category=c,
                               new_specialty=s, new_category=n) for t, p, c, s, n in MAP])
    select = '''WITH mapping AS (
        SELECT * FROM jsonb_to_recordset(%s::jsonb) AS x(
            license_type text,profession text,required_category text,
            new_specialty text,new_category text)
    ) SELECT l.license_record_id,l.license_type,l.profession,l.specialty,l.job_category,
             m.new_specialty,m.new_category
        FROM public."New_provider_license" l JOIN mapping m
          ON l.license_type=m.license_type
         AND l.profession IS NOT DISTINCT FROM m.profession
         AND l.job_category IS NOT DISTINCT FROM m.required_category
        WHERE l.review_status<>'rejected' AND
          ((m.new_specialty IS NOT NULL AND l.specialty IS NULL) OR
           (m.new_category IS NOT NULL AND l.job_category IS DISTINCT FROM m.new_category))'''
    with psycopg.connect(raw, connect_timeout=15) as db:
        if not args.apply:
            db.read_only = True
        with db.cursor() as cur:
            cur.execute("SET statement_timeout='180000ms'")
            cur.execute(select, (mapping,))
            rows = cur.fetchall()
            from collections import Counter
            summary = Counter((r[1], r[2], r[4], r[5], r[6]) for r in rows)
            print("ELIGIBLE", len(rows), flush=True)
            for key, count in summary.most_common():
                print(count, key, flush=True)
            if not args.apply or not rows:
                return
            cur.execute('''CREATE TABLE IF NOT EXISTS public."New_provider_license_taxonomy_repair_20261201" (
                license_record_id bigint PRIMARY KEY,
                old_specialty text, new_specialty text,
                old_category text, new_category text,
                license_type text, profession text,
                repaired_at timestamptz NOT NULL DEFAULT now())''')
            cur.execute('''CREATE TEMP TABLE license_taxonomy_batch (
                license_record_id bigint PRIMARY KEY, license_type text, profession text,
                old_specialty text, old_category text, new_specialty text, new_category text
            ) ON COMMIT DROP''')
            with cur.copy('COPY license_taxonomy_batch FROM STDIN') as copy:
                for rid, title, profession, old_specialty, old_category, specialty, category in rows:
                    copy.write_row((rid, title, profession, old_specialty, old_category,
                                    specialty or old_specialty, category or old_category))
            cur.execute('''INSERT INTO public."New_provider_license_taxonomy_repair_20261201"
                (license_record_id,old_specialty,new_specialty,old_category,new_category,
                 license_type,profession)
                SELECT b.license_record_id,b.old_specialty,b.new_specialty,b.old_category,
                       b.new_category,b.license_type,b.profession
                FROM license_taxonomy_batch b JOIN public."New_provider_license" l USING (license_record_id)
                WHERE l.review_status<>'rejected' AND l.specialty IS NOT DISTINCT FROM b.old_specialty
                  AND l.job_category IS NOT DISTINCT FROM b.old_category
                ON CONFLICT DO NOTHING''')
            cur.execute('''UPDATE public."New_provider_license" l SET
                specialty=b.new_specialty,job_category=b.new_category,
                quality_flags=l.quality_flags || ARRAY['taxonomy_from_exact_license_source']::text[]
                FROM license_taxonomy_batch b
                JOIN public."New_provider_license_taxonomy_repair_20261201" a
                  ON a.license_record_id=b.license_record_id
                WHERE l.license_record_id=b.license_record_id AND l.review_status<>'rejected'
                  AND l.specialty IS NOT DISTINCT FROM b.old_specialty
                  AND l.job_category IS NOT DISTINCT FROM b.old_category''')
            print("APPLIED",cur.rowcount,flush=True)
        db.commit()


if __name__ == "__main__":
    main()
