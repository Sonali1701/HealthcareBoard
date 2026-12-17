import json
import unittest
from datetime import timedelta
from unittest.mock import Mock, patch

import httpx
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.database import Base, utcnow
from app.models import AuditLog, CeipalDelivery, User, UserRole, UserStatus
from app.services import ceipal_queue as queue, medhunt_ceipal as ceipal


def response(rows=()):
    return httpx.Response(200, json={"count": len(rows), "results": list(rows)})


class CeipalQueueTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite:///:memory:")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        self.db = Session(engine, expire_on_commit=False)
        self.addCleanup(self.db.close)
        user = User(email="test@example.invalid", role=UserRole.recruiter,
                    status=UserStatus.active, medhunt_ceipal_enabled=True)
        self.db.add(user)
        self.db.commit()
        self.candidate = {
            "candidate_id": "1", "name": "Test Candidate", "location": "",
            "user_id": user.user_id, "phones": ["2025550100"],
        }
        self.client = Mock()
        self.client.post.return_value = httpx.Response(200, json={"success": True})
        self.config = {
            "candidate_pass_url": "https://api.ceipal.com/savecustomapplicant/test/",
            "email": "api@example.invalid", "password": "test", "api_key": "test",
            "phone_only_email": "test+{candidate_id}@example.invalid",
        }
        self.enterContext(patch.dict(ceipal._PASS_LISTS, clear=True))
        self.directory = self.enterContext(patch.object(ceipal, "HTTPSConnection")).return_value
        self.directory.getresponse.return_value.status = 200
        self.directory.getresponse.return_value.read.return_value = b"[]"
        self.enterContext(patch.object(queue, "_configuration", return_value=self.config))
        self.enterContext(patch.object(ceipal, "_token", return_value="test"))
        self.enterContext(patch.object(ceipal.httpx, "Client")).return_value.__enter__.return_value = self.client
        self.sleep = self.enterContext(patch.object(queue.time, "sleep"))

    def job(self, log_id):
        return self.db.scalar(select(CeipalDelivery).filter_by(log_id=log_id))

    def state(self, log_id):
        return self.db.get(AuditLog, log_id).meta["state"]

    def resume(self, log_id):
        self.job(log_id).ready_at = utcnow()
        self.db.commit()
        self.db.close()  # discard all in-memory progress
        self.assertTrue(queue.process_once(self.db))

    def test_pass_uses_halo_recruiter_and_source_ids_only_for_new_applicants(self):
        self.directory.getresponse.return_value.read.side_effect = [
            json.dumps([{"id": 18, "name": "MedHunt"}]),
            json.dumps([
                {"id": 28, "email_id": " TEST@example.invalid ", "status": "Active"},
                {"id": 29, "email_id": "test@example.invalid", "status": "Deleted"},
                {"id": 30, "email_id": "applicant@example.invalid", "status": "Active"},
            ]),
        ]
        self.candidate.update(emails=["applicant@example.invalid"], recruiter_email="applicant@example.invalid")
        log_id = queue.enqueue(self.db, self.candidate)
        self.client.get.side_effect = [response(), response([
            {"email": "applicant@example.invalid", "applicant_id": "42"}
        ])]
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "uploaded_to_ceipal")
        payload = self.client.post.call_args.kwargs["json"][0]
        self.assertEqual(payload["source"], 18)
        self.assertEqual(payload["ownership"], 28)
        self.assertNotIn("recruiter_email", payload)
        self.assertEqual(ceipal._pass_directory("test", "users"), {
            "test@example.invalid": 28, "applicant@example.invalid": 30,
        })
        self.assertEqual(self.directory.request.call_count, 2)

    def test_missing_source_and_ambiguous_owner_use_ceipal_defaults(self):
        self.directory.getresponse.return_value.read.side_effect = [
            b'[{"id":1,"name":"Another source"}]',
            json.dumps([{"id": n, "email_id": "test@example.invalid", "status": "Active"}
                        for n in (4, 5)]),
        ]
        self.assertEqual(ceipal._pass_attribution({"recruiter_email": "test@example.invalid"}, self.config), {})

    def test_carter_ownership_uses_ceipal_spelling_only_for_radixsol(self):
        self.directory.getresponse.return_value.read.side_effect = [
            b'[{"id":18,"name":"Medhunt"}]',
            json.dumps([
                {"id": 7, "email_id": "aushtin.carter@radixsol.com", "status": "Active"},
                {"id": 8, "email_id": "austin.carter@example.invalid", "status": "Active"},
            ]),
        ]
        actor = {"recruiter_email": "Austin.Carter@radixsol.com"}
        self.assertEqual(ceipal._pass_attribution(actor, self.config), {"source": 18, "ownership": 7})
        self.assertEqual(actor["recruiter_email"], "Austin.Carter@radixsol.com")
        other = {"recruiter_email": "austin.carter@example.invalid"}
        self.assertEqual(ceipal._pass_attribution(other, self.config), {"source": 18, "ownership": 8})

    def test_source_and_owner_are_independent_and_account_scoped(self):
        self.directory.getresponse.return_value.read.side_effect = [
            b'[]', b'[{"id":7,"email_id":"test@example.invalid","status":"Active"}]',
            b'[{"id":9,"name":"Medhunt"}]', b'[]',
        ]
        actor = {"recruiter_email": "test@example.invalid"}
        self.assertEqual(ceipal._pass_attribution(actor, self.config), {"ownership": 7})
        other = {**self.config, "api_key": "second"}
        self.assertEqual(ceipal._pass_attribution(actor, other), {"source": 9})

    def test_directory_throttle_defers_before_submission(self):
        self.directory.getresponse.return_value.status = 429
        self.directory.getresponse.return_value.getheader.return_value = "30"
        log_id = queue.enqueue(self.db, self.candidate)
        self.client.get.return_value = response()
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "retrying")
        self.assertFalse(self.job(log_id).submitted)
        self.client.post.assert_not_called()

    def test_rate_limit_pauses_account_then_resumes_exact_query(self):
        first = queue.enqueue(self.db, self.candidate)
        self.assertEqual(queue.enqueue(self.db, self.candidate), first)
        second = queue.enqueue(self.db, {**self.candidate, "candidate_id": "2"})
        self.assertNotIn(self.candidate["phones"][0], self.job(first).payload)
        self.client.get.side_effect = [
            response(), httpx.Response(429, headers={"Retry-After": "42"}),
            response([{"mobile_number": "+12025550100", "applicant_id": "1"}]),
        ]
        queue.process_once(self.db)
        self.assertEqual(self.state(first), "retrying")
        self.assertGreater(self.job(first).ready_at, utcnow() + timedelta(seconds=40))
        self.assertFalse(queue.process_once(self.db, second))
        self.resume(first)
        self.assertEqual(self.state(first), "already_in_ceipal")
        self.assertEqual(self.job(first).payload, "")
        self.assertEqual(self.client.get.call_count, 3)
        self.assertEqual(self.client.get.call_args_list[1], self.client.get.call_args_list[2])
        self.client.post.assert_not_called()
        self.assertEqual(self.sleep.call_count, 3)
        self.directory.request.assert_not_called()

    def test_thirteenth_number_is_checked_before_any_write(self):
        self.candidate["phones"] = [f"20255501{i:02d}" for i in range(13)]
        log_id = queue.enqueue(self.db, self.candidate)
        self.client.get.side_effect = [response()] * 12 + [
            response([{"mobile_number": "2025550112", "applicant_id": "13"}])]
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "already_in_ceipal")
        self.assertEqual(self.client.get.call_count, 13)
        self.assertEqual(self.client.get.call_args.kwargs["params"], {"mobileNumber": "2025550112"})
        self.client.post.assert_not_called()

    def test_scan_yields_and_resumes_without_repeating_completed_filters(self):
        log_id = queue.enqueue(self.db, self.candidate)
        self.client.get.side_effect = [response()] * 5 + [
            response([{"mobile_number": "2025550100", "applicant_id": "6"}])]
        with patch.object(queue.time, "monotonic", side_effect=[0, 1, 17]):
            queue.process_once(self.db)
        self.assertEqual(self.job(log_id).cursor, 1)
        self.resume(log_id)
        self.assertEqual(self.state(log_id), "uploaded_to_ceipal")
        self.assertEqual(self.client.get.call_count, 6)
        self.client.post.assert_called_once()

    def test_post_timeout_then_rate_limited_confirmation_is_read_only(self):
        self.candidate["phones"].append("2025550101")
        log_id = queue.enqueue(self.db, self.candidate)
        self.client.post.side_effect = httpx.ReadTimeout("write may have succeeded")
        self.client.get.side_effect = [response()] * 10 + [httpx.Response(429),
            response([{"mobile_number": "2025550100", "applicant_id": "99"}])]
        queue.process_once(self.db)
        self.assertTrue(self.job(log_id).submitted)
        self.assertEqual(self.state(log_id), "verifying")
        self.resume(log_id)
        self.assertEqual(self.state(log_id), "uploaded_to_ceipal")
        self.assertEqual(queue.enqueue(self.db, self.candidate), log_id)
        self.assertFalse(queue.process_once(self.db))
        self.client.post.assert_called_once()

    def test_crash_after_commit_and_no_confirmation_never_reposts(self):
        log_id = queue.enqueue(self.db, self.candidate)
        self.client.get.return_value = response()
        self.client.post.side_effect = SystemExit()
        with self.assertRaises(SystemExit):
            queue.process_once(self.db)
        self.db.rollback()
        self.assertTrue(self.job(log_id).submitted)
        for _ in range(queue.MAX_RETRIES + 1):
            self.resume(log_id)
        self.assertEqual(self.state(log_id), "needs_review")
        self.assertEqual(self.job(log_id).payload, "")
        self.client.post.assert_called_once()

    def test_long_list_checks_all_formats_and_confirms_only_submitted_number(self):
        self.candidate["phones"] = [f"20255501{i:02d}" for i in range(13)]
        log_id = queue.enqueue(self.db, self.candidate)
        self.client.get.side_effect = [response()] * 70 + [
            response([{"mobile_number": "2025550100", "applicant_id": "6"}])]
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "verifying")
        self.assertEqual(self.client.get.call_count, 65 + 5)
        self.assertEqual(len({c.kwargs["params"]["mobileNumber"]
                              for c in self.client.get.call_args_list[:65]}), 65)
        self.resume(log_id)
        self.assertEqual(self.state(log_id), "uploaded_to_ceipal")
        self.assertEqual(self.client.get.call_args.kwargs["params"], {"mobileNumber": "2025550100"})
        self.client.post.assert_called_once()

    def test_retry_after_http_date_and_authenticated_queue_recheck(self):
        with patch.object(ceipal.time, "time", return_value=0):
            with self.assertRaises(ceipal.RetrySearch) as raised:
                ceipal._check_limit(httpx.Response(429, headers={
                    "Retry-After": "Thu, 01 Jan 1970 00:02:00 GMT",
                }))
        self.assertEqual(raised.exception.delay, 120)
        log_id = queue.enqueue(self.db, self.candidate)
        self.config["email"] = "other@example.invalid"
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "failed")
        self.client.get.assert_not_called()
        self.client.post.assert_not_called()

    def test_unknown_response_cannot_authorize_creation(self):
        log_id = queue.enqueue(self.db, self.candidate)
        self.client.get.return_value = httpx.Response(200, json={"message": "bad search"})
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "failed")
        self.client.post.assert_not_called()
