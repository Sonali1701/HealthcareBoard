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
        self.enterContext(patch.dict(ceipal._OWNER_IDS, clear=True))
        self.search = Mock()
        self.users = Mock(return_value=response([
            {"id": "owner-A", "email_id": "test@example.invalid", "status": "Active"},
        ]))

        def get(url, **kwargs):
            if url.endswith("/getUsersList/"):
                return self.users(url, **kwargs)
            return self.search(url, **kwargs)

        self.client.get.side_effect = get
        self.directory = self.enterContext(patch.object(ceipal, "HTTPSConnection")).return_value
        self.directory.getresponse.return_value.status = 200
        self.pass_users = (
            b'[{"id":28,"email_id":" TEST@example.invalid ","status":"Active"},'
            b'{"id":29,"email_id":"test@example.invalid","status":"Deleted"},'
            b'{"id":30,"email_id":"applicant@example.invalid","status":"Active"}]'
        )
        self.pass_sources = b'[{"id":18,"name":"MedHunt"}]'

        def read_directory():
            path = self.directory.request.call_args.args[1]
            return {"/test/users/": self.pass_users, "/test/sources/": self.pass_sources}[path]

        self.directory.getresponse.return_value.read.side_effect = read_directory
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

    def test_missing_email_still_checks_phones(self):
        self.candidate["emails"] = ["missing@example.invalid"]
        log_id = queue.enqueue(self.db, self.candidate)
        self.search.side_effect = [response(), response([{"mobile_number":"2025550100", "applicant_id":"55"}])]
        self.assertTrue(queue.process_once(self.db))
        self.assertEqual(self.state(log_id), "already_in_ceipal")
        self.client.post.assert_not_called()

    def test_unconfirmed_yields_and_duplicate_cannot_post(self):
        first = queue.enqueue(self.db, self.candidate)
        self.search.return_value = response()
        queue.process_once(self.db)
        self.assertEqual(self.state(first), "verifying")
        self.db.close()
        duplicate = queue.enqueue(self.db, {**self.candidate, "candidate_id":"2", "phones":["+1 202-555-0100"]})
        self.assertTrue(queue.process_once(self.db))
        self.assertEqual(self.state(duplicate), "needs_review")
        self.client.post.assert_called_once()
        other = queue.enqueue(self.db, {**self.candidate, "candidate_id":"3", "phones":["2025550102"]})
        self.search.return_value = response([{"mobile_number":"2025550102","applicant_id":"3"}])
        self.assertTrue(queue.process_once(self.db))
        self.assertEqual(self.state(other), "already_in_ceipal")
        self.search.return_value = response([{"mobile_number":"2025550100","applicant_id":"1","ownership":"owner-A"}])
        self.resume(first)
        self.assertEqual(self.state(first), "uploaded_to_ceipal")
        self.client.post.assert_called_once()

    def test_async_receipt_enqueue_once(self):
        first = queue.deliver(self.db, self.candidate, asynchronous=True)
        second = queue.deliver(self.db, self.candidate, asynchronous=True)
        self.assertEqual(first["delivery_id"], second["delivery_id"])
        self.assertEqual(first["state"], "queued")
        self.client.post.assert_not_called()
        self.search.assert_not_called()

    def test_pass_uses_halo_recruiter_and_source_ids_only_for_new_applicants(self):
        self.users.return_value = response([
            {"id": "CaseSensitive=", "email_id": " TEST@example.invalid ", "status": "Active"},
            {"id": "archived", "email_id": "test@example.invalid", "status": "Deleted"},
            {"id": "candidate", "email_id": "applicant@example.invalid", "status": "Active"},
        ])
        self.candidate.update(emails=["applicant@example.invalid"], phones=[], recruiter_email="applicant@example.invalid")
        log_id = queue.enqueue(self.db, self.candidate)
        self.search.side_effect = [response(), response([
            {"email": "applicant@example.invalid", "applicant_id": "42", "ownership": "other, CaseSensitive="}
        ])]
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "uploaded_to_ceipal")
        self.assertTrue(self.db.get(AuditLog, log_id).meta["ownership_verified"])
        payload = self.client.post.call_args.kwargs["json"][0]
        self.assertEqual(payload["source"], 18)
        self.assertEqual(payload["ownership"], "28")
        self.assertNotIn("recruiter_email", payload)
        self.assertEqual(self.users.call_count, 1)
        self.assertEqual(self.directory.request.call_count, 2)

    def test_ambiguous_pass_owner_blocks_submission(self):
        self.pass_users = (
            b'[{"id":28,"email_id":"test@example.invalid","status":"Active"},'
            b'{"id":31,"email_id":"test@example.invalid","status":"Active"}]'
        )
        self.search.return_value = response()
        log_id = queue.enqueue(self.db, self.candidate)
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "failed")
        self.client.post.assert_not_called()

    def test_missing_medhunt_source_blocks_submission(self):
        self.pass_sources = b"[]"
        self.search.return_value = response()
        log_id = queue.enqueue(self.db, self.candidate)
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "failed")
        self.client.post.assert_not_called()

    def test_pass_directory_outage_retries_before_upload(self):
        self.directory.getresponse.return_value.status = 503
        self.search.return_value = response()
        log_id = queue.enqueue(self.db, self.candidate)
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "retrying")
        self.assertFalse(self.job(log_id).submitted)
        self.client.post.assert_not_called()

    def test_missing_or_ambiguous_recruiter_blocks_submission(self):
        self.users.return_value = response([
            {"id": uid, "email_id": "test@example.invalid", "status": "Active"}
            for uid in ["account-1", "account-2"]
        ])
        self.search.return_value = response()
        log_id = queue.enqueue(self.db, self.candidate)
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "failed")
        self.client.post.assert_not_called()

    def test_users_rate_limit_and_numeric_directory_cannot_create_unowned_record(self):
        self.users.side_effect = [
            httpx.Response(429, headers={"Retry-After": "40"}),
            response([{"id": "28", "email_id": "test@example.invalid", "status": "Active"}]),
        ]
        self.search.return_value = response()
        log_id = queue.enqueue(self.db, self.candidate)
        queue.process_once(self.db)
        self.assertGreater(self.job(log_id).ready_at, utcnow() + timedelta(seconds=38))
        self.resume(log_id)
        self.assertFalse(self.job(log_id).submitted)
        self.assertEqual(self.state(log_id), "retrying")
        self.client.post.assert_not_called()

    def test_carter_spelling_and_pagination(self):
        self.pass_users = (
            b'[{"id":33,"email_id":"aushtin.carter@radixsol.com","status":"Active"},'
            b'{"id":34,"email_id":"austin.carter@example.invalid","status":"Active"}]'
        )
        self.users.side_effect = [
            httpx.Response(200, json={"count": 2, "next": "page2", "page_number": 1, "results": [
                {"id": "owner-1", "email_id": "aushtin.carter@radixsol.com", "status": "Active"},
            ]}),
            httpx.Response(200, json={"count": 2, "next": None, "page_number": 2, "results": [
                {"id": "owner-2", "email_id": "austin.carter@example.invalid", "status": "Active"},
            ]}),
        ]
        actor = {"recruiter_email": "Austin.Carter@radixsol.com"}
        other = {"recruiter_email": "austin.carter@example.invalid"}
        self.assertEqual(ceipal._pass_attribution(self.client, "token", actor, self.config), ({"ownership": "33", "source": 18}, "owner-1"))
        self.assertEqual(ceipal._pass_attribution(self.client, "token", other, self.config), ({"ownership": "34", "source": 18}, "owner-2"))
        self.assertEqual(self.users.call_count, 2)
        self.assertEqual(self.users.call_args.kwargs["params"], {"page": 2})

    def test_user_directory_is_account_scoped_and_requires_complete_response(self):
        self.users.side_effect = [
            response([{"id": "owner1", "email_id": "test@example.invalid", "status": "Active"}]),
            httpx.Response(200, json={"results": [], "count": 1}),
            response([{"id": "owner2", "email_id": "test@example.invalid", "status": "Active"}]),
        ]
        actor = {"recruiter_email": "test@example.invalid"}
        self.assertEqual(ceipal._pass_attribution(self.client, "first", actor, self.config), ({"ownership": "28", "source": 18}, "owner1"))
        with self.assertRaises(ceipal.RetrySearch):
            ceipal._pass_attribution(self.client, "other", actor, self.config)
        self.assertEqual(ceipal._pass_attribution(self.client, "other", actor, self.config), ({"ownership": "28", "source": 18}, "owner2"))

    def test_blank_owner_then_correct_after_restart_does_not_repost(self):
        log_id = queue.enqueue(self.db, self.candidate)
        row = {"mobile_number": "2025550100", "applicant_id": "42"}
        self.search.side_effect = [response()] * 5 + [
            response([{**row, "ownership": ""}]), response([{**row, "ownership": "owner-A"}])
        ]
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "verifying")
        self.assertEqual(self.db.get(AuditLog, log_id).meta["applicant_id"], "42")
        self.resume(log_id)
        self.assertEqual(self.state(log_id), "uploaded_to_ceipal")
        self.assertTrue(self.db.get(AuditLog, log_id).meta["ownership_verified"])
        self.client.post.assert_called_once()
        self.users.assert_called_once()

    def test_zero_count_with_exact_row_still_checks_owner_and_preserves_id(self):
        self.candidate["emails"] = ["example@example.invalid"]
        log_id = queue.enqueue(self.db, self.candidate)
        found = httpx.Response(200, json={"count": 0, "results": [
            {"email": "example@example.invalid", "applicant_id": "42", "ownership": ""}
        ]})
        self.search.side_effect = [response()] * 6 + [found, found]
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "verifying")
        self.resume(log_id)
        self.assertEqual(self.state(log_id), "needs_review")
        self.assertEqual(self.db.get(AuditLog, log_id).meta["applicant_id"], "42")
        self.client.post.assert_called_once()

    def test_zero_count_does_not_hide_a_duplicate_or_authorize_creation(self):
        for row, state in [
            ({"applicant_id": "12", "mobile_number": "2025550100"}, "already_in_ceipal"),
            ({"applicant_id": "13", "mobile_number": "2025550101"}, "failed"),
            ({"mobile_number": "2025550100"}, "failed"),
        ]:
            self.candidate["candidate_id"] += "1"
            log_id = queue.enqueue(self.db, self.candidate)
            self.search.return_value = httpx.Response(200, json={"count": 0, "results": [row]})
            queue.process_once(self.db)
            self.assertEqual(self.state(log_id), state)
            self.client.post.assert_not_called()

    def test_wrong_owner_does_not_report_success_or_create_again(self):
        log_id = queue.enqueue(self.db, self.candidate)
        self.search.side_effect = [response()] * 5 + [
            response([{"mobile_number": "2025550100", "applicant_id": "42", "ownership": "owner-a"}])
        ]
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "needs_review")
        self.assertFalse(self.db.get(AuditLog, log_id).meta["ownership_verified"])
        self.assertEqual(queue.enqueue(self.db, self.candidate), log_id)
        self.assertFalse(queue.process_once(self.db))
        self.client.post.assert_called_once()

    def test_persistently_blank_owner_retains_applicant_id_for_review(self):
        log_id = queue.enqueue(self.db, self.candidate)
        self.search.side_effect = [response()] * 5 + [
            response([{"mobile_number": "2025550100", "applicant_id": "42"}])
        ] * 2
        queue.process_once(self.db)
        self.resume(log_id)
        self.assertEqual(self.state(log_id), "needs_review")
        self.assertEqual(self.db.get(AuditLog, log_id).meta["applicant_id"], "42")
        self.client.post.assert_called_once()

    def test_directory_throttle_defers_before_submission(self):
        self.directory.getresponse.return_value.status = 429
        self.directory.getresponse.return_value.getheader.return_value = "30"
        log_id = queue.enqueue(self.db, self.candidate)
        self.search.return_value = response()
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "retrying")
        self.assertFalse(self.job(log_id).submitted)
        self.client.post.assert_not_called()

    def test_rate_limit_pauses_account_then_resumes_exact_query(self):
        first = queue.enqueue(self.db, self.candidate)
        self.assertEqual(queue.enqueue(self.db, self.candidate), first)
        second = queue.enqueue(self.db, {**self.candidate, "candidate_id": "2"})
        self.assertNotIn(self.candidate["phones"][0], self.job(first).payload)
        self.search.side_effect = [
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
        self.assertEqual(self.search.call_count, 3)
        self.assertEqual(self.search.call_args_list[1], self.search.call_args_list[2])
        self.client.post.assert_not_called()
        self.assertEqual(self.sleep.call_count, 3)
        self.directory.request.assert_not_called()

    def test_thirteenth_number_is_checked_before_any_write(self):
        self.candidate["phones"] = [f"20255501{i:02d}" for i in range(13)]
        log_id = queue.enqueue(self.db, self.candidate)
        self.search.side_effect = [response()] * 12 + [
            response([{"mobile_number": "2025550112", "applicant_id": "13"}])]
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "already_in_ceipal")
        self.assertEqual(self.search.call_count, 13)
        self.assertEqual(self.search.call_args.kwargs["params"], {"mobileNumber": "2025550112"})
        self.client.post.assert_not_called()

    def test_scan_yields_and_resumes_without_repeating_completed_filters(self):
        log_id = queue.enqueue(self.db, self.candidate)
        self.search.side_effect = [response()] * 5 + [
            response([{"mobile_number": "2025550100", "applicant_id": "6", "ownership": "owner-A"}])]
        with patch.object(queue.time, "monotonic", side_effect=[0, 1, 17]):
            queue.process_once(self.db)
        self.assertEqual(self.job(log_id).cursor, 1)
        self.resume(log_id)
        self.assertEqual(self.state(log_id), "uploaded_to_ceipal")
        self.assertEqual(self.search.call_count, 6)
        self.client.post.assert_called_once()

    def test_post_timeout_then_rate_limited_confirmation_is_read_only(self):
        self.candidate["phones"].append("2025550101")
        log_id = queue.enqueue(self.db, self.candidate)
        self.client.post.side_effect = httpx.ReadTimeout("write may have succeeded")
        self.search.side_effect = [response()] * 10 + [httpx.Response(429),
            response([{"mobile_number": "2025550100", "applicant_id": "99", "ownership": "owner-A"}])]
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
        self.search.return_value = response()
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
        self.search.side_effect = [response()] * 70 + [
            response([{"mobile_number": "2025550100", "applicant_id": "6", "ownership": "owner-A"}])]
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "verifying")
        self.assertEqual(self.search.call_count, 65 + 5)
        self.assertEqual(len({c.kwargs["params"]["mobileNumber"]
                              for c in self.search.call_args_list[:65]}), 65)
        self.resume(log_id)
        self.assertEqual(self.state(log_id), "uploaded_to_ceipal")
        self.assertEqual(self.search.call_args.kwargs["params"], {"mobileNumber": "2025550100"})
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
        self.search.assert_not_called()
        self.client.post.assert_not_called()

    def test_unknown_response_cannot_authorize_creation(self):
        log_id = queue.enqueue(self.db, self.candidate)
        self.search.return_value = httpx.Response(200, json={"message": "bad search"})
        queue.process_once(self.db)
        self.assertEqual(self.state(log_id), "failed")
        self.client.post.assert_not_called()
