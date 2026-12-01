"""Read-only category vocabulary and missing-category source groups."""
from sqlalchemy.engine import make_url
import psycopg
from app.config import settings

url = make_url(settings.database_url)
if url.get_backend_name() != "postgresql" or url.database != "neondb":
    raise SystemExit("Expected neondb")
raw = url.render_as_string(hide_password=False).replace("postgresql+psycopg://", "postgresql://", 1)
with psycopg.connect(raw, connect_timeout=15, options="-c default_transaction_read_only=on") as db:
    with db.cursor() as cur:
        cur.execute("SET statement_timeout='120000ms'")
        cur.execute('''SELECT job_category,count(*) FROM public."New_provider_license"
            WHERE review_status<>'rejected' AND job_category IS NOT NULL GROUP BY 1 ORDER BY 2 DESC''')
        print("categories",cur.fetchall(),flush=True)
        cur.execute('''SELECT license_type,profession,count(*) FROM public."New_provider_license"
            WHERE review_status<>'rejected' AND job_category IS NULL
            GROUP BY 1,2 ORDER BY 3 DESC LIMIT 120''')
        print("missing_category_sources",flush=True)
        for row in cur:
            print(row,flush=True)
        cur.execute('''SELECT state_code,source_archive,count(*) FROM public."New_provider_license"
            WHERE review_status<>'rejected' AND job_category IS NULL
              AND license_type='Behavior Specialist' AND profession='Medicine'
            GROUP BY 1,2 ORDER BY 3 DESC''')
        print("behavior_specialist_sources",cur.fetchall(),flush=True)
        cur.execute('''SELECT license_state_code,source_archive,count(*) FROM public."New_provider_license"
            WHERE review_status<>'rejected' AND job_category IS NULL
              AND license_type='Graduate Medical Trainee' AND profession='Medicine'
            GROUP BY 1,2 ORDER BY 3 DESC''')
        print("medical_trainee_sources",cur.fetchall(),flush=True)
        cur.execute('''SELECT count(*) FILTER (WHERE specialty IS NOT NULL),
                   count(*) FILTER (WHERE specialty IS NULL),
                   count(*) FILTER (WHERE license_type IS NULL AND profession IS NULL)
              FROM public."New_provider_license" WHERE review_status<>'rejected'
                  AND job_category IS NULL''')
        print("missing_category_evidence",cur.fetchone(),flush=True)
