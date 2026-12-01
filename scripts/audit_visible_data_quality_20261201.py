"""Read-only, bounded quality counts for the two candidate data sources."""
from __future__ import annotations

import psycopg
from sqlalchemy.engine import make_url

from app.config import settings


def main() -> None:
    url = make_url(settings.database_url)
    if url.get_backend_name() != "postgresql" or url.database != "neondb":
        raise SystemExit("Refusing to inspect a database other than neondb")
    raw = url.render_as_string(hide_password=False).replace("postgresql+psycopg://", "postgresql://", 1)
    with psycopg.connect(raw, connect_timeout=15, options="-c default_transaction_read_only=on") as db:
        with db.cursor() as cur:
            cur.execute("SET statement_timeout='180000ms'")
            checks = {
                "profiles": '''SELECT count(*),
                    count(*) FILTER (WHERE lower(btrim(first_name)) IN ('name','unknown','unavailable','n/a','test','null')
                        OR lower(btrim(last_name)) IN ('unavailable','unknown','n/a','test','null')),
                    count(*) FILTER (WHERE first_name ~ '[0-9;:]' OR last_name ~ '[0-9;:]'),
                    count(*) FILTER (WHERE coalesce(btrim(specialty),'')=''),
                    count(*) FILTER (WHERE coalesce(btrim(job_category),'')=''),
                    count(*) FILTER (WHERE coalesce(btrim(city),'')='' OR coalesce(btrim(state_code),'')=''),
                    count(*) FILTER (WHERE coalesce(btrim(resume_url),'')='')
                    FROM public."New_provider" WHERE review_status<>'rejected' ''',
                "licenses": '''SELECT count(*),
                    count(*) FILTER (WHERE lower(btrim(full_name)) IN ('name unavailable','unknown','unavailable','n/a','test','null')
                        OR lower(btrim(first_name)) IN ('name','unknown','unavailable','n/a','test','null')
                        OR lower(btrim(last_name)) IN ('unavailable','unknown','n/a','test','null')),
                    count(*) FILTER (WHERE first_name ~ '[0-9;:]' OR last_name ~ '[0-9;:]' OR full_name ~ '[0-9;:]'),
                    count(*) FILTER (WHERE coalesce(btrim(specialty),'')=''),
                    count(*) FILTER (WHERE coalesce(btrim(job_category),'')=''),
                    count(*) FILTER (WHERE coalesce(btrim(city),'')='' OR coalesce(btrim(state_code),'')=''),
                    count(*) FILTER (WHERE coalesce(btrim(license_number),'')='')
                    FROM public."New_provider_license" WHERE review_status<>'rejected' ''',
            }
            for table, sql in checks.items():
                cur.execute(sql)
                print(table, cur.fetchone(), flush=True)
            cur.execute('''SELECT first_name,last_name,credential,job_category,source_kind,npi_number,
                       left(extracted_text,260)
                FROM public."New_provider" WHERE review_status<>'rejected'
                AND (lower(btrim(first_name)) IN ('name','unknown','unavailable','n/a','test','null')
                     OR lower(btrim(last_name)) IN ('unavailable','unknown','n/a','test','null')) LIMIT 30''')
            print("profile_placeholder_samples", cur.fetchall(), flush=True)
            cur.execute('''SELECT full_name,first_name,last_name,license_type,job_category
                FROM public."New_provider_license" WHERE review_status<>'rejected'
                AND (lower(btrim(full_name)) IN ('name unavailable','unknown','unavailable','n/a','test','null')
                     OR lower(btrim(first_name)) IN ('name','unknown','unavailable','n/a','test','null')
                     OR lower(btrim(last_name)) IN ('unavailable','unknown','n/a','test','null')) LIMIT 12''')
            print("license_placeholder_samples", cur.fetchall(), flush=True)
            cur.execute('''SELECT coalesce(license_type,'<blank>'),coalesce(profession,'<blank>'),count(*)
                FROM public."New_provider_license" WHERE review_status<>'rejected'
                AND coalesce(btrim(job_category),'')=''
                GROUP BY 1,2 ORDER BY 3 DESC LIMIT 25''')
            print("license_missing_category_top_sources", cur.fetchall(), flush=True)


if __name__ == "__main__":
    main()
