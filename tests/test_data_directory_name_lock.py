"""Privacy checks for the Data directory list and reveal boundary."""

import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from app.routers import recovered_data as directory


class DataDirectoryNameLockTests(unittest.TestCase):
    def setUp(self):
        self.user = SimpleNamespace(role=SimpleNamespace(value="recruiter"),
                                    user_id="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")
        self.args = dict(user=self.user, q="", category="", specialty="", specialty_exact=False,
                         state_code="", zip_code="", radius_mi=None, resume="",
                         contact="", min_experience=None, max_experience=None,
                         cursor="", limit=40)

    def test_recovered_listing_does_not_send_full_name(self):
        record = dict(record_type="profile", source_record_key="profile:test",
                      provider_id="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
                      license_record_id=None, display_name="Jane Doe",
                      first_name="Jane", last_name="Doe")
        conn = MagicMock()

        def execute(_sql, params=None):
            result = MagicMock()
            result.mappings.return_value = [record] if params and params.get("kind") == "profile" else []
            return result

        conn.execute.side_effect = execute
        context = MagicMock()
        context.__enter__.return_value = conn
        with patch.object(directory.engine, "connect", return_value=context):
            page = directory.search_data(**self.args, source="recovered")
        self.assertEqual(page["items"][0]["display_name"], "J. D.")
        self.assertNotIn("first_name", page["items"][0])
        self.assertNotIn("last_name", page["items"][0])

    def test_extension_listing_masks_name(self):
        row = dict(id=12, name="Mary Smith", location="Boston, MA", source="extension",
                   source_id=None, emails="[]", phones="[]", eligibility="{}", resume_id=None)
        db = MagicMock()
        db.execute.return_value.mappings.return_value.all.return_value = [row]
        context = MagicMock()
        context.__enter__.return_value = db
        with patch.object(directory, "_extension_owner_ids", return_value=None), \
             patch.object(directory, "SessionLocal", return_value=context):
            page = directory._search_extension(self.user, q="", category="", specialty="",
                specialty_exact=False, state_code="", zip_code="", radius_mi=None,
                resume="", contact="", cursor="", limit=40)
        self.assertEqual(page["items"][0]["display_name"], "M. S.")

    def test_default_page_includes_both_sources(self):
        original = directory.search_data
        extension = dict(items=[dict(record_type="extension", display_name="M. S.")],
                         has_next=True, next_cursor="e:12")
        recovered = dict(items=[dict(record_type="profile", display_name="J. D.")],
                         has_next=True, next_cursor="p:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")

        def nested(*args, **kwargs):
            if kwargs.get("source") == "recovered":
                return recovered
            return original(*args, **kwargs)

        with patch.object(directory, "_search_extension", return_value=extension), \
             patch.object(directory, "search_data", side_effect=nested):
            page = original(**self.args, source="")
        self.assertEqual([item["record_type"] for item in page["items"]],
                         ["extension", "profile"])
        self.assertEqual(page["next_cursor"],
                         "m:12:p:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")

    def test_full_name_only_arrives_after_reveal(self):
        row = dict(first_name="Jane", last_name="Doe", email="jane@example.com",
                   phone=None, resume_url=None, short_source=False)
        db = MagicMock()
        db.execute.return_value.mappings.return_value.first.return_value = row
        request = SimpleNamespace(client=None)
        with patch.object(directory.settings, "credits_enabled", False):
            revealed = directory.data_contact(
                "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", request, self.user, db)
        self.assertEqual(revealed["name"], "Jane Doe")
        self.assertEqual(revealed["email"], "jane@example.com")


if __name__ == "__main__":
    unittest.main()
