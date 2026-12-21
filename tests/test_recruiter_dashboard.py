"""Account scoping, stage counts and reply handling for the recruiter overview."""
import unittest
from datetime import timedelta

from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.database import Base, utcnow
from app.models import (
    AuditLog, Message, MessageThread, Profile, ProviderDirectoryContactLookupJob,
    RecoveredDataContactLookupJob, TalentPool, TalentPoolMember, User, UserRole, UserStatus,
)
from app.routers.analytics import recruiter_dashboard
from app.routers.messaging import awaiting_reply


class RecruiterDashboardTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite:///:memory:")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        self.db = Session(engine)
        self.addCleanup(self.db.close)
        self.me = self.user("alex", UserRole.recruiter)
        self.other = self.user("other", UserRole.recruiter)
        self.person = self.user("sam", UserRole.job_seeker)
        self.now = utcnow()

    def user(self, name, role):
        user = User(email=f"{name}@example.com", role=role, status=UserStatus.active)
        self.db.add(user)
        self.db.flush()
        return user

    def test_new_account_and_seeker_permissions(self):
        summary = recruiter_dashboard(self.me, self.db)
        self.assertEqual(summary["shortlisted"], 0)
        self.assertEqual(summary["activity"], [])
        self.assertEqual(summary["by_stage"], {})
        self.assertEqual(awaiting_reply(self.me, self.db)["items"], [])
        for endpoint in (recruiter_dashboard, awaiting_reply):
            with self.assertRaises(HTTPException) as exc:
                endpoint(self.person, self.db)
            self.assertEqual(exc.exception.status_code, 403)

    def test_pool_counts_deduplicate_people_and_protect_locked_names(self):
        db = self.db
        pools = [TalentPool(owner_user_id=owner.user_id, name=f"Pool {i}")
                 for i, owner in enumerate((self.me, self.me, self.other))]
        profiles = [Profile(first_name=f"Taylor{i}", last_name="Green") for i in range(5)]
        db.add_all(pools + profiles)
        db.flush()
        for i, (pool, profile, stage) in enumerate([
            (0, 0, "sourced"), (1, 0, "contacted"), (0, 1, "screening"),
            (1, 2, "hired"), (1, 3, "rejected"), (2, 4, "screening"),
        ]):
            db.add(TalentPoolMember(pool_id=pools[pool].pool_id,
                                    profile_id=profiles[profile].profile_id, stage=stage,
                                    note="Private note", updated_at=self.now + timedelta(seconds=i)))
        db.add(AuditLog(actor_user_id=self.me.user_id, action="provider_contact_released",
                        entity_id=profiles[1].profile_id))
        db.add(AuditLog(actor_user_id=self.other.user_id, action="provider_contact_released",
                        entity_id=profiles[0].profile_id))
        db.commit()
        summary = recruiter_dashboard(self.me, db)
        self.assertEqual(summary["shortlisted"], 2)
        self.assertEqual(sum(summary["by_stage"].values()), 5)
        self.assertEqual(summary["by_stage"]["screening"], 1)
        self.assertEqual([row["name"] for row in summary["activity"]],
                         ["T. G.", "T. G.", "Taylor1 Green", "T. G."])
        self.assertNotIn("Private note", str(summary))
        self.assertNotIn("Pool 2", str(summary))

    def test_count_only_distinct_revealed_records_and_completed_lookups(self):
        db = self.db
        for _ in range(2):
            db.add(AuditLog(actor_user_id=self.me.user_id,
                            action="recovered_data_contact_released", entity_id="profile1"))
            db.add(ProviderDirectoryContactLookupJob(
                requester_user_id=self.me.user_id, npi="0000000001", lookup_name="Test",
                status="completed", found=True))
        for key, found in (("profile:profile1", True), ("license:2", True), ("license:3", False)):
            db.add(RecoveredDataContactLookupJob(
                requester_user_id=self.me.user_id, source_record_key=key, lookup_name="Test",
                status="completed" if found else "not_found", found=found))
        db.add(AuditLog(actor_user_id=self.other.user_id,
                        action="extension_contact_released", entity_id="foreign"))
        db.commit()
        self.assertEqual(recruiter_dashboard(self.me, db)["contacts"], 3)

    def test_follow_up_depends_on_last_sender_not_unread_status(self):
        db = self.db
        def thread(a, b):
            item = MessageThread(participant_a_id=a.user_id, participant_b_id=b.user_id)
            db.add(item)
            db.flush()
            return item

        def send(item, sender, recipient, offset):
            db.add(Message(thread_id=item.thread_id, sender_id=sender.user_id,
                           recipient_id=recipient.user_id, body="Private message", is_read=True,
                           created_at=self.now + timedelta(minutes=offset)))

        target = thread(self.me, self.person)
        send(target, self.person, self.me, 1)
        send(thread(self.other, self.person), self.person, self.other, 2)
        send(thread(self.other, self.me), self.other, self.me, 3)
        db.commit()
        rows = awaiting_reply(self.me, db)["items"]
        self.assertEqual([r["thread_id"] for r in rows], [target.thread_id])
        self.assertNotIn("Private message", str(rows))
        send(target, self.me, self.person, 4)
        db.commit()
        self.assertEqual(awaiting_reply(self.me, db)["items"], [])
