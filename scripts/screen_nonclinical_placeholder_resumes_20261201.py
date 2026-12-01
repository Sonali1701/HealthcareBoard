"""Screen four source-proven nonclinical résumés with clinical import labels.

Dry-run by default. Exact identity and source signatures prevent a broad text
classifier from affecting clinical workers who also mention software.
"""
from __future__ import annotations

import argparse

import psycopg
from sqlalchemy.engine import make_url

from app.config import settings


CASES = [
    ("Name", "Kumaran", "%19+ years of total IT experience%"),
    ("Name", "E-mail", "%Industrial Manufacturing Engineering%"),
    ("Software", "Test", "%SOFTWARE DEVELOPMENT  ENGINEER  IN TEST%"),
    ("Name", "Gupta", "%SAP BI/BW HANA and ABAP%"),
]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    url = make_url(settings.database_url)
    if url.get_backend_name() != "postgresql" or url.database != "neondb":
        raise SystemExit("Refusing to access a database other than neondb")
    raw = url.render_as_string(hide_password=False).replace("postgresql+psycopg://", "postgresql://", 1)
    with psycopg.connect(raw, connect_timeout=15) as db:
        if not args.apply:
            db.read_only = True
        with db.cursor() as cur:
            counts = []
            for first, last, evidence in CASES:
                cur.execute('''SELECT count(*) FROM public."New_provider"
                    WHERE review_status<>'rejected' AND first_name=%s AND last_name=%s
                      AND extracted_text ILIKE %s''', (first, last, evidence))
                counts.append(cur.fetchone()[0])
            print("SOURCE_MATCHES", counts, flush=True)
            if not args.apply:
                return
            if counts != [1, 1, 1, 1]:
                raise SystemExit("Unexpected source matches; no rows changed")
            cur.execute('''CREATE TABLE IF NOT EXISTS public."New_provider_screen_20261201" (
                source_table text NOT NULL, source_id text NOT NULL,
                previous_status text NOT NULL, reason text NOT NULL,
                screened_at timestamptz NOT NULL DEFAULT now(),
                PRIMARY KEY (source_table, source_id))''')
            for first, last, evidence in CASES:
                cur.execute('''INSERT INTO public."New_provider_screen_20261201"
                    (source_table,source_id,previous_status,reason)
                    SELECT 'New_provider',provider_id::text,review_status,
                           'source_resume_nonclinical_profession'
                    FROM public."New_provider" WHERE review_status<>'rejected'
                        AND first_name=%s AND last_name=%s AND extracted_text ILIKE %s
                    ON CONFLICT DO NOTHING''', (first, last, evidence))
                cur.execute('''UPDATE public."New_provider" SET review_status='rejected',
                    quality_flags=array_append(quality_flags,'source_resume_nonclinical_profession'),
                    updated_at=now()
                    WHERE review_status<>'rejected' AND first_name=%s AND last_name=%s
                        AND extracted_text ILIKE %s''', (first, last, evidence))
                print("SCREENED", first, last, cur.rowcount, flush=True)
        db.commit()


if __name__ == "__main__":
    main()
