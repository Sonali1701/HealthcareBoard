from unittest import TestCase, mock

from fastapi import HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.database import Base
from app.models import AuditLog, OutreachMessage, Profile, TalentPool, TalentPoolMember, User, UserRole
from app.routers import outreach


class OutreachAccessTests(TestCase):
    def setUp(self):
        engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(engine)
        self.addCleanup(engine.dispose)
        db = self.db = Session(engine, autoflush=False, expire_on_commit=False)
        self.addCleanup(db.close)
        self.user = User(email="test@example.org", role=UserRole.recruiter)
        db.add(self.user)
        db.flush()
        pool = TalentPool(owner_user_id=self.user.user_id, name="ICU")
        db.add(pool)
        db.flush()
        for i, email in enumerate(("a@example.org", "A@example.org", "private@example.org")):
            p = Profile(first_name="Test", last_name=str(i), email=email)
            db.add(p)
            db.flush()
            db.add(TalentPoolMember(pool_id=pool.pool_id, profile_id=p.profile_id))
            if i < 2:
                db.add(AuditLog(actor_user_id=self.user.user_id, action=outreach.RELEASE_ACTION,
                                entity_type="profile", entity_id=p.profile_id, meta={}))
        db.commit()
        result = outreach.create_campaign(outreach.CampaignIn(
            pool_id=pool.pool_id, name="Invite", subject="Hi {{first_name}}", body="Hello <b>there</b>",
        ), self.user, db)
        self.cid = result["campaign_id"]
        self.assertEqual(result["ready_to_send"], 1)
        self.assertEqual(result["skipped"], 2)

    def test_skipped_addresses_and_personalized_subjects_are_hidden(self):
        hidden = self.db.scalar(select(OutreachMessage).where(
            OutreachMessage.reason == "contact not released"))
        self.assertIsNone(hidden.to_email)
        hidden.to_email = "legacy@example.org"
        hidden.subject = "Private"
        self.db.commit()
        detail = outreach.campaign_detail(self.cid, self.user, self.db, limit=50)
        skipped = [m for m in detail["messages"] if m["status"] == "skipped"]
        self.assertEqual(len(skipped), 2)
        self.assertTrue(all(m["to_email"] is None and m["subject"] is None for m in skipped))
        with self.assertRaises(HTTPException):
            outreach.mark_replied(self.cid, hidden.message_id, self.user, self.db)
        with self.assertRaises(HTTPException):
            outreach.list_suppressions(self.user, self.db)

    @mock.patch.object(outreach, "send_email", return_value=True)
    def test_one_email_and_accurate_completion(self, send):
        with mock.patch.object(outreach.settings, "email_enabled", True), \
             mock.patch.object(outreach.settings, "sendgrid_api_key", "test"):
            result = outreach.send_campaign(self.cid, self.user, self.db, limit=500)
            self.assertEqual(result["sent"], 1)
            self.assertEqual(result["status"], "sent")
            self.assertEqual(outreach.send_campaign(self.cid, self.user, self.db, limit=500)["sent"], 0)
        send.assert_called_once()
        self.assertIn("&lt;b&gt;", send.call_args.args[2])
