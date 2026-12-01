"""Read-only source inventory for missing license specialty/category."""
from __future__ import annotations

import psycopg
from sqlalchemy.engine import make_url
from app.config import settings

url = make_url(settings.database_url)
if url.get_backend_name() != "postgresql" or url.database != "neondb":
    raise SystemExit("Expected neondb")
raw = url.render_as_string(hide_password=False).replace("postgresql+psycopg://", "postgresql://", 1)
with psycopg.connect(raw, connect_timeout=15, options="-c default_transaction_read_only=on") as db:
    with db.cursor() as cur:
        cur.execute("SET statement_timeout='180000ms'")
        for title, where, cols in [
            ("missing_specialty_top", "specialty IS NULL", "license_type, profession, job_category"),
            ("missing_category_top", "job_category IS NULL", "license_type, profession"),
            ("existing_specialty_top", "specialty IS NOT NULL", "specialty, license_type, profession, job_category"),
        ]:
            cur.execute(f'''SELECT {cols},count(*) n FROM public."New_provider_license"
                WHERE review_status<>'rejected' AND {where}
                GROUP BY {cols} ORDER BY n DESC LIMIT 80''')
            print(title, flush=True)
            for row in cur:
                print(row, flush=True)
        cur.execute('''SELECT count(*), count(*) FILTER (WHERE nullif(btrim(license_type),'') IS NOT NULL),
               count(*) FILTER (WHERE nullif(btrim(profession),'') IS NOT NULL),
               count(*) FILTER (WHERE nullif(btrim(source_url),'') IS NOT NULL),
               count(*) FILTER (WHERE nullif(btrim(detail_url),'') IS NOT NULL)
               FROM public."New_provider_license" WHERE review_status<>'rejected' AND specialty IS NULL''')
        print("missing_specialty_source_availability",cur.fetchone(),flush=True)
        cur.execute('''SELECT source_url,detail_url,license_type,profession
            FROM public."New_provider_license" WHERE review_status<>'rejected'
              AND specialty IS NULL AND detail_url IS NOT NULL LIMIT 8''')
        print("detail_url_samples",cur.fetchall(),flush=True)
        cur.execute('''SELECT count(*) FILTER (WHERE detail_url ~* '^https?://'),
          count(*) FILTER (WHERE detail_url LIKE 'javascript:%'),
          count(*) FILTER (WHERE source_url ~* '^https?://')
          FROM public."New_provider_license" WHERE review_status<>'rejected'
          AND specialty IS NULL''')
        print("live_source_link_formats",cur.fetchone(),flush=True)
        cur.execute('''SELECT split_part(detail_url,'/',3) AS domain,count(*),min(detail_url)
          FROM public."New_provider_license" WHERE review_status<>'rejected'
          AND specialty IS NULL AND detail_url ~* '^https?://'
          GROUP BY 1 ORDER BY 2 DESC LIMIT 15''')
        print("live_detail_link_domains",cur.fetchall(),flush=True)
        cur.execute('''SELECT specialty,license_type,profession,job_category,count(*)
            FROM public."New_provider_license" WHERE review_status<>'rejected'
              AND specialty IN ('Single State','Multistate','Prescriptive Authority Endorsement',
                                'Medication Nursing Assistant Endorsement')
            GROUP BY 1,2,3,4 ORDER BY 5 DESC''')
        print("known_non_specialty_values",cur.fetchall(),flush=True)
        cur.execute('''SELECT job_category,count(*) FROM public."New_provider_license"
            WHERE review_status<>'rejected' AND job_category IS NOT NULL
            GROUP BY 1 ORDER BY 2 DESC''')
        print("license_categories",cur.fetchall(),flush=True)
        cur.execute('''SELECT coalesce(license_type,'<blank>'),coalesce(profession,'<blank>'),
                   coalesce(job_category,'<blank>'),count(*)
              FROM public."New_provider_license" WHERE review_status<>'rejected'
                AND specialty IS NULL
                AND (coalesce(license_type,'') || ' ' || coalesce(profession,'')) ~*
                    '(pediatric|cardiolog|oncolog|family medicine|family practice|emergency medicine|critical care|psychiatr|neurolog|dermatolog|radiolog|anesthes|general surgery|internal medicine|gerontolog|mental health|dialysis|intensive care)'
              GROUP BY 1,2,3 ORDER BY count(*) DESC LIMIT 100''')
        print("missing_specialty_explicit_phrase_candidates", flush=True)
        for row in cur:
            print(row,flush=True)
        cur.execute('''SELECT license_type,profession,job_category,count(*) FROM public."New_provider_license"
            WHERE review_status<>'rejected' AND job_category IS NOT NULL AND
              (coalesce(license_type,'') || ' ' || coalesce(profession,'')) ~*
              '(acupunctur|naturopath|nuclear medicine|art therapist|chemical dependency|direct care worker|perfusionist)'
            GROUP BY 1,2,3 ORDER BY 4 DESC LIMIT 70''')
        print("similar_role_existing_categories",flush=True)
        for row in cur:
            print(row,flush=True)
        cur.execute('''SELECT license_type,profession,job_category,count(*) FROM public."New_provider_license"
            WHERE review_status<>'rejected' AND job_category='Physician'
              AND (coalesce(license_type,'') || ' ' || coalesce(profession,'')) ~* 'physician[ -]*(assistant|asst)'
            GROUP BY 1,2,3 ORDER BY 4 DESC LIMIT 20''')
        print("physician_assistant_category_conflicts",cur.fetchall(),flush=True)
        cur.execute(r'''SELECT license_type,profession,job_category,count(*) FROM public."New_provider_license"
            WHERE review_status<>'rejected' AND specialty IS NULL
              AND (coalesce(license_type,'') || ' ' || coalesce(profession,'')) ~*
                  '(nurse practitioner|clinical nurse specialist|\mCNS\M|\mCNP\M|\mAPRN\M|family practice|family medicine)'
            GROUP BY 1,2,3 ORDER BY 4 DESC LIMIT 110''')
        print("missing_specialty_advanced_nursing_inventory",flush=True)
        for row in cur:
            print(row,flush=True)
