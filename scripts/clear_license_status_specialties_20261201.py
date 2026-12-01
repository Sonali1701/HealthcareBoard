"""Clear exact license-status and endorsement values mislabeled as specialty.

Dry-run by default; the original value is retained in the taxonomy audit table.
"""
from __future__ import annotations

import argparse
import json
import psycopg
from sqlalchemy.engine import make_url
from app.config import settings

CASES = [
    ("Single State", "Registered Nurse", None),
    ("Multistate", "Registered Nurse", None),
    ("Single State", "Licensed Practical Nurse", None),
    ("Multistate", "Licensed Practical Nurse", None),
    ("Single State", "Licensed Nursing Assistant", None),
    ("Prescriptive Authority Endorsement", "Naturopathic Physician", None),
    ("Medication Nursing Assistant Endorsement", "Licensed Nursing Assistant", None),
]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    url = make_url(settings.database_url)
    if url.get_backend_name() != "postgresql" or url.database != "neondb":
        raise SystemExit("Expected neondb")
    raw = url.render_as_string(hide_password=False).replace("postgresql+psycopg://", "postgresql://", 1)
    cases = json.dumps([dict(specialty=s, license_type=t, profession=p) for s, t, p in CASES])
    select = '''WITH targets AS (
        SELECT * FROM jsonb_to_recordset(%s::jsonb) AS x(
            specialty text,license_type text,profession text)
    ) SELECT l.license_record_id,l.specialty,l.job_category,l.license_type,l.profession
        FROM public."New_provider_license" l JOIN targets t
          ON l.specialty=t.specialty AND l.license_type=t.license_type
         AND l.profession IS NOT DISTINCT FROM t.profession
        WHERE l.review_status<>'rejected' '''
    with psycopg.connect(raw, connect_timeout=15) as db:
        if not args.apply:
            db.read_only = True
        with db.cursor() as cur:
            cur.execute("SET statement_timeout='180000ms'")
            cur.execute(select,(cases,))
            rows=cur.fetchall()
            from collections import Counter
            print("ELIGIBLE",len(rows),Counter((r[1],r[3]) for r in rows),flush=True)
            if not args.apply or not rows:
                return
            cur.execute('''CREATE TABLE IF NOT EXISTS public."New_provider_license_taxonomy_repair_20261201" (
                license_record_id bigint PRIMARY KEY,
                old_specialty text, new_specialty text,
                old_category text, new_category text,
                license_type text, profession text,
                repaired_at timestamptz NOT NULL DEFAULT now())''')
            cur.execute('''CREATE TEMP TABLE status_specialty_batch (
                license_record_id bigint PRIMARY KEY, old_specialty text,
                job_category text, license_type text, profession text
            ) ON COMMIT DROP''')
            with cur.copy('COPY status_specialty_batch FROM STDIN') as copy:
                for row in rows:
                    copy.write_row(row)
            cur.execute('''INSERT INTO public."New_provider_license_taxonomy_repair_20261201"
                (license_record_id,old_specialty,new_specialty,old_category,new_category,
                 license_type,profession)
                SELECT b.license_record_id,b.old_specialty,NULL,b.job_category,b.job_category,
                       b.license_type,b.profession
                FROM status_specialty_batch b JOIN public."New_provider_license" l USING (license_record_id)
                WHERE l.review_status<>'rejected' AND l.specialty=b.old_specialty
                  AND l.job_category IS NOT DISTINCT FROM b.job_category
                ON CONFLICT DO NOTHING''')
            cur.execute('''UPDATE public."New_provider_license" l SET specialty=NULL,
                quality_flags=l.quality_flags || ARRAY['license_status_not_specialty']::text[]
                FROM status_specialty_batch b
                JOIN public."New_provider_license_taxonomy_repair_20261201" a
                  ON a.license_record_id=b.license_record_id AND a.old_specialty=b.old_specialty
                WHERE l.license_record_id=b.license_record_id AND l.review_status<>'rejected'
                  AND l.specialty=b.old_specialty
                  AND l.job_category IS NOT DISTINCT FROM b.job_category''')
            print("CLEARED",cur.rowcount,flush=True)
        db.commit()


if __name__ == "__main__":
    main()
