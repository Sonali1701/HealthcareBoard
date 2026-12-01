"""Screen clear non-person source records from the candidate-only Data tab.

Rows are retained with their original review status in an audit table. Dry-run
by default; --apply marks only source-proven facilities and one email-as-surname
spreadsheet row rejected from candidate search.
"""
from __future__ import annotations

import argparse

import psycopg
from sqlalchemy.engine import make_url

from app.config import settings


INSTITUTION_TYPES = [
    "Custodial Boarding Home", "Class A,B, C and E Clinic",
    "School Based Emergency Medicine Class D Clinic", "Pharmacy -Non-Resident",
    "Non Resident Pharmacy", "Animal Control Clinic",
    "Nursing Assistant Training Prog-Full", "Home Nursing Care Provider",
    "In State Retail Pharmacy", "In State Hospital Pharmacy",
    "Home Nursing Care Branch", "Pharmacy -Retail",
    "Nursing Home Res. Attend. Training Prog.", "Facility Host Permit",
    "Radiation Therapy Facility", "In State Telepharmacy",
    "Minimal Sedation Facility Permit", "Industrial Radiography Facility",
    "Storage X-ray Facility", "Pharmacy -Institutional",
    "Medication Aide Training Program",
    "Wholesale Drug Distributor", "Seasonal Pool- Profit", "Year Round Pool- Profit",
    "Additional-Year Round Pool- Profit", "Year Round Pool- Non-Profit",
    "Additional-Seasonal Pool- Profit", "Seasonal Pool- Non-Profit",
    "Additional-Year Round Pool- Non-Profit", "Additional-Seasonal Pool- Non-Profit",
    "Industrial Radiation Machine (Type B)", "Industrial Radiation Machine (Type A)",
    "Provider of X-ray Services", "Radiation Physics Services",
    "Virtual Manufacturer", "Manufacturer", "Virtual Wholesale Distributor",
    "Third Party Logistics Provider", "Repackager", "Contact Lens Distributor",
    "Facilities Utilizing for Non-Healing Art", "Institutional License",
    "Emergency Medical Service", "Camp",
]
INSTITUTION_NAME = (
    r"(^@|(^|[^a-z])(health care|urgent care|institute|medical center|"
    r"home health|hospital|clinic|health system|medical group|family practice)"
    r"([^a-z]|$))"
)
LICENSE_WHERE = "review_status='pending' AND (license_type=ANY(%s) OR full_name ~* %s)"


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
            cur.execute('''SELECT count(*) FROM public."New_provider_license" WHERE ''' + LICENSE_WHERE,
                        (INSTITUTION_TYPES, INSTITUTION_NAME))
            license_count = cur.fetchone()[0]
            cur.execute('''SELECT count(*) FROM public."New_provider" WHERE review_status='pending'
                AND source_kind='spreadsheet_contact' AND last_name=email AND last_name LIKE '%@%'
                AND resume_url IS NULL''')
            profile_count = cur.fetchone()[0]
        print("INSTITUTION_LICENSES", license_count, "EMAIL_AS_SURNAME", profile_count, flush=True)
        if not args.apply:
            return
        with db.cursor() as cur:
            cur.execute('''CREATE TABLE IF NOT EXISTS public."New_provider_screen_20261201" (
                source_table text NOT NULL, source_id text NOT NULL,
                previous_status text NOT NULL, reason text NOT NULL,
                screened_at timestamptz NOT NULL DEFAULT now(),
                PRIMARY KEY (source_table, source_id))''')
            cur.execute('''INSERT INTO public."New_provider_screen_20261201"
                (source_table,source_id,previous_status,reason)
                SELECT 'New_provider_license',license_record_id::text,review_status,
                       CASE WHEN license_type=ANY(%s) THEN 'institutional_license_type'
                            ELSE 'institutional_name' END
                FROM public."New_provider_license" WHERE ''' + LICENSE_WHERE + '''
                ON CONFLICT DO NOTHING''', (INSTITUTION_TYPES, INSTITUTION_TYPES, INSTITUTION_NAME))
            cur.execute('''UPDATE public."New_provider_license" l SET
                review_status='rejected',
                quality_flags=array_append(l.quality_flags,'non_person_license_source')
                FROM public."New_provider_screen_20261201" a
                WHERE a.source_table='New_provider_license'
                  AND a.source_id=l.license_record_id::text AND l.review_status='pending' ''')
            changed_license = cur.rowcount
            cur.execute('''INSERT INTO public."New_provider_screen_20261201"
                (source_table,source_id,previous_status,reason)
                SELECT 'New_provider',provider_id::text,review_status,'email_in_surname_no_resume'
                FROM public."New_provider" WHERE review_status='pending'
                  AND source_kind='spreadsheet_contact' AND last_name=email
                  AND last_name LIKE '%@%' AND resume_url IS NULL
                ON CONFLICT DO NOTHING''')
            cur.execute('''UPDATE public."New_provider" p SET review_status='rejected',
                quality_flags=array_append(p.quality_flags,'invalid_surname_unresolved'),
                updated_at=now()
                FROM public."New_provider_screen_20261201" a
                WHERE a.source_table='New_provider' AND a.source_id=p.provider_id::text
                  AND p.review_status='pending' ''')
            changed_profile = cur.rowcount
        db.commit()
        print("SCREENED_LICENSES", changed_license, "SCREENED_PROFILES", changed_profile, flush=True)


if __name__ == "__main__":
    main()
