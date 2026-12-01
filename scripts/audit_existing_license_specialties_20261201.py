"""Read-only distribution of populated license specialty labels."""
import psycopg
from sqlalchemy.engine import make_url
from app.config import settings
url=make_url(settings.database_url)
if url.get_backend_name()!="postgresql" or url.database!="neondb":
    raise SystemExit("Expected neondb")
raw=url.render_as_string(hide_password=False).replace("postgresql+psycopg://","postgresql://",1)
with psycopg.connect(raw,connect_timeout=15,options="-c default_transaction_read_only=on") as db:
    with db.cursor() as cur:
        cur.execute("SET statement_timeout='120000ms'")
        cur.execute('''SELECT count(*),count(DISTINCT specialty),
          count(*) FILTER (WHERE specialty ILIKE '%Prescription Authority%'),
          count(*) FILTER (WHERE specialty ILIKE '%Controlled Substance%'),
          count(*) FILTER (WHERE specialty ILIKE '%Independent Practice%')
          FROM public."New_provider_license" WHERE review_status<>'rejected'
          AND specialty IS NOT NULL''')
        print("summary",cur.fetchone(),flush=True)
        cur.execute('''SELECT specialty,license_type,job_category,count(*) FROM public."New_provider_license"
          WHERE review_status<>'rejected' AND specialty IS NOT NULL
          GROUP BY 1,2,3 ORDER BY 4 DESC LIMIT 90''')
        for row in cur:
            print(row,flush=True)
        cur.execute('''SELECT btrim(token) AS part,count(*) FROM public."New_provider_license" l,
            LATERAL regexp_split_to_table(l.specialty,',') token
            WHERE l.review_status<>'rejected' AND l.license_type='Advanced Practice Registered Nurse'
              AND l.specialty IS NOT NULL
            GROUP BY 1 ORDER BY 2 DESC LIMIT 100''')
        print("aprn_specialty_tokens",flush=True)
        for row in cur:
            print(row,flush=True)
