"""Read-only verification of the audited December license taxonomy changes."""
import psycopg
from sqlalchemy.engine import make_url
from app.config import settings
url=make_url(settings.database_url)
if url.get_backend_name()!="postgresql" or url.database!="neondb":
    raise SystemExit("Expected neondb")
raw=url.render_as_string(hide_password=False).replace("postgresql+psycopg://","postgresql://",1)
with psycopg.connect(raw,connect_timeout=15,options="-c default_transaction_read_only=on") as db:
    with db.cursor() as cur:
        cur.execute('''SELECT count(*),
          count(*) FILTER (WHERE old_specialty IS NULL AND new_specialty IS NOT NULL),
          count(*) FILTER (WHERE old_specialty IS NOT NULL AND new_specialty IS NULL),
          count(*) FILTER (WHERE old_specialty IS NOT NULL AND new_specialty IS NOT NULL
                           AND old_specialty<>new_specialty),
          count(*) FILTER (WHERE old_category IS NULL AND new_category IS NOT NULL),
          count(*) FILTER (WHERE old_category IS NOT NULL AND new_category IS NOT NULL
                           AND old_category<>new_category)
          FROM public."New_provider_license_taxonomy_repair_20261201"''')
        print("audit_total,filled_specialty,cleared_false_specialty,normalized_specialty,"
              "filled_category,corrected_category",cur.fetchone(),flush=True)
