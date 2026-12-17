"""SQLAlchemy ORM models.

Importing this package registers every table on ``Base.metadata`` so that
``Base.metadata.create_all()`` builds the full schema.

Table inventory (29):
  Auth:       users, oauth_accounts, sessions, password_reset_tokens,
              email_verification_tokens
  Profiles:   profiles, licenses, work_history, certifications, profile_skills
  Jobs:       employers, employer_members, job_postings, applications,
              application_events, saved_jobs
  Social:     connections, posts, post_likes, post_comments
  Messaging:  message_threads, messages, notifications, interviews, offers
  Pools:      talent_pools, talent_pool_members
  Searches:   saved_searches
  Credits:    credit_accounts, credit_transactions,
              weekly_usage_report_deliveries
  Outreach:   email_templates, outreach_campaigns, outreach_messages,
              outreach_suppressions
  Analytics:  match_runs, match_results, pay_packages, audit_logs
"""
from .analytics import AnalyticsMarketSnapshot, AuditLog, MatchResult, MatchRun, PayPackage
from .contact_lookup import ContactLookupJob
from .provider_directory_contact_lookup import ProviderDirectoryContactLookupJob
from .recovered_data_contact_lookup import RecoveredDataContactLookupJob
from .auth import (
    EmailVerificationToken,
    OAuthAccount,
    PasswordResetToken,
    Session,
    User,
)
from .credits import (
    COST_REVEAL_CONTACT,
    DEFAULT_COSTS,
    CreditAccount,
    CreditTransaction,
    WeeklyUsageReportDelivery,
)
from .medhunt_credits import MedhuntCreditAccount, MedhuntCreditTransaction
from .medhunt_sms import MedhuntSmsSender
from .organization_team import (
    MedhuntMessagingPermission,
    OrganizationTeam,
    OrganizationTeamMember,
)
from .zoom_integration import ZoomOrganizationIntegration
from .ats_integration import AtsOrganizationIntegration
from .nexus_delivery import NexusContactDelivery
from .ceipal_delivery import CeipalDelivery
from .contact_backfill import ProfileContactBackfill
from .enums import (
    ApplicationStatus,
    ConnectionStatus,
    InterviewStatus,
    JobStatus,
    JobType,
    LicenseStatus,
    MessageKind,
    NotificationType,
    OfferStatus,
    ProfileSource,
    SubscriptionTier,
    UserRole,
    UserStatus,
)
from .job import (
    Application,
    ApplicationEvent,
    Employer,
    EmployerMember,
    TeamInvite,
    JobPosting,
    SavedJob,
)
from .messaging import Interview, Message, MessageThread, Notification, Offer
from .outreach import (
    MERGE_FIELDS,
    SEND_STATUSES,
    EmailTemplate,
    OutreachCampaign,
    OutreachMessage,
    Suppression,
)
from .client import Client
from .pools import POOL_STAGES, TalentPool, TalentPoolMember
from .saved_search import SavedSearch
from .submissions import SUBMISSION_STATUSES, Submission
from .profile import Certification, License, Profile, ProfileSkill, WorkHistory
from .social import Connection, Post, PostComment, PostLike

__all__ = [
    # auth
    "User", "OAuthAccount", "Session", "PasswordResetToken", "EmailVerificationToken",
    "AnalyticsMarketSnapshot",
    # profiles
    "Profile", "License", "WorkHistory", "Certification", "ProfileSkill",
    # jobs
    "Employer", "EmployerMember", "TeamInvite", "JobPosting", "Application", "ApplicationEvent", "SavedJob",
    # social
    "Connection", "Post", "PostLike", "PostComment",
    # messaging
    "MessageThread", "Message", "Notification", "Interview", "Offer",
    # talent pools
    "TalentPool", "TalentPoolMember", "POOL_STAGES",
    # saved searches
    "SavedSearch",
    # submissions
    "Submission", "SUBMISSION_STATUSES",
    # clients
    "Client",
    # credits
    "CreditAccount", "CreditTransaction", "DEFAULT_COSTS",
    "COST_REVEAL_CONTACT", "WeeklyUsageReportDelivery",
    "MedhuntCreditAccount", "MedhuntCreditTransaction",
    "MedhuntSmsSender", "MedhuntMessagingPermission",
    "OrganizationTeam", "OrganizationTeamMember",
    "ZoomOrganizationIntegration", "AtsOrganizationIntegration",
    "NexusContactDelivery", "CeipalDelivery",
    "ProfileContactBackfill",
    "ContactLookupJob",
    "ProviderDirectoryContactLookupJob",
    "RecoveredDataContactLookupJob",
    # outreach
    "EmailTemplate", "OutreachCampaign", "OutreachMessage", "Suppression",
    "MERGE_FIELDS", "SEND_STATUSES",
    # analytics
    "MatchRun", "MatchResult", "PayPackage", "AuditLog",
    # enums
    "UserRole", "UserStatus", "LicenseStatus", "ProfileSource", "JobType", "JobStatus",
    "ApplicationStatus", "ConnectionStatus", "SubscriptionTier", "MessageKind",
    "NotificationType", "InterviewStatus", "OfferStatus",
]
