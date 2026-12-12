"""Exercise durable transport semantics without a model or Docker daemon."""

import concurrent.futures
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent_bridge_store import BridgeStore, BusyConversationError


class JournalTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.store = BridgeStore(Path(self.directory.name) / "journal.sqlite3")
        self.store.ensure_session("workspace-workflow", {"messages": [], "native_session_id": "native"})

    def tearDown(self):
        self.directory.cleanup()

    def test_accept_before_output_and_retry_once(self):
        turn, created = self.store.accept("workspace-workflow", "one", "hello")
        self.assertTrue(created)
        self.assertEqual(turn["state"], "accepted")
        self.assertEqual(self.store.snapshot("workspace-workflow")["messages"][0]["id"], "one")
        self.assertFalse(self.store.accept("workspace-workflow", "one", "hello")[1])
        with self.assertRaises(ValueError):
            self.store.accept("workspace-workflow", "one", "different")

    def test_one_executor_across_conversations_and_threads(self):
        def accept(index):
            try:
                return self.store.accept("workspace-workflow", str(index), "hello")[1]
            except BusyConversationError:
                return False
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            self.assertEqual(sum(pool.map(accept, range(16))), 1)
        self.store.ensure_session("other")
        with self.assertRaises(BusyConversationError):
            self.store.accept("other", "other", "hello")

    def test_replay_cursor_never_resets_between_turns(self):
        self.store.accept("workspace-workflow", "one", "hello")
        old = self.store.snapshot("workspace-workflow")["cursor"]
        self.store.finish("workspace-workflow", "one")
        self.store.accept("workspace-workflow", "two", "next")
        events = self.store.events("workspace-workflow", old)
        self.assertEqual([event["type"] for event in events], ["turn_finished", "message", "turn_started"])
        self.assertTrue(all(event["seq"] > old for event in events))

    def test_early_cancel_withdraws_only_exact_turn(self):
        self.store.accept("workspace-workflow", "one", "repeat")
        self.store.finish("workspace-workflow", "one")
        self.store.accept("workspace-workflow", "two", "repeat")
        self.store.cancel("workspace-workflow", "two")
        result = self.store.finish("workspace-workflow", "two", error="API Error 499")
        self.assertEqual(result["state"], "cancelled")
        self.assertEqual(result["withdrawn_text"], "repeat")
        self.assertNotIn("error", result)
        self.assertEqual([message["id"] for message in self.store.snapshot("workspace-workflow")["messages"]], ["one"])

    def test_partial_cancel_keeps_work_and_ignores_late_frames(self):
        self.store.accept("workspace-workflow", "one", "hello")
        self.store.append("workspace-workflow", "one", {"type": "text_delta", "message_id": "answer", "text": "part"})
        self.store.cancel("workspace-workflow", "one")
        self.assertIsNone(self.store.append("workspace-workflow", "one", {"type": "text_delta", "message_id": "answer", "text": "late"}))
        result = self.store.finish("workspace-workflow", "one")
        self.assertFalse(result["withdrawn"])
        self.assertEqual(self.store.snapshot("workspace-workflow")["messages"][-1]["content"], "part")
        self.store.accept("workspace-workflow", "two", "new")
        self.assertFalse(self.store.cancel("workspace-workflow", "one"))
        self.assertEqual(self.store.snapshot("workspace-workflow")["active_turn"]["turn_id"], "two")

    def test_tool_start_prevents_silent_withdrawal(self):
        self.store.accept("workspace-workflow", "one", "edit")
        self.store.append("workspace-workflow", "one", {"type": "tool_start", "tool_use_id": "edit", "tool_name": "Edit", "input": {"file_path": "draft.md"}})
        self.store.cancel("workspace-workflow", "one")
        self.assertFalse(self.store.finish("workspace-workflow", "one")["withdrawn"])

    def test_cancelled_turn_keeps_native_identity_without_accepting_late_output(self):
        self.store.accept("workspace-workflow", "one", "prompt")
        self.store.cancel("workspace-workflow", "one")
        self.store.append("workspace-workflow", "one", {"type": "native_session", "session_id": "native-fork"})
        self.assertEqual(self.store.session("workspace-workflow")["native_id"], "native-fork")
        self.assertIsNone(self.store.append("workspace-workflow", "one", {"type": "text_delta", "message_id": "late", "text": "late"}))
        self.store.finish("workspace-workflow", "one")
        self.store.append("workspace-workflow", "one", {"type": "native_session", "session_id": "stale-native"})
        self.assertEqual(self.store.session("workspace-workflow")["native_id"], "native-fork")

    def test_restart_settles_activity_and_preserves_history(self):
        self.store.accept("workspace-workflow", "one", "hello")
        replacement = BridgeStore(self.store.path)
        replacement.recover()
        self.assertIsNone(replacement.snapshot("workspace-workflow")["active_turn"])
        self.assertEqual(replacement.turn("one")["state"], "failed")
        messages = replacement.snapshot("workspace-workflow")["messages"]
        self.assertEqual(messages[0]["content"], "hello")
        self.assertEqual(messages[-1]["kind"], "error")
        self.assertTrue(replacement.accept("workspace-workflow", "two", "continue")[1])

    def test_interaction_is_session_scoped_single_answer(self):
        self.store.accept("workspace-workflow", "one", "hello")
        self.store.interaction(
            "workspace-workflow",
            "one",
            "question",
            {"tool_name": "AskUserQuestion", "input": {"questions": [{"question": "Q"}]}},
        )
        self.assertEqual(len(self.store.snapshot("workspace-workflow")["interactions"]), 1)
        self.assertFalse(self.store.answer("other", "question", {}))
        self.assertTrue(
            self.store.answer("workspace-workflow", "question", {"answers": {"Q": "A"}})
        )
        self.assertFalse(self.store.answer("workspace-workflow", "question", {}))
        self.assertFalse(self.store.snapshot("workspace-workflow")["interactions"])

    def test_snapshot_excludes_profile_secrets_and_import_is_once(self):
        self.store.configure("workspace-workflow", {"env": {"TOKEN": "secret"}})
        self.store.ensure_session("workspace-workflow", {"messages": [{"id": "obsolete", "role": "user", "content": "old"}]})
        self.assertNotIn("secret", str(self.store.snapshot("workspace-workflow")))
        self.assertFalse(self.store.snapshot("workspace-workflow")["messages"])

    def test_edit_forks_from_last_native_anchor_and_archives_replaced_history(self):
        self.store.accept("workspace-workflow", "one", "first")
        self.store.append("workspace-workflow", "one", {"type": "message", "message": {
            "id": "answer", "role": "assistant", "content": "previous", "native_message_id": "native-answer",
        }})
        self.store.finish("workspace-workflow", "one")
        self.store.accept("workspace-workflow", "two", "old")
        self.store.finish("workspace-workflow", "two")
        self.store.accept("workspace-workflow", "three", "edited", "two")
        self.assertEqual(self.store.turn("three")["resume_at"], "native-answer")
        self.assertEqual([message["content"] for message in self.store.snapshot("workspace-workflow")["messages"]], ["first", "previous", "edited"])
        with self.store.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM branches").fetchone()[0], 1)

    def test_user_native_anchor_and_tool_name_survive_updates(self):
        self.store.accept("workspace-workflow", "one", "first")
        self.store.append("workspace-workflow", "one", {"type": "user_anchor", "native_message_id": "native-user"})
        self.store.append("workspace-workflow", "one", {"type": "tool_start", "tool_use_id": "read", "tool_name": "Read"})
        self.store.append("workspace-workflow", "one", {"type": "tool_end", "tool_use_id": "read", "content": "full output", "status": "completed"})
        rows = self.store.snapshot("workspace-workflow")["messages"]
        self.assertEqual(rows[0]["native_message_id"], "native-user")
        self.assertEqual(rows[-1]["tool_name"], "Read")
        self.assertEqual(rows[-1]["content"], "full output")

    def test_terminal_outbox_survives_restart_until_acknowledged(self):
        self.store.accept("workspace-workflow", "one", "first")
        event = self.store.finish("workspace-workflow", "one")
        replacement = BridgeStore(self.store.path)
        self.assertEqual(replacement.pending_notifications()[0]["seq"], event["seq"])
        replacement.acknowledge_notification(event["seq"])
        self.assertFalse(replacement.pending_notifications())


if __name__ == "__main__":
    unittest.main()
