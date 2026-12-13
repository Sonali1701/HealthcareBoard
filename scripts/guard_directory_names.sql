-- Install on each directory database. The trigger protects COPY, imports
-- and manual edits without modifying a source document or deleting a row.
CREATE OR REPLACE FUNCTION public.halo_guard_person_name_v2()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $guard$
DECLARE
    first_part text := lower(btrim(NEW.first_name, ' .'));
    last_part text := lower(btrim(NEW.last_name, ' .'));
    display_label text := concat_ws(' ', first_part, last_part);
    fields text[];
    blocked boolean := false;
BEGIN
    IF TG_TABLE_NAME = 'provider_directory' THEN
        IF NEW.status IS DISTINCT FROM 'ACTIVE' THEN RETURN NEW; END IF;
        display_label := concat_ws(' ', first_part, lower(NEW.middle_name), last_part);
    ELSE
        IF NEW.review_status = 'rejected' THEN RETURN NEW; END IF;
        IF TG_TABLE_NAME = 'New_provider_license' THEN
            display_label := coalesce(nullif(lower(btrim(NEW.full_name)), ''), display_label);
            blocked := lower(concat_ws(' ', NEW.profession, NEW.license_type))
                ~ '\m(non resident sterile pharmacy|in state sterile pharmacy|drug wholesaler|pharmacy \((in|out.of).state\))';
        END IF;
    END IF;
    fields := ARRAY[first_part, last_part];
    display_label := btrim(regexp_replace(display_label, '[^a-z]+', ' ', 'g'));
    IF blocked OR fields && ARRAY[
        'acnp', 'acnp-bc', 'acnpc', 'acnpc-ag', 'acute-care', 'agacnp', 'agacnp-bc', 'agnp',
        'agnp-bc', 'agnp-c', 'agnpbc', 'agpcnp', 'agpcnp-bc', 'allergist', 'ambulatory',
        'anesthesia', 'anesthesiologist', 'anesthesiology', 'anesthetist', 'anp-bc', 'anp-c',
        'anpbc', 'anpc', 'apn', 'apnp', 'applicant', 'aprn', 'aprn-bc', 'aprn-c', 'aprn-cnp',
        'aprn-fnp', 'aprn-fnp-bc', 'aprn-fnp-c', 'aprn-np', 'aprn-rx', 'ardms', 'arnp',
        'arnp-bc', 'bcba', 'bsn', 'bsn-rn', 'bsw', 'c-fnp', 'cadc', 'candidate', 'cardiac',
        'cardiologist', 'cardiology', 'cardiopulmonary', 'cardiothoracic', 'casac', 'ccc-slp',
        'ccrn', 'cdca', 'certification', 'certifications', 'cfnp', 'chemotherapy', 'clcsw',
        'cmhc', 'cmhcc', 'cna', 'cnm', 'cnm-bc', 'cnor', 'cnp-bc', 'cnp-c', 'confidential',
        'cpht', 'cpn', 'cpnp', 'cpnp-ac', 'cpnp-pc', 'cps', 'crc', 'credential', 'crna',
        'crnp', 'crnp-bc', 'crnp-fnp', 'ctrs', 'curriculum', 'dds', 'dentist', 'dentistry',
        'dermatology', 'dermatopathology', 'diagnostic', 'dialysis', 'dietitian', 'dmd',
        'dnap', 'dnp', 'dnp-fnp', 'dpm', 'dpt', 'dummy', 'echocardiography', 'education',
        'employer', 'employment', 'endocrinologist', 'endocrinology', 'endodontics',
        'endoscopy', 'enrollment', 'experience', 'fnp', 'fnp-bc', 'fnp-c', 'fnp-s', 'fnpbc',
        'fnpc', 'fpmhnp-bc', 'gastroenterologist', 'gastroenterology', 'geriatrics', 'gnp',
        'graduate', 'gynecologic', 'gynecologist', 'gynecology', 'hematology', 'hemodialysis',
        'hepatology', 'hospitalist', 'imaging', 'infectious', 'laboratory', 'lcas', 'lcmhc',
        'lcpc', 'lcsw', 'lcsw-c', 'lcsw-r', 'lcsw-s', 'lcswa', 'licensure', 'licsw', 'lisw',
        'lisw-s', 'lmft', 'lmhc', 'lmhp', 'lmsw', 'lmsw-cc', 'lpc', 'lpc-a', 'lpc-mhsp',
        'lpc-s', 'lpcc', 'lpcc-s', 'lpn', 'lsw', 'lvn', 'ma-c', 'mbbs', 'md-phd',
        'medication', 'medications', 'mhc', 'msn', 'msn-ed', 'msn-fnp', 'msnp', 'msw', 'ncc',
        'neonatal', 'nephrologist', 'nephrology', 'neurocritical', 'neurologist', 'neurology',
        'neuropsychology', 'neurosurgery', 'nnp', 'nnp-bc', 'np-bc', 'np-c', 'npc', 'nursing',
        'obgyn', 'obstetrician', 'obstetrics', 'occupational', 'oncology', 'ophthalmic',
        'ophthalmologist', 'ophthalmology', 'optometry', 'orthodontics', 'orthopaedic',
        'orthopaedics', 'orthopedic', 'orthopedics', 'otolaryngology', 'otr/l', 'outpatient',
        'pa-c', 'pathology', 'pediatric', 'pediatrician', 'pediatrics', 'periodontics',
        'ph.d', 'pharm-d', 'pharm.d', 'pharmd', 'phd', 'phlebotomist', 'phlebotomy',
        'physician', 'placeholder', 'pmhnp', 'pmhnp-bc', 'pmhnp-c', 'pmhnpbc', 'pnp',
        'pnp-bc', 'pnp-c', 'podiatry', 'practicioner', 'prescribing', 'psychiatric',
        'psychiatry', 'psychotherapist', 'pta', 'pulmonology', 'qualifications', 'radiologic',
        'radiologist', 'radiology', 'rdh', 'rdms', 'referral', 'registered', 'rehabilitation',
        'respiratory', 'resume', 'resumé', 'rheumatology', 'rn', 'rn-bc', 'rn-bsn', 'rn-c',
        'rn-cnp', 'rn-msn', 'rnfa', 'rph', 'rphd', 'rrt', 'skills', 'slp', 'specialties',
        'supervisor', 'surgery', 'surgical', 'technician', 'telemetry', 'thoracic',
        'transplant', 'ultrasound', 'urology', 'whnp', 'whnp-bc'
    ]::text[]
    OR display_label = ANY(ARRAY[
        'acute care', 'advanced vital care', 'ambulatory care', 'anesthesia tech',
        'available immediately', 'available request', 'available upon request',
        'bachelor of science', 'bachelor science', 'bachelors science', 'basic certification',
        'basic life support', 'basic support', 'bls acls', 'bls current', 'board medicine',
        'business administration', 'cardiac cath', 'cardiac cath lab',
        'cardiac catheterization', 'care medicine', 'care patient', 'case management',
        'cath lab', 'certified nursing assistant', 'clinical experience',
        'clinical rotations', 'clinical skills', 'confidential resume', 'contact information',
        'cpr association', 'critical care', 'critical care unit', 'critical icu',
        'current employer', 'current license', 'current position', 'curriculum vitae',
        'customer representative', 'customer service', 'customer support', 'daily living',
        'date birth', 'date of birth', 'demo sample', 'diagnostic sonographer',
        'drug wholesaler', 'dummy dummy', 'dummy test', 'education training', 'email address',
        'emergency department', 'emergency medicine', 'emergency room', 'employment history',
        'family care', 'family med', 'family medicine', 'family practice', 'first last',
        'first name', 'full time', 'general data', 'general practice', 'general surgery',
        'health care', 'health degree', 'health family', 'health health', 'health lab',
        'health science', 'high diploma', 'high school', 'home health', 'human resources',
        'intensive care', 'intensive care unit', 'internal confidential', 'internal med',
        'internal medicine', 'interventional cardiology', 'job description', 'job duties',
        'job full time', 'labor and delivery', 'labor delivery', 'last name',
        'licensed practical nurse', 'long term care', 'med surg', 'medical assistant',
        'medical surgical', 'medication administration', 'mental health', 'mobile testing',
        'name unavailable', 'neurology care', 'not available', 'not provided',
        'nurse practitioner', 'nursing assistant', 'nursing school', 'obstetrics oncology',
        'occupational therapy', 'operating room', 'operating theatre', 'outpatient health',
        'part time', 'patient care', 'patient records', 'patient safety',
        'pediatric home service', 'per diem', 'personal information', 'personal statement',
        'physical date', 'physical therapist', 'physical therapy', 'physician assistant',
        'plastic surgery', 'present nicu', 'primary care', 'professional development',
        'professional experience', 'professional profile', 'professional references',
        'professional skills', 'professional summary', 'provide care', 'psychiatric care',
        'public care', 'registered nurse', 'registered nurses', 'rehabilitation psychology',
        'relevant technical', 'resume summary', 'sample candidate', 'sample resume',
        'skilled nursing', 'skills summary', 'social worker', 'staff nurse', 'state medicine',
        'student nurse', 'surg telemetry', 'technical knowledge', 'technical skills',
        'test account', 'test candidate', 'test dummy', 'test patient', 'test provider',
        'test user', 'trauma center', 'travel nurse', 'vital signs', 'work authorization',
        'work experience', 'work history', 'wound care'
    ]::text[])
    OR display_label ~ '\m(first name|last name|current name|test account|dummy test|placeholder|home support|state university|medical supply|home infusion|behavioral health|mental health|specialty pharmacy|drug store|dental group|therapy services|primary care|urgent care)\M'
    THEN
        IF TG_TABLE_NAME = 'provider_directory' THEN
            NEW.status := 'REVIEW_HOLD';
        ELSE
            NEW.review_status := 'rejected';
            NEW.is_listable := false;
            IF NOT ('quality hold: invalid person name' = ANY(coalesce(NEW.quality_flags, ARRAY[]::text[]))) THEN
                NEW.quality_flags := array_append(NEW.quality_flags, 'quality hold: invalid person name');
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END
$guard$;

DO $install$
BEGIN
    IF to_regclass('public."New_provider"') IS NOT NULL THEN
        CREATE OR REPLACE TRIGGER halo_name_check_v2
        BEFORE INSERT OR UPDATE OF first_name, last_name, review_status
        ON public."New_provider" FOR EACH ROW EXECUTE FUNCTION public.halo_guard_person_name_v2();
    END IF;
    IF to_regclass('public."New_provider_license"') IS NOT NULL THEN
        CREATE OR REPLACE TRIGGER halo_name_check_v2
        BEFORE INSERT OR UPDATE OF first_name, last_name, full_name, review_status, profession, license_type
        ON public."New_provider_license" FOR EACH ROW EXECUTE FUNCTION public.halo_guard_person_name_v2();
    END IF;
    IF to_regclass('public.provider_directory') IS NOT NULL THEN
        CREATE OR REPLACE TRIGGER halo_name_check_v2
        BEFORE INSERT OR UPDATE OF first_name, middle_name, last_name, status
        ON public.provider_directory FOR EACH ROW EXECUTE FUNCTION public.halo_guard_person_name_v2();
    END IF;
END
$install$;
