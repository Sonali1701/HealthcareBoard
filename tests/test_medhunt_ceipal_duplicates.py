from __future__ import annotations

import base64
import hashlib
import unittest
from unittest.mock import patch

import httpx

from app.services import medhunt_ceipal


class FakeCeipalClient:
    def __init__(self, responder):
        self.responder = responder
        self.calls = []

    def get(self, url, headers=None, params=None):
        self.calls.append((url, dict(params or {})))
        return self.responder(url, headers or {}, params or {})


class FakePostgresSession:
    def __init__(self):
        self.bind = type("Bind", (), {"dialect": type("Dialect", (), {"name": "postgresql"})()})()
        self.lock_ids = []

    def get_bind(self):
        return self.bind

    def execute(self, _statement, params):
        self.lock_ids.append(params["lock_id"])


class MedhuntCeipalDuplicateTests(unittest.TestCase):
    def test_create_failure_exposes_status_and_redacts_contact(self):
        response = httpx.Response(422, json={
            "message": "Invalid email jane@example.com and phone (415) 555-0199",
        })
        error = str(medhunt_ceipal._creation_failure(response))
        self.assertIn("HTTP 422", error)
        self.assertIn("[email]", error)
        self.assertIn("[phone]", error)
        self.assertNotIn("jane@example.com", error)
        self.assertNotIn("415", error)

    def test_create_failure_reports_validation_fields(self):
        response = httpx.Response(400, json={"errors": {"standard_fields.email": ["required"]}})
        self.assertIn("standard_fields.email", str(medhunt_ceipal._creation_failure(response)))

    def test_phone_only_candidate_omits_email_field(self):
        class FakeCreateClient:
            def __init__(self):
                self.form = None

            def post(self, *_args, **kwargs):
                self.form = kwargs["data"]
                return httpx.Response(201, json={"applicantId": "phone-only-123"})

        client = FakeCreateClient()
        self.assertEqual(medhunt_ceipal._create_applicant(client, "token", {
            "name": "Jamie Candidate", "phones": ["4155550199"],
        }), "phone-only-123")
        self.assertNotIn("standard_fields.email", client.form)
        self.assertEqual(client.form["standard_fields.mobile_number"], "4155550199")

    def test_auth_accepts_ceipal_xml_token(self):
        class FakeAuthClient:
            def post(self, url, **kwargs):
                self.url = url
                self.body = kwargs["json"]
                return httpx.Response(200, content=b"<root><access_token>test-token</access_token></root>")

        config = {
            "base_url": "https://api.ceipal.com", "email": "ats@example.com",
            "password": "secret", "api_key": "key", "enabled": True,
        }
        client = FakeAuthClient()
        self.assertEqual(medhunt_ceipal._token(client, config), "test-token")
        self.assertEqual(client.url, "https://api.ceipal.com/v2/createAuthtoken/")
        self.assertEqual(client.body, {
            "email": "ats@example.com", "password": "secret", "apiKey": "key",
        })

    def test_same_contact_uses_shared_cross_worker_lock(self):
        configuration = {"base_url": "https://api.ceipal.com", "email": "ats@example.com", "api_key": "secret"}
        first = FakePostgresSession()
        second = FakePostgresSession()
        medhunt_ceipal.acquire_duplicate_locks(first, {
            "emails": ["same@example.com"], "wireless_phones": ["4155550100"],
        }, configuration)
        medhunt_ceipal.acquire_duplicate_locks(second, {
            "emails": [" SAME@example.com "], "phones": ["415-555-0100"],
        }, configuration)

        self.assertTrue(set(first.lock_ids) & set(second.lock_ids))

    def test_exact_email_filter_blocks_existing_record(self):
        candidate = {
            "name": "Jamie Candidate",
            "emails": ["jamie@example.com"],
            "phones": [],
            "wireless_phones": ["(415) 555-0199"],
        }
        existing = {
            "id": "ceipal-123",
            "applicant_id": "123",
            "email": "jamie@example.com",
            "mobile_number": "4155550199",
        }

        def responder(_url, _headers, params):
            return httpx.Response(200, json={"results": [existing], "count": 1})

        client = FakeCeipalClient(responder)
        match = medhunt_ceipal._find_existing_applicant(client, "token", candidate)

        self.assertEqual(match["state"], "already_in_ceipal")
        self.assertEqual(match["applicant_id"], "123")
        self.assertIn("phone", match["matched_by"])
        self.assertEqual([params for _, params in client.calls], [{"email": "jamie@example.com"}])

    def test_ignored_email_filter_fails_closed_before_create(self):
        candidate = {"name": "Jamie Candidate", "emails": ["jamie@example.com"]}
        client = FakeCeipalClient(lambda *_: httpx.Response(
            200, json={"results": [{"id": "same", "email": "other@example.com"}]},
        ))
        with self.assertRaisesRegex(medhunt_ceipal.MedhuntCeipalError, "did not apply the email filter"):
            medhunt_ceipal._find_existing_applicant(client, "token", candidate)

    def test_complete_empty_listing_allows_create_check(self):
        client = FakeCeipalClient(lambda *_: httpx.Response(200, json={"results": [], "count": 0}))
        self.assertIsNone(medhunt_ceipal._find_existing_applicant(
            client, "token", {"emails": ["new@example.com"]},
        ))

    def test_incomplete_email_results_fail_closed(self):
        candidate = {"emails": ["on-second-page@example.com"]}
        client = FakeCeipalClient(lambda *_: httpx.Response(200, json={
            "count": 2, "results": [{"id": "1", "email": "on-second-page@example.com"}],
        }))
        with self.assertRaisesRegex(medhunt_ceipal.MedhuntCeipalError, "incomplete result"):
            medhunt_ceipal._find_existing_applicant(client, "token", candidate)

    def test_success_http_with_api_error_fails_closed(self):
        client = FakeCeipalClient(lambda *_: httpx.Response(
            200, json={"success": False, "message": "rate limited"},
        ))
        with self.assertRaisesRegex(medhunt_ceipal.MedhuntCeipalError, "rejected"):
            medhunt_ceipal._find_existing_applicant(
                client, "token", {"emails": ["new@example.com"]},
            )

    def test_create_requires_confirmed_applicant_id(self):
        class FakeCreateClient:
            def post(self, *_args, **_kwargs):
                return httpx.Response(200, json={"status": "success"})
        with self.assertRaisesRegex(medhunt_ceipal.MedhuntCeipalError, "unconfirmed"):
            medhunt_ceipal._create_applicant(
                FakeCreateClient(), "token",
                {"name": "Jamie Candidate", "emails": ["jamie@example.com"]},
            )

    def test_create_uses_plain_form_and_confirms_201_by_email(self):
        class FakeCreateClient:
            def __init__(self):
                self.form = None

            def post(self, *_args, **kwargs):
                self.form = kwargs.get("data")
                return httpx.Response(201, json={"status": 201, "success": 1})

            def get(self, _url, **_kwargs):
                return httpx.Response(200, json={"count": 1, "results": [
                    {"applicant_id": "created-123", "email": "jamie@example.com"},
                ]})

        client = FakeCreateClient()
        applicant_id = medhunt_ceipal._create_applicant(
            client, "token", {"name": "Jamie Candidate", "emails": ["jamie@example.com"]},
        )
        self.assertEqual(applicant_id, "created-123")
        self.assertEqual(client.form["standard_fields.email"], "jamie@example.com")

    def test_create_attaches_medhunt_pdf_to_ceipal_document_field(self):
        class FakeCreateClient:
            files = None
            form = None
            url = None

            def post(self, url, **kwargs):
                self.url = url
                self.form = kwargs.get("data")
                self.files = kwargs.get("files")
                return httpx.Response(201, json={"applicantId": "created-123", "statusCode": 201})

        pdf = b"%PDF-1.4 test resume"
        client = FakeCreateClient()
        applicant_id = medhunt_ceipal._create_applicant(client, "token", {
            "name": "Jamie Candidate", "emails": ["jamie@example.com"],
            "resume_filename": "jamie.pdf",
            "resume_content_base64": base64.b64encode(pdf).decode(),
            "resume_sha256": hashlib.sha256(pdf).hexdigest(),
        })
        self.assertEqual(applicant_id, "created-123")
        self.assertEqual(client.url, "https://api.ceipal.com/v2/createApplicant/")
        self.assertEqual(client.form["standard_fields.email"], "jamie@example.com")
        self.assertEqual(client.files["document_fields.1"], ("jamie.pdf", pdf, "application/pdf"))

    def test_create_rejects_corrupt_resume_before_ceipal_write(self):
        class FakeCreateClient:
            def post(self, *_args, **_kwargs):
                raise AssertionError("invalid PDF must not be sent to Ceipal")

        with self.assertRaisesRegex(medhunt_ceipal.MedhuntCeipalError, "not a valid PDF"):
            medhunt_ceipal._create_applicant(FakeCreateClient(), "token", {
                "name": "Jamie Candidate", "emails": ["jamie@example.com"],
                "resume_filename": "jamie.pdf",
                "resume_content_base64": base64.b64encode(b"not a PDF").decode(),
            })

    def test_phone_only_candidate_checks_exact_phone_variants(self):
        existing = {"applicant_id": "456", "mobile_number": "+14155550100"}

        def responder(_url, _headers, params):
            return httpx.Response(200, json={
                "count": 1 if params.get("mobileNumber") == "+14155550100" else 0,
                "results": [existing] if params.get("mobileNumber") == "+14155550100" else [],
            })

        client = FakeCeipalClient(responder)
        result = medhunt_ceipal._find_existing_applicant(
            client, "token", {"phones": ["(415) 555-0100"]},
        )
        self.assertEqual(result["applicant_id"], "456")
        self.assertIn({"mobileNumber": "+14155550100"}, [params for _, params in client.calls])

    def test_custom_candidate_pass_uses_unique_placeholder_and_base64_pdf(self):
        class FakeCustomClient:
            def post(self, url, **kwargs):
                self.url = url
                self.payload = kwargs["json"]
                self.headers = kwargs["headers"]
                return httpx.Response(200, json={"status": "success"})

            def get(self, _url, **_kwargs):
                return httpx.Response(200, json={"count": 1, "results": [{
                    "applicant_id": "created-123", "mobile_number": "4155550199",
                }]})

        config = {
            "candidate_pass_url": "https://api.ceipal.com/savecustomapplicant/test/",
            "phone_only_email": "phone-only-test+{candidate_id}@example.invalid",
        }
        pdf = b"%PDF-1.4 test resume"
        client = FakeCustomClient()
        applicant_id = medhunt_ceipal._create_candidate_pass_applicant(client, "token", {
            "candidate_id": "420667", "name": "Jamie Candidate", "phones": ["4155550199"],
            "resume_filename": "candidate.pdf", "resume_content_base64": base64.b64encode(pdf).decode(),
        }, config)
        expected_alias = hashlib.sha256(b"420667").hexdigest()[:20]
        self.assertEqual(applicant_id, "created-123")
        self.assertEqual(client.url, config["candidate_pass_url"])
        self.assertEqual(client.payload[0]["email_address"],
                         f"phone-only-test+{expected_alias}@example.invalid")
        self.assertEqual(client.payload[0]["mobile_number"], "4155550199")
        self.assertEqual(base64.b64decode(client.payload[0]["resume_content"]), pdf)
        self.assertEqual(client.headers, {"Authorization": "Bearer token"})

    def test_custom_candidate_pass_sends_numeric_ceipal_state_id(self):
        class FakeCustomClient:
            def post(self, _url, **kwargs):
                self.payload = kwargs["json"][0]
                return httpx.Response(200, json={"status": "success"})

            def get(self, _url, **_kwargs):
                return httpx.Response(200, json={"count": 1, "results": [{
                    "applicant_id": "created-123", "mobile_number": "4155550199",
                }]})

        client = FakeCustomClient()
        config = {
            "candidate_pass_url": "https://api.ceipal.com/savecustomapplicant/test/",
            "phone_only_email": "phone-only-test+{candidate_id}@example.invalid",
        }
        with patch.object(medhunt_ceipal, "_location_ids", return_value=("840", "3722")):
            medhunt_ceipal._create_candidate_pass_applicant(client, "token", {
                "candidate_id": "420667", "name": "Jamie Candidate",
                "phones": ["4155550199"], "location": "Nashville, TN",
            }, config)
        self.assertEqual(client.payload["country"], 840)
        self.assertEqual(client.payload["state"], 3722)
        self.assertNotEqual(client.payload["state"], "TN")

    def test_custom_candidate_pass_timeout_checks_before_retry(self):
        class FakeCustomClient:
            def post(self, *_args, **_kwargs):
                raise httpx.ReadTimeout("Ceipal committed before the response arrived")

            def get(self, _url, **_kwargs):
                return httpx.Response(200, json={"count": 1, "results": [{
                    "applicant_id": "created-456", "mobile_number": "4155550199",
                }]})

        config = {
            "candidate_pass_url": "https://api.ceipal.com/savecustomapplicant/test/",
            "phone_only_email": "phone-only-test+{candidate_id}@example.invalid",
        }
        applicant_id = medhunt_ceipal._create_candidate_pass_applicant(FakeCustomClient(), "token", {
            "candidate_id": "420668", "name": "Jamie Candidate", "phones": ["4155550199"],
        }, config)
        self.assertEqual(applicant_id, "created-456")

    def test_custom_candidate_pass_rejects_shared_placeholder(self):
        with self.assertRaisesRegex(medhunt_ceipal.MedhuntCeipalError, "shared email overwrites"):
            medhunt_ceipal._candidate_pass_email({
                "candidate_id": "420667", "name": "Jamie Candidate", "phones": ["4155550199"],
            }, {"phone_only_email": "phone-only-test@example.invalid"})

    def test_custom_candidate_pass_rejects_untrusted_url(self):
        with self.assertRaisesRegex(medhunt_ceipal.MedhuntCeipalError, "URL is invalid"):
            medhunt_ceipal._candidate_pass_url({
                "candidate_pass_url": "https://other.example/savecustomapplicant/test/",
            })

    def test_phone_only_empty_exact_results_allow_create_check(self):
        client = FakeCeipalClient(lambda *_: httpx.Response(200, json={"count": 0, "results": []}))
        self.assertIsNone(medhunt_ceipal._find_existing_applicant(
            client, "token", {"phones": ["(415) 555-0100"]},
        ))
        self.assertGreater(len(client.calls), 1)

    def test_phone_only_ignored_filter_fails_closed(self):
        client = FakeCeipalClient(lambda *_: httpx.Response(200, json={
            "count": 1, "results": [{"applicant_id": "456", "mobile_number": "9995550100"}],
        }))
        with self.assertRaisesRegex(medhunt_ceipal.MedhuntCeipalError, "did not apply the phone filter"):
            medhunt_ceipal._find_existing_applicant(
                client, "token", {"phones": ["4155550100"]},
            )

    def test_no_contact_candidate_fails_closed(self):
        with self.assertRaisesRegex(medhunt_ceipal.MedhuntCeipalError, "needs an email or phone"):
            medhunt_ceipal._find_existing_applicant(
                FakeCeipalClient(lambda *_: None), "token", {"phones": [], "emails": []},
            )

    def test_existing_contact_prevents_create(self):
        candidate = {"name": "Jamie Candidate", "emails": ["jamie@example.com"]}
        client = FakeCeipalClient(lambda *_: httpx.Response(200, json={"results": []}))
        duplicate = {
            "state": "already_in_ceipal", "blocked": True, "checked": True,
            "applicant_id": "456", "status": "Active", "matched_by": ["email"],
            "match_count": 1,
        }
        with patch.object(medhunt_ceipal, "_configured", return_value=True), \
             patch.object(medhunt_ceipal.httpx, "Client") as client_factory, \
             patch.object(medhunt_ceipal, "_token", return_value="token"), \
             patch.object(medhunt_ceipal, "_find_existing_applicant", return_value=duplicate), \
             patch.object(medhunt_ceipal, "_create_applicant") as create:
            client_factory.return_value.__enter__.return_value = client
            result = medhunt_ceipal.upload_candidate(candidate)

        self.assertEqual(result["state"], "already_in_ceipal")
        self.assertTrue(result["blocked"])
        create.assert_not_called()

    def test_search_error_fails_closed(self):
        candidate = {"name": "Jamie Candidate", "emails": ["jamie@example.com"]}
        client = FakeCeipalClient(lambda *_: httpx.Response(503, json={"error": "unavailable"}))
        with self.assertRaises(medhunt_ceipal.MedhuntCeipalError):
            medhunt_ceipal._find_existing_applicant(client, "token", candidate)


if __name__ == "__main__":
    unittest.main()
