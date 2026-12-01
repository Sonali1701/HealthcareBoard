"""Fill only explicit specialty/modality values in recovered license rows.

This is intentionally conservative: generic professions and permit types that
do not name a focus remain blank. Dry-run by default. Every applied change is
recorded with its original source label and category.
"""
from __future__ import annotations

import argparse
import json

import psycopg
from sqlalchemy.engine import make_url

from app.config import settings


# Exact source license title -> canonical specialty. A source category guard
# ensures a repeated title in another profession group cannot be rewritten.
MAP = [
    ("Diagnostic Computed Tomography", "Diagnostic Computed Tomography", "Allied Health & Technicians"),
    ("Nuclear Medicine Technologist", "Nuclear Medicine Technology", "Allied Health & Technicians"),
    ("Radiation Therapist", "Radiation Therapy", "Allied Health & Technicians"),
    ("Optometrist-Therapeutics and Glaucoma", "Therapeutic Optometry and Glaucoma", "Optometry"),
    ("Optometrist-Therapeutics", "Therapeutic Optometry", "Optometry"),
    ("Therapeutic Optometrist", "Therapeutic Optometry", "Optometry"),
    ("Optometrist-Diagnostics", "Diagnostic Optometry", "Optometry"),
    ("Orthodontics Specialty Permit", "Orthodontics", "Dental"),
    ("Periodontics Specialty Permit", "Periodontics", "Dental"),
    ("Endodontics Specialty Permit", "Endodontics", "Dental"),
    ("Pediatric-Pedodontic Spec Prmt", "Pediatric Dentistry", "Dental"),
    ("Oral & Max Rad Spec Prmt", "Oral and Maxillofacial Radiology", "Dental"),
]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="write changes; otherwise report eligible rows")
    args = parser.parse_args()
    url = make_url(settings.database_url)
    if url.get_backend_name() != "postgresql" or url.database != "neondb":
        raise SystemExit("Refusing to access a database other than neondb")
    raw = url.render_as_string(hide_password=False).replace("postgresql+psycopg://", "postgresql://", 1)
    mapping = json.dumps([dict(license_type=title, new_specialty=specialty, required_category=category)
                          for title, specialty, category in MAP])
    query = '''WITH mapping AS (
        SELECT * FROM jsonb_to_recordset(%s::jsonb) AS x(
            license_type text,new_specialty text,required_category text)
    ) SELECT l.license_record_id,l.license_type,l.profession,l.specialty,l.job_category,
             m.new_specialty
        FROM public."New_provider_license" l JOIN mapping m
          ON l.license_type=m.license_type AND l.job_category=m.required_category
        WHERE l.review_status<>'rejected' AND l.specialty IS NULL'''
    with psycopg.connect(raw, connect_timeout=15) as db:
        if not args.apply:
            db.read_only = True
        with db.cursor() as cur:
            cur.execute("SET statement_timeout='180000ms'")
            cur.execute(query, (mapping,))
            rows = cur.fetchall()
            from collections import Counter
            summary = Counter((r[1], r[2], r[4], r[5]) for r in rows)
            print("ELIGIBLE", len(rows), flush=True)
            for key, count in summary.most_common():
                print(count, key, flush=True)
            if not args.apply or not rows:
                return
            cur.execute('''CREATE TABLE IF NOT EXISTS public."New_provider_license_specialty_repair_20261201" (
                license_record_id bigint PRIMARY KEY,
                old_specialty text,
                new_specialty text NOT NULL,
                license_type text,
                profession text,
                job_category text,
                repaired_at timestamptz NOT NULL DEFAULT now())''')
            cur.execute("CREATE TEMP TABLE specialty_repair_batch (license_record_id bigint PRIMARY KEY, license_type text, profession text, old_specialty text, job_category text, new_specialty text) ON COMMIT DROP")
            with cur.copy("COPY specialty_repair_batch FROM STDIN") as copy:
                for row in rows:
                    copy.write_row((row[0], row[1], row[2], row[3], row[4], row[5]))
            cur.execute('''INSERT INTO public."New_provider_license_specialty_repair_20261201"
                (license_record_id,old_specialty,new_specialty,license_type,profession,job_category)
                SELECT b.license_record_id,b.old_specialty,b.new_specialty,b.license_type,b.profession,b.job_category
                FROM specialty_repair_batch b
                JOIN public."New_provider_license" l USING (license_record_id)
                WHERE l.review_status<>'rejected' AND l.specialty IS NULL
                  AND l.license_type=b.license_type AND l.job_category=b.job_category
                ON CONFLICT DO NOTHING''')
            cur.execute('''UPDATE public."New_provider_license" l
                SET specialty=b.new_specialty,
                    quality_flags=l.quality_flags || ARRAY['specialty_from_explicit_license_title']::text[]
                FROM specialty_repair_batch b
                JOIN public."New_provider_license_specialty_repair_20261201" a USING (license_record_id)
                WHERE l.license_record_id=b.license_record_id AND l.review_status<>'rejected'
                  AND l.specialty IS NULL AND l.license_type=b.license_type
                  AND l.job_category=b.job_category''')
            print("APPLIED", cur.rowcount, flush=True)
        db.commit()


if __name__ == "__main__":
    main()
