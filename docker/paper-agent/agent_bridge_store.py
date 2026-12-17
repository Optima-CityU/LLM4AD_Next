"""Transactional conversation journal for one isolated agent workspace."""

from __future__ import annotations

import json
import math
import sqlite3
import time
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID

from agent_bridge_errors import _profile_secrets, make_error_detail, redact_error_text
from agent_bridge_input import ensure_plain_chat_text

CONFIGURATION_LEASE_SECONDS = 120
_RUNTIME_PHASES = {
    "initializing",
    "waiting_model",
    "responding",
    "thinking",
    "tool_running",
    "waiting_user",
    "compacting",
    "retrying",
    "rate_limited",
}


def timestamp() -> str:
    """Return a timezone-aware event timestamp."""
    return datetime.now(UTC).isoformat()


class BusyConversationError(ValueError):
    """Another accepted turn still owns the workspace executor."""


class ConfigurationInProgressError(BusyConversationError):
    """An existing setup lease excludes a second writer or prompt acceptance."""

    def __init__(self, reservation_id: str):
        """Retain the private lease owner separately from the safe public error."""
        super().__init__("Workspace model settings are being configured; retry shortly")
        self.reservation_id = reservation_id

    def public_detail(self) -> dict:
        """Return an actionable conflict without private coordination identities."""
        return {
            "code": "CONFIGURATION_IN_PROGRESS",
            "message": str(self),
            "retryable": True,
        }


class HistoryRevisionMismatchError(ValueError):
    """The selected edit belongs to an older visible history branch."""


class InteractionValidationError(ValueError):
    """An answer does not satisfy its persisted question or approval request."""


def _validated_interaction_answer(request: dict, answer: dict) -> dict:
    """Validate author input without consuming a pending native callback.

    Args:
        request: Original persisted tool name and input.
        answer: Public question selections, free text or explicit approval.

    Returns:
        A structured response retaining multiple selections for presentation.

    Raises:
        InteractionValidationError: A response is incomplete or has an invalid shape.
    """
    if not isinstance(answer, dict) or set(answer) - {"answers", "approved"}:
        raise InteractionValidationError("Use question answers or an explicit approval decision")
    approval = answer.get("approved")
    if "approved" in answer and type(approval) is not bool:
        raise InteractionValidationError("Approval must be an explicit boolean")
    values = answer.get("answers", {})
    if not isinstance(values, dict):
        raise InteractionValidationError("Question answers must be a mapping")
    if request.get("tool_name") != "AskUserQuestion":
        if type(approval) is not bool or values:
            raise InteractionValidationError("Approve or deny this tool explicitly")
        return {"approved": approval}
    questions = request.get("input", {}).get("questions", [])
    if not isinstance(questions, list):
        raise InteractionValidationError("The stored questionnaire cannot be answered")
    known = {}
    for question in questions:
        if (
            not isinstance(question, dict)
            or not isinstance(question.get("question"), str)
            or not question["question"].strip()
            or question["question"] in known
        ):
            raise InteractionValidationError("The stored questionnaire cannot be answered")
        known[question["question"]] = question
    if set(values) - set(known):
        raise InteractionValidationError("An answer refers to an unknown question")
    if approval is False:
        return {"approved": False}
    if not known:
        raise InteractionValidationError("The stored questionnaire has no answerable questions")
    for key, question in known.items():
        if key not in values:
            if question.get("required") is False:
                continue
            raise InteractionValidationError("Answer every required question")
        value = values[key]
        if isinstance(value, str):
            valid = bool(value.strip())
        elif isinstance(value, list) and question.get("multiSelect") is True:
            valid = (
                bool(value)
                and all(isinstance(item, str) and bool(item.strip()) for item in value)
                and len(set(value)) == len(value)
            )
        else:
            valid = False
        if not valid:
            raise InteractionValidationError(
                "Use a nonempty answer with the question's selection shape"
            )
    return {"answers": values, **({"approved": approval} if "approved" in answer else {})}


class BridgeStore:
    """Keep messages and their replay journal in the same transaction.

    Args:
        path: Database in the persistent, owned workspace mount.
    """

    def __init__(self, path: Path, *, secrets=()):
        """Initialize the persistent journal and its transactional tables."""
        self.path = path
        self._secrets = tuple(secrets)
        path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS sessions (
                    id TEXT PRIMARY KEY, native_id TEXT, profile TEXT, imported INTEGER NOT NULL DEFAULT 0,
                    draft TEXT
                );
                CREATE TABLE IF NOT EXISTS turns (
                    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, text TEXT NOT NULL,
                    state TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
                    meaningful INTEGER NOT NULL DEFAULT 0, withdrawn INTEGER NOT NULL DEFAULT 0,
                    resume_at TEXT, fresh_session INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS messages (
                    ordinal INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL,
                    session_id TEXT NOT NULL, turn_id TEXT, payload TEXT NOT NULL,
                    UNIQUE(session_id, id)
                );
                CREATE TABLE IF NOT EXISTS events (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, payload TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS events_session ON events(session_id,seq);
                CREATE TABLE IF NOT EXISTS interactions (
                    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
                    payload TEXT NOT NULL, answer TEXT
                );
                CREATE TABLE IF NOT EXISTS branches (
                    turn_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, messages TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS outbox (
                    seq INTEGER PRIMARY KEY, session_id TEXT NOT NULL, payload TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS runtime_configuration (
                    id INTEGER PRIMARY KEY CHECK(id=1), profile_id TEXT,
                    reservation_id TEXT, reserved_until REAL
                );
                INSERT OR IGNORE INTO runtime_configuration(id) VALUES (1);
            """)
            db.execute("BEGIN IMMEDIATE")
            additions = {
                "sessions": {
                    "history_revision": "INTEGER NOT NULL DEFAULT 0",
                    "resume_at": "TEXT",
                    "fresh_session": "INTEGER NOT NULL DEFAULT 0",
                    "legacy_errors_checked": "INTEGER NOT NULL DEFAULT 0",
                },
                "turns": {
                    "resume_at": "TEXT",
                    "fresh_session": "INTEGER NOT NULL DEFAULT 0",
                    "execution_profile": "TEXT",
                    "native_id": "TEXT",
                    "sdk_error_message_ids": "TEXT NOT NULL DEFAULT '[]'",
                    "runtime_status": "TEXT",
                    "replace_message_id": "TEXT",
                    "expected_history_revision": "INTEGER",
                },
                "interactions": {
                    "state": "TEXT NOT NULL DEFAULT 'pending'",
                    "created_at": "TEXT",
                    "updated_at": "TEXT",
                    "message_id": "TEXT",
                },
                "runtime_configuration": {
                    "completed_reservation_id": "TEXT",
                    "session_id": "TEXT",
                },
            }
            for table, fields in additions.items():
                columns = {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
                for name, definition in fields.items():
                    if name not in columns:
                        db.execute(f"ALTER TABLE {table} ADD COLUMN {name} {definition}")
            db.execute(
                "UPDATE interactions SET state=CASE WHEN answer='null' THEN 'interrupted' "
                "WHEN json_extract(answer,'$.approved')=0 THEN 'denied' ELSE 'answered' END "
                "WHERE answer IS NOT NULL AND state='pending'"
            )
        path.chmod(0o600)

    @contextmanager
    def connect(self):
        """Open a bounded SQLite transaction without sharing thread connections."""
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def _event(self, db, session_id: str, event: dict) -> dict:
        payload = {
            **event,
            "session_id": session_id,
            "timestamp": event.get("timestamp") or timestamp(),
        }
        row = db.execute(
            "INSERT INTO events(session_id,payload) VALUES (?,?)",
            (session_id, json.dumps(payload)),
        )
        return {**payload, "seq": row.lastrowid}

    def _message(self, db, session_id: str, message: dict, turn_id: str | None = None) -> dict:
        existing = db.execute(
            "SELECT payload FROM messages WHERE session_id=? AND id=?",
            (session_id, message["id"]),
        ).fetchone()
        payload = {**(json.loads(existing[0]) if existing else {}), **message}
        # SQLite owns positions, including for payloads written before ordinals
        # were public. Never accept a position supplied by a normalizer.
        payload.pop("ordinal", None)
        payload.setdefault("created_at", payload.get("timestamp") or timestamp())
        if (
            payload.get("kind") == "error"
            and isinstance(payload.get("error_detail"), dict)
            and not payload["error_detail"].get("historical")
        ):
            payload["error_detail"] = {
                **payload["error_detail"],
                "occurred_at": payload["created_at"],
            }
        if turn_id:
            payload["turn_id"] = turn_id
        row = db.execute(
            "INSERT INTO messages(id,session_id,turn_id,payload) VALUES (?,?,?,?) "
            "ON CONFLICT(session_id,id) DO UPDATE SET payload=excluded.payload "
            "RETURNING ordinal",
            (message["id"], session_id, turn_id, json.dumps(payload)),
        ).fetchone()
        return {**payload, "ordinal": row["ordinal"]}

    def ensure_session(self, session_id: str, legacy: dict | None = None) -> None:
        """Import legacy history at most once, atomically with its native identity."""
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("INSERT OR IGNORE INTO sessions(id) VALUES (?)", (session_id,))
            row = db.execute("SELECT imported FROM sessions WHERE id=?", (session_id,)).fetchone()
            if legacy is not None and not row[0]:
                for message in legacy.get("messages", []):
                    self._message(db, session_id, message)
                db.execute(
                    "UPDATE sessions SET native_id=?,imported=1,draft=? WHERE id=?",
                    (
                        legacy.get("native_session_id"),
                        legacy.get("legacy_draft"),
                        session_id,
                    ),
                )

    def _public_error_payload(self, db, session_id: str, payload: dict) -> dict:
        """Sanitize a confirmed failure projection without changing stored raw data."""
        session = db.execute("SELECT profile FROM sessions WHERE id=?", (session_id,)).fetchone()
        secrets = [
            *self._secrets,
            *_profile_secrets(json.loads(session[0] or "{}") if session else {}),
        ]
        if payload.get("turn_id"):
            turn = db.execute(
                "SELECT execution_profile FROM turns WHERE session_id=? AND id=?",
                (session_id, payload["turn_id"]),
            ).fetchone()
            if turn:
                secrets.extend(_profile_secrets(json.loads(turn[0] or "{}")))
        identity = {
            "id",
            "native_message_id",
            "turn_id",
            "parent_tool_use_id",
            "session_id",
            "role",
            "kind",
            "type",
            "state",
            "created_at",
            "timestamp",
            "occurred_at",
            "code",
            "source",
            "error_message_ids",
        }

        def sanitize(value, path=()):
            if isinstance(value, str):
                structural = len(path) == 1 and path[0] in identity
                metadata = (
                    len(path) == 2
                    and path[0] == "error_detail"
                    and path[1] in {"occurred_at", "code", "source"}
                )
                return value if structural or metadata else redact_error_text(value, secrets)
            if isinstance(value, dict):
                return {name: sanitize(child, (*path, name)) for name, child in value.items()}
            if isinstance(value, list):
                return [sanitize(child, path) for child in value]
            return value

        return sanitize(payload)

    def _public_message(self, db, session_id: str, message: dict) -> dict:
        """Apply credential projection only to metadata-confirmed assistant errors."""

        def confirmed(body):
            return (
                body.get("role") == "assistant"
                and body.get("kind")
                not in {
                    "tool",
                    "tool_use",
                    "tool_result",
                    "thinking",
                    "agent",
                }
                and (
                    body.get("kind") == "error"
                    or isinstance(body.get("error_detail"), dict)
                    or isinstance(body.get("error"), str)
                    and bool(body["error"])
                    or body.get("isApiErrorMessage") is True
                    or body.get("is_api_error_message") is True
                )
            )

        if not confirmed(message):
            current = db.execute(
                "SELECT payload FROM messages WHERE session_id=? AND id=?",
                (session_id, message.get("id")),
            ).fetchone()
            current = json.loads(current[0]) if current else {}
            if not confirmed(current):
                return message
            message = {
                **message,
                **{
                    key: current[key]
                    for key in (
                        "kind",
                        "error_detail",
                        "error",
                        "isApiErrorMessage",
                        "is_api_error_message",
                    )
                    if key in current
                },
            }
        return self._public_error_payload(db, session_id, message)

    def enrich_legacy_errors(self, session_id: str, annotations) -> None:
        """Apply verified imported-only annotations once without rewriting history.

        Args:
            session_id: Previously imported application conversation.
            annotations: Reader accepting native ID and imported message payloads.
                None means unreliable evidence and never marks a successful scan.
                A reliable list, including [], completes the durable scan guard.
        """
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            session = db.execute("SELECT * FROM sessions WHERE id=?", (session_id,)).fetchone()
            if session is None or not session["imported"] or session["legacy_errors_checked"]:
                return
            rows = db.execute(
                "SELECT id,payload FROM messages WHERE session_id=? AND turn_id IS NULL",
                (session_id,),
            ).fetchall()
            candidates = {
                row["id"]: json.loads(row["payload"])
                for row in rows
                if json.loads(row["payload"]).get("role") == "assistant"
                and json.loads(row["payload"]).get("turn_id") is None
            }
            try:
                updates = (
                    annotations(session["native_id"], list(candidates.values()))
                    if candidates
                    else []
                )
            except Exception:
                # Unavailable or unreliable evidence never authorizes rewriting
                # history. The server bounds attempts per process/native id.
                updates = None
            if updates is None:
                return
            for update in updates or []:
                original = candidates.get(update.get("id"))
                if (
                    not original
                    or not original.get("native_message_id")
                    or original["native_message_id"] != update.get("native_message_id")
                ):
                    continue
                detail = update.get("error_detail")
                if (
                    update.get("kind") != "error"
                    or not isinstance(detail, dict)
                    or detail.get("historical") is not True
                ):
                    continue
                enriched = {**original, "kind": "error", "error_detail": detail}
                for key in ("error", "isApiErrorMessage", "is_api_error_message"):
                    if key in update:
                        enriched[key] = update[key]
                db.execute(
                    "UPDATE messages SET payload=? WHERE session_id=? AND id=? AND turn_id IS NULL",
                    (json.dumps(enriched), session_id, update["id"]),
                )
            db.execute("UPDATE sessions SET legacy_errors_checked=1 WHERE id=?", (session_id,))

    def reserve_configuration(self, reservation_id: str) -> None:
        """Exclude accepted turns while the backend prepares the shared adapter."""
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute(
                "SELECT 1 FROM turns WHERE state IN ('accepted','running','cancelling')"
            ).fetchone():
                raise BusyConversationError("A turn is already running in this workspace")
            current = db.execute("SELECT * FROM runtime_configuration WHERE id=1").fetchone()
            now = time.time()
            if current["reservation_id"] and current["reserved_until"] > now:
                raise ConfigurationInProgressError(current["reservation_id"])
            # Invalidate the old adapter binding before any external mutation.
            # A failed or expired setup cannot make a cached profile runnable.
            db.execute(
                "UPDATE runtime_configuration SET profile_id=NULL,session_id=NULL,"
                "completed_reservation_id=NULL,reservation_id=?,reserved_until=? WHERE id=1",
                (reservation_id, now + CONFIGURATION_LEASE_SECONDS),
            )

    def reserve_layout(self, reservation_id: str, expected_profile_id: str) -> dict:
        """Lease the verified model for tool-free layout without changing its binding.

        Args:
            reservation_id: Unique layout execution owner.
            expected_profile_id: Backend-validated current model fingerprint.

        Returns:
            A private copy of the currently committed native profile.
        """
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute(
                "SELECT 1 FROM turns WHERE state IN ('accepted','running','cancelling')"
            ).fetchone():
                raise BusyConversationError(
                    "A research turn is running; finish or stop it before typesetting"
                )
            current = db.execute("SELECT * FROM runtime_configuration WHERE id=1").fetchone()
            now = time.time()
            if current["reservation_id"] and current["reserved_until"] > now:
                raise ConfigurationInProgressError(current["reservation_id"])
            if current["profile_id"] != expected_profile_id or not current["session_id"]:
                raise ValueError(
                    "Model configuration changed; prepare the workspace before typesetting"
                )
            row = db.execute(
                "SELECT profile FROM sessions WHERE id=?", (current["session_id"],)
            ).fetchone()
            profile = json.loads(row["profile"] or "null") if row else None
            if not profile or profile.get("configurationId") != expected_profile_id:
                raise ValueError("The configured model profile is unavailable")
            db.execute(
                "UPDATE runtime_configuration SET reservation_id=?,reserved_until=? WHERE id=1",
                (reservation_id, now + CONFIGURATION_LEASE_SECONDS),
            )
            return profile

    def renew_configuration(self, reservation_id: str) -> bool:
        """Extend only a still-owned, unexpired adapter preparation lease."""
        now = time.time()
        with self.connect() as db:
            result = db.execute(
                "UPDATE runtime_configuration SET reserved_until=? WHERE id=1 AND reservation_id=? AND reserved_until>?",
                (now + CONFIGURATION_LEASE_SECONDS, reservation_id, now),
            )
            return bool(result.rowcount)

    def release_configuration(self, reservation_id: str, *, completed: bool = True) -> None:
        """Record successful live setup or invalidate an unsuccessful owner's binding."""
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            current = db.execute("SELECT * FROM runtime_configuration WHERE id=1").fetchone()
            if current["reservation_id"] != reservation_id:
                return
            ready = bool(
                completed
                and current["reserved_until"] > time.time()
                and current["profile_id"] is not None
            )
            db.execute(
                "UPDATE runtime_configuration SET reservation_id=NULL,reserved_until=NULL,"
                "completed_reservation_id=?,profile_id=?,session_id=? WHERE id=1",
                (
                    reservation_id if ready else None,
                    current["profile_id"] if ready else None,
                    current["session_id"] if ready else None,
                ),
            )

    def configure(
        self, session_id: str, profile: dict, *, reservation_id: str | None = None
    ) -> None:
        """Store the next-turn profile without mutating the executor's active copy."""
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            current = db.execute("SELECT * FROM runtime_configuration WHERE id=1").fetchone()
            if reservation_id is not None:
                if (
                    current["reservation_id"] != reservation_id
                    or current["reserved_until"] <= time.time()
                ):
                    raise ValueError(
                        "Workspace configuration reservation expired; reopen the conversation"
                    )
            elif current["reservation_id"]:
                raise ConfigurationInProgressError(current["reservation_id"])
            db.execute(
                "UPDATE sessions SET profile=? WHERE id=?",
                (json.dumps(profile), session_id),
            )
            db.execute(
                "UPDATE runtime_configuration SET profile_id=?,session_id=?,"
                "completed_reservation_id=NULL WHERE id=1",
                (profile.get("configurationId"), session_id),
            )

    def session(self, session_id: str) -> dict:
        """Read private SDK configuration; never return this to a browser."""
        with self.connect() as db:
            row = db.execute("SELECT * FROM sessions WHERE id=?", (session_id,)).fetchone()
            if row is None:
                raise KeyError(session_id)
            return {**dict(row), "profile": json.loads(row["profile"] or "null")}

    def accept(
        self,
        session_id: str,
        turn_id: str,
        text: str,
        replace_message_id: str | None = None,
        *,
        expected_profile_id: str | None = None,
        expected_history_revision: int | None = None,
        layout_source_version_id: UUID | None = None,
    ) -> tuple[dict, bool]:
        """Deduplicate a request before claiming the workspace and acknowledging it."""
        ensure_plain_chat_text(text)
        layout_source = (
            str(layout_source_version_id) if layout_source_version_id is not None else None
        )
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            prior = db.execute("SELECT * FROM turns WHERE id=?", (turn_id,)).fetchone()
            if prior is not None:
                accepted_profile = json.loads(prior["execution_profile"] or "null") or {}
                if (
                    prior["session_id"] != session_id
                    or prior["text"] != text
                    or prior["replace_message_id"] != replace_message_id
                    or prior["expected_history_revision"] != expected_history_revision
                    or accepted_profile.get("layoutSourceVersionId") != layout_source
                ):
                    raise ValueError("Turn ID was already used for a different request")
                return dict(prior), False
            session = db.execute("SELECT * FROM sessions WHERE id=?", (session_id,)).fetchone()
            if session is None:
                raise KeyError(session_id)
            if expected_history_revision is not None and (
                type(expected_history_revision) is not int or expected_history_revision < 0
            ):
                raise ValueError("Expected history revision must be a nonnegative integer")
            if (
                replace_message_id
                and expected_history_revision is not None
                and expected_history_revision != session["history_revision"]
            ):
                raise HistoryRevisionMismatchError(
                    "Conversation history changed; refresh before editing"
                )
            profile = json.loads(session["profile"] or "null")
            # Only this command can narrow the freshly decoded execution copy.
            if layout_source is not None:
                if not profile:
                    raise ValueError("Configure the workspace model before requesting layout")
                profile["layoutSourceVersionId"] = layout_source
            elif profile:
                profile.pop("layoutSourceVersionId", None)
            configuration = db.execute("SELECT * FROM runtime_configuration WHERE id=1").fetchone()
            if configuration["reservation_id"]:
                raise ConfigurationInProgressError(configuration["reservation_id"])
            if expected_profile_id is not None and (
                not profile
                or profile.get("configurationId") != expected_profile_id
                or configuration["profile_id"] != expected_profile_id
            ):
                raise ValueError(
                    "Workspace model settings changed. Reopen the conversation to apply "
                    "the current configuration, then retry your message."
                )
            if db.execute(
                "SELECT 1 FROM turns WHERE state IN ('accepted','running','cancelling')"
            ).fetchone():
                raise BusyConversationError("A turn is already running in this workspace")
            resume_at, fresh_session = session["resume_at"], bool(session["fresh_session"])
            if replace_message_id:
                target = db.execute(
                    "SELECT ordinal,payload FROM messages WHERE session_id=? AND id=?",
                    (session_id, replace_message_id),
                ).fetchone()
                if target is None or json.loads(target["payload"]).get("role") != "user":
                    raise ValueError("The original user message is no longer available")
                start = target["ordinal"]
                native_message_id = json.loads(target["payload"]).get("native_message_id")
                if native_message_id:
                    start = db.execute(
                        "SELECT MIN(ordinal) FROM messages WHERE session_id=? "
                        "AND json_extract(payload,'$.native_message_id')=?",
                        (session_id, native_message_id),
                    ).fetchone()[0]
                prior = db.execute(
                    "SELECT payload FROM messages WHERE session_id=? AND ordinal<? ORDER BY ordinal DESC",
                    (session_id, start),
                ).fetchall()
                resume_at = None
                for row in prior:
                    body = json.loads(row["payload"])
                    if body.get("native_message_id"):
                        resume_at = body["native_message_id"]
                        break
                if prior and not resume_at:
                    raise ValueError(
                        "This history has no native resume anchor; send a follow-up message instead"
                    )
                fresh_session = not prior
                archived = db.execute(
                    "SELECT payload FROM messages WHERE session_id=? AND ordinal>=? ORDER BY ordinal",
                    (session_id, start),
                ).fetchall()
                db.execute(
                    "INSERT INTO branches(turn_id,session_id,messages) VALUES (?,?,?)",
                    (
                        turn_id,
                        session_id,
                        json.dumps([json.loads(row[0]) for row in archived]),
                    ),
                )
                db.execute(
                    "DELETE FROM messages WHERE session_id=? AND ordinal>=?",
                    (session_id, start),
                )
                db.execute(
                    "UPDATE sessions SET resume_at=?,fresh_session=?,"
                    "history_revision=history_revision+1 WHERE id=?",
                    (resume_at, int(fresh_session), session_id),
                )
                revision = db.execute(
                    "SELECT history_revision FROM sessions WHERE id=?", (session_id,)
                ).fetchone()[0]
                self._event(
                    db,
                    session_id,
                    {
                        "type": "history_reset",
                        "turn_id": turn_id,
                        "history_revision": revision,
                    },
                )
            when = timestamp()
            db.execute(
                "INSERT INTO turns(id,session_id,text,state,started_at,resume_at,fresh_session,"
                "execution_profile,native_id,replace_message_id,expected_history_revision) "
                "VALUES (?,?,?,'accepted',?,?,?,?,?,?,?)",
                (
                    turn_id,
                    session_id,
                    text,
                    when,
                    resume_at,
                    int(fresh_session),
                    json.dumps(profile),
                    session["native_id"],
                    replace_message_id,
                    expected_history_revision,
                ),
            )
            db.execute("UPDATE sessions SET draft=NULL WHERE id=?", (session_id,))
            message = self._message(
                db,
                session_id,
                {"id": turn_id, "role": "user", "content": text, "created_at": when},
                turn_id,
            )
            self._event(
                db,
                session_id,
                {
                    "type": "message",
                    "turn_id": turn_id,
                    "message": message,
                    "ordinal": message["ordinal"],
                },
            )
            self._event(
                db,
                session_id,
                {"type": "turn_started", "turn_id": turn_id, "state": "accepted"},
            )
            return {
                "id": turn_id,
                "session_id": session_id,
                "state": "accepted",
                "started_at": when,
            }, True

    def turn(self, turn_id: str) -> dict | None:
        """Read one accepted turn including its cancellation state."""
        with self.connect() as db:
            row = db.execute("SELECT * FROM turns WHERE id=?", (turn_id,)).fetchone()
            return (
                {
                    **dict(row),
                    "execution_profile": json.loads(row["execution_profile"] or "null"),
                }
                if row
                else None
            )

    def append(self, session_id: str, turn_id: str, event: dict) -> dict | None:
        """Apply a normalized SDK event and journal it in one commit."""
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            turn = db.execute(
                "SELECT * FROM turns WHERE id=? AND session_id=?", (turn_id, session_id)
            ).fetchone()
            if turn is None or turn["state"] not in {
                "accepted",
                "running",
                "cancelling",
            }:
                return None
            kind = event["type"]
            if kind == "runtime_status":
                if turn["state"] not in {"accepted", "running"}:
                    return None
                incoming = event.get("runtime_status")
                if (
                    not isinstance(incoming, dict)
                    or not isinstance(incoming.get("phase"), str)
                    or incoming.get("phase") not in _RUNTIME_PHASES
                    or not isinstance(incoming.get("source"), str)
                    or incoming.get("source") not in {"runtime", "sdk"}
                    or incoming.get("turn_id") is not None
                    and incoming.get("turn_id") != turn_id
                ):
                    return None
                detail = {
                    "turn_id": turn_id,
                    "phase": incoming["phase"],
                    "source": incoming["source"],
                }
                for field, lower, upper in (
                    ("retry_attempt", 1, 2**53 - 1),
                    ("max_retries", 0, 2**53 - 1),
                    ("http_status", 100, 599),
                ):
                    value = incoming.get(field)
                    if type(value) is int and value >= lower and (upper is None or value <= upper):
                        detail[field] = value
                delay = incoming.get("retry_delay_ms")
                if type(delay) in {int, float} and delay >= 0:
                    try:
                        if math.isfinite(delay):
                            detail["retry_delay_ms"] = delay
                    except OverflowError:
                        pass
                if isinstance(incoming.get("tool_name"), str) and incoming["tool_name"]:
                    detail["tool_name"] = redact_error_text(
                        incoming["tool_name"],
                        (
                            *self._secrets,
                            *_profile_secrets(json.loads(turn["execution_profile"] or "{}")),
                        ),
                    )
                previous = json.loads(turn["runtime_status"] or "null")
                if (
                    previous
                    and {key: value for key, value in previous.items() if key != "updated_at"}
                    == detail
                ):
                    return None
                when = timestamp()
                detail["updated_at"] = when
                db.execute(
                    "UPDATE turns SET runtime_status=? WHERE id=?", (json.dumps(detail), turn_id)
                )
                return self._event(
                    db,
                    session_id,
                    {
                        "type": "runtime_status",
                        "turn_id": turn_id,
                        "runtime_status": detail,
                        "timestamp": when,
                    },
                )
            if kind == "sdk_error":
                ids = list(
                    dict.fromkeys(
                        [
                            *json.loads(turn["sdk_error_message_ids"]),
                            *[
                                value
                                for value in event.get("message_ids", [])
                                if isinstance(value, str)
                            ],
                        ]
                    )
                )
                db.execute(
                    "UPDATE turns SET sdk_error_message_ids=? WHERE id=?",
                    (json.dumps(ids), turn_id),
                )
                return None
            if kind == "native_session":
                db.execute(
                    "UPDATE sessions SET native_id=? WHERE id=?",
                    (event["session_id"], session_id),
                )
                # Init for the old native session is not proof of a fork.
                # Keep the durable intent until the SDK announces a distinct
                # identity, even if cancellation is already draining it.
                if event["session_id"] != turn["native_id"]:
                    db.execute(
                        "UPDATE sessions SET resume_at=NULL,fresh_session=0 WHERE id=?",
                        (session_id,),
                    )
                return None
            if turn["state"] == "cancelling":
                return None
            message = None
            if kind in {"text_delta", "thinking_delta"}:
                message_id = event["message_id"]
                previous = db.execute(
                    "SELECT payload FROM messages WHERE session_id=? AND id=?",
                    (session_id, message_id),
                ).fetchone()
                body = (
                    json.loads(previous[0])
                    if previous
                    else {
                        "id": message_id,
                        "role": "assistant",
                        "content": "",
                        "kind": "thinking" if kind == "thinking_delta" else "text",
                    }
                )
                body["content"] += event.get("text", "")
                if kind == "thinking_delta" and event.get("status") == "running":
                    body["status"] = "running"
                for field in ("parent_tool_use_id", "agent_id"):
                    if field in event:
                        body[field] = event[field]
                message = self._message(db, session_id, body, turn_id)
            elif kind == "message":
                message = self._message(db, session_id, event["message"], turn_id)
                event = {**event, "message": message}
            elif kind == "user_anchor":
                message = self._message(
                    db,
                    session_id,
                    {"id": turn_id, "native_message_id": event["native_message_id"]},
                    turn_id,
                )
            elif kind == "agent_status" and event.get("task_id"):
                body = {
                    "id": f"agent:{event['task_id']}",
                    "role": "assistant",
                    "kind": "agent",
                    "status": event.get("status", "running"),
                    "task_id": event["task_id"],
                }
                if "description" in event:
                    body["content"] = event["description"]
                for field in ("task_type", "tool_use_id", "parent_tool_use_id", "agent_id"):
                    if field in event:
                        body[field] = event[field]
                message = self._message(
                    db,
                    session_id,
                    body,
                    turn_id,
                )
            elif kind in {"tool_start", "tool_end"}:
                key = event.get("tool_use_id") or event.get("id")
                if key:
                    existing = db.execute(
                        "SELECT turn_id,payload FROM messages WHERE session_id=? AND id=?",
                        (session_id, key),
                    ).fetchone()
                    if existing and existing["turn_id"] != turn_id:
                        return None
                    body = {
                        "id": key,
                        "role": "assistant",
                        "kind": "tool",
                        "tool_use_id": key,
                        "status": (
                            "running" if kind == "tool_start" else event.get("status", "completed")
                        ),
                    }
                    for field in ("tool_name", "parent_tool_use_id", "agent_id", "task_type"):
                        if field in event:
                            body[field] = event[field]
                    if "input" in event:
                        body["input"] = event["input"]
                    if "content" in event:
                        body["content"] = event["content"]
                    if kind == "tool_start" and existing:
                        previous = json.loads(existing["payload"])
                        body["status"] = previous.get("status", "running")
                        if "input" in previous:
                            body["input"] = previous["input"]
                    body = self._interaction_attribution(db, session_id, turn_id, body)
                    message = self._message(db, session_id, body, turn_id)
                    if kind == "tool_start" and existing:
                        event = {"type": "message", "message": message}
            meaningful = (
                kind in {"tool_start", "tool_end", "agent_status", "interaction"}
                or (kind in {"text_delta", "thinking_delta"} and bool(event.get("text")))
                or (kind == "message" and bool(event.get("message", {}).get("content")))
            )
            db.execute(
                "UPDATE turns SET state='running',meaningful=MAX(meaningful,?) WHERE id=?",
                (int(meaningful), turn_id),
            )
            return self._event(
                db,
                session_id,
                {
                    **event,
                    "turn_id": turn_id,
                    **({"ordinal": message["ordinal"]} if message else {}),
                },
            )

    def cancel(self, session_id: str, turn_id: str) -> bool:
        """Cancel only the exact active turn requested by an authorized caller."""
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "UPDATE turns SET state='cancelling',runtime_status=NULL "
                "WHERE id=? AND session_id=? AND state IN ('accepted','running')",
                (turn_id, session_id),
            )
            if row.rowcount:
                self._close_interactions(db, session_id, turn_id, "cancelled")
                self._event(db, session_id, {"type": "turn_cancelling", "turn_id": turn_id})
            return bool(row.rowcount)

    def finish(
        self,
        session_id: str,
        turn_id: str,
        *,
        error: str | None = None,
        error_detail: dict | None = None,
        error_message_ids=(),
    ) -> dict:
        """Settle a turn once; intentional cancellation wins a racing SDK error."""
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT * FROM turns WHERE id=? AND session_id=?", (turn_id, session_id)
            ).fetchone()
            if row is None:
                raise KeyError(turn_id)
            if row["state"] not in {"accepted", "running", "cancelling"}:
                settled = db.execute(
                    "SELECT seq,payload FROM events WHERE session_id=? "
                    "AND json_extract(payload,'$.type')='turn_finished' "
                    "AND json_extract(payload,'$.turn_id')=? ORDER BY seq DESC LIMIT 1",
                    (session_id, turn_id),
                ).fetchone()
                if settled:
                    return {**json.loads(settled["payload"]), "seq": settled["seq"]}
                return {
                    "type": "turn_finished",
                    "turn_id": turn_id,
                    "state": row["state"],
                    "withdrawn": bool(row["withdrawn"]),
                }
            cancelled = row["state"] == "cancelling"
            withdrawn = cancelled and not row["meaningful"]
            failed = bool(error) or error_detail is not None
            state = "cancelled" if cancelled else "failed" if failed else "completed"
            error_ids = list(
                dict.fromkeys([*json.loads(row["sdk_error_message_ids"]), *error_message_ids])
            )
            for message_id in error_ids:
                if message_id != f"{turn_id}:error":
                    db.execute(
                        "DELETE FROM messages WHERE session_id=? AND turn_id=? AND id=?",
                        (session_id, turn_id, message_id),
                    )
            db.execute(
                "UPDATE turns SET state=?,finished_at=?,withdrawn=?,runtime_status=NULL WHERE id=?",
                (state, timestamp(), int(withdrawn), turn_id),
            )
            self._close_interactions(
                db, session_id, turn_id, "cancelled" if cancelled else "interrupted"
            )
            for message in db.execute(
                "SELECT id,payload FROM messages WHERE session_id=? AND turn_id=?",
                (session_id, turn_id),
            ).fetchall():
                body = json.loads(message["payload"])
                if body.get("status") == "running":
                    self._message(
                        db,
                        session_id,
                        {
                            **body,
                            "status": (
                                "interrupted" if cancelled else "failed" if failed else "completed"
                            ),
                        },
                        turn_id,
                    )
            if withdrawn:
                db.execute(
                    "DELETE FROM messages WHERE session_id=? AND turn_id=?",
                    (session_id, turn_id),
                )
            payload = {
                "type": "turn_finished",
                "turn_id": turn_id,
                "state": state,
                "withdrawn": withdrawn,
            }
            if withdrawn:
                payload["withdrawn_text"] = row["text"]
            if error_ids:
                payload["error_message_ids"] = error_ids
            if failed and not cancelled:
                secrets = (
                    *self._secrets,
                    *_profile_secrets(json.loads(row["execution_profile"] or "{}")),
                )
                when = timestamp()
                detail = (
                    {
                        **error_detail,
                        "technical_detail": redact_error_text(
                            error_detail.get("technical_detail", error or ""), secrets
                        ),
                        "occurred_at": when,
                        "historical": False,
                    }
                    if error_detail is not None
                    else make_error_detail(
                        error or "", source="runtime", occurred_at=when, secrets=secrets
                    )
                )
                if detail.get("sdk_error"):
                    detail["sdk_error"] = redact_error_text(detail["sdk_error"], secrets)
                payload["error"] = detail["technical_detail"] or "Agent execution failed"
                payload["error_detail"] = detail
                message = self._message(
                    db,
                    session_id,
                    {
                        "id": f"{turn_id}:error",
                        "role": "assistant",
                        "kind": "error",
                        "content": payload["error"],
                        "created_at": when,
                        "error_detail": detail,
                        **({"error_message_ids": error_ids} if error_ids else {}),
                    },
                    turn_id,
                )
                self._event(
                    db,
                    session_id,
                    {
                        "type": "message",
                        "turn_id": turn_id,
                        "message": message,
                        "ordinal": message["ordinal"],
                    },
                )
            event = self._event(db, session_id, payload)
            db.execute(
                "INSERT INTO outbox(seq,session_id,payload) VALUES (?,?,?)",
                (event["seq"], session_id, json.dumps(event)),
            )
            return event

    def pending_notifications(self) -> list[dict]:
        """Retry committed lifecycle notifications after a backend or service restart."""
        with self.connect() as db:
            return [
                json.loads(row[0])
                for row in db.execute("SELECT payload FROM outbox ORDER BY seq LIMIT 20")
            ]

    def acknowledge_notification(self, seq: int) -> None:
        """Retire only a terminal event acknowledged by the domain backend."""
        with self.connect() as db:
            db.execute("DELETE FROM outbox WHERE seq=?", (seq,))

    def retain_turn(self, turn_id: str) -> None:
        """Keep a cancelled prompt when its native transcript cannot be verified."""
        with self.connect() as db:
            db.execute("UPDATE turns SET meaningful=1 WHERE id=?", (turn_id,))

    def recover(self) -> None:
        """Make interrupted executions terminal after restart, retaining partial work."""
        with self.connect() as db:
            db.execute(
                "UPDATE runtime_configuration SET profile_id=NULL,reservation_id=NULL,reserved_until=NULL,"
                "completed_reservation_id=NULL,session_id=NULL "
                "WHERE reservation_id IS NOT NULL"
            )
            rows = db.execute(
                "SELECT id,session_id,state FROM turns WHERE state IN ('accepted','running','cancelling')"
            ).fetchall()
        for row in rows:
            # A restart cannot prove that the native cancelled prompt was
            # removed. Retain it rather than hiding context the SDK still sees.
            if row["state"] == "cancelling":
                self.retain_turn(row["id"])
            self.finish(
                row["session_id"],
                row["id"],
                error="The agent runtime restarted. Saved work is retained; send a message to continue.",
            )

    def _interaction_view(self, row) -> dict:
        """Project a persisted request and outcome without creating a new SDK prompt."""
        return {
            **json.loads(row["payload"]),
            "id": row["id"],
            "turn_id": row["turn_id"],
            "state": row["state"],
            "answer": json.loads(row["answer"]) if row["answer"] else None,
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def _interaction_message(self, db, row) -> dict:
        """Keep a question at its existing tool ordinal and publish its full outcome."""
        interaction = self._interaction_view(row)
        identity = row["message_id"]
        existing = db.execute(
            "SELECT turn_id,payload FROM messages WHERE session_id=? AND id=?",
            (row["session_id"], identity),
        ).fetchone()
        if existing and existing["turn_id"] != row["turn_id"]:
            raise InteractionValidationError("The interaction belongs to another tool turn")
        previous = json.loads(existing["payload"]) if existing else {}
        body = {
            "id": identity,
            "role": "assistant",
            "kind": "tool",
            "tool_name": interaction.get("tool_name", "unknown"),
            "input": interaction.get("input", {}),
            "status": previous.get("status", "running"),
            "interaction": interaction,
        }
        for key in ("tool_use_id", "parent_tool_use_id", "agent_id"):
            if key in interaction:
                body[key] = interaction[key]
        if row["state"] == "denied":
            body["status"] = "denied"
        elif row["state"] in {"cancelled", "interrupted"}:
            body["status"] = "interrupted"
        message = self._message(db, row["session_id"], body, row["turn_id"])
        self._event(
            db,
            row["session_id"],
            {
                "type": "message",
                "turn_id": row["turn_id"],
                "message": message,
                "ordinal": message["ordinal"],
            },
        )
        return interaction

    def _close_interactions(self, db, session_id: str, turn_id: str, state: str) -> None:
        """Close every pending callback in the same transaction as its owning turn."""
        rows = db.execute(
            "SELECT * FROM interactions WHERE session_id=? AND turn_id=? AND answer IS NULL",
            (session_id, turn_id),
        ).fetchall()
        for row in rows:
            payload = json.loads(row["payload"])
            identity = row["message_id"] or payload.get("tool_use_id") or f"interaction:{row['id']}"
            db.execute(
                "UPDATE interactions SET answer='null',state=?,updated_at=?,message_id=? WHERE id=?",
                (state, timestamp(), identity, row["id"]),
            )
            current = db.execute("SELECT * FROM interactions WHERE id=?", (row["id"],)).fetchone()
            self._interaction_message(db, current)

    def _interaction_attribution(self, db, session_id: str, turn_id: str, body: dict) -> dict:
        """Enrich the nested card only from metadata on its actual same-turn tool row."""
        rows = db.execute(
            "SELECT * FROM interactions WHERE session_id=? AND turn_id=? AND message_id=?",
            (session_id, turn_id, body["id"]),
        ).fetchall()
        for row in rows:
            payload = json.loads(row["payload"])
            for key in ("parent_tool_use_id", "agent_id"):
                if key in body:
                    payload[key] = body[key]
            db.execute(
                "UPDATE interactions SET payload=? WHERE id=?", (json.dumps(payload), row["id"])
            )
            body["interaction"] = self._interaction_view(
                {**dict(row), "payload": json.dumps(payload)}
            )
        return body

    def interaction(
        self, session_id: str, turn_id: str, interaction_id: str, payload: dict
    ) -> bool:
        """Publish a question and its event only while its owning turn is live."""
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            turn = db.execute(
                "SELECT 1 FROM turns WHERE id=? AND session_id=? AND state IN ('accepted','running')",
                (turn_id, session_id),
            ).fetchone()
            if turn is None:
                return False
            payload = dict(payload)
            identity = payload.get("tool_use_id") or f"interaction:{interaction_id}"
            tool = db.execute(
                "SELECT turn_id,payload FROM messages WHERE session_id=? AND id=?",
                (session_id, identity),
            ).fetchone()
            if tool:
                if tool["turn_id"] != turn_id:
                    raise InteractionValidationError("The interaction belongs to another tool turn")
                for key, value in json.loads(tool["payload"]).items():
                    if key in {"parent_tool_use_id", "agent_id"}:
                        payload[key] = value
            when = timestamp()
            db.execute(
                "INSERT INTO interactions(id,session_id,turn_id,payload,state,created_at,updated_at,message_id) "
                "VALUES (?,?,?,?,'pending',?,?,?)",
                (interaction_id, session_id, turn_id, json.dumps(payload), when, when, identity),
            )
            db.execute("UPDATE turns SET state='running',meaningful=1 WHERE id=?", (turn_id,))
            row = db.execute("SELECT * FROM interactions WHERE id=?", (interaction_id,)).fetchone()
            interaction = self._interaction_message(db, row)
            self._event(
                db,
                session_id,
                {
                    "type": "interaction",
                    "turn_id": turn_id,
                    "interaction": interaction,
                },
            )
            return True

    def answer(self, session_id: str, interaction_id: str, answer: dict) -> bool:
        """Accept exactly one answer for a pending interaction in its own session."""
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT interactions.* FROM interactions JOIN turns ON turns.id=interactions.turn_id "
                "AND turns.session_id=interactions.session_id WHERE interactions.id=? "
                "AND interactions.session_id=? AND answer IS NULL AND turns.state IN ('accepted','running')",
                (interaction_id, session_id),
            ).fetchone()
            if row is None:
                return False
            answer = _validated_interaction_answer(json.loads(row["payload"]), answer)
            state = "denied" if answer.get("approved") is False else "answered"
            payload = json.loads(row["payload"])
            identity = (
                row["message_id"] or payload.get("tool_use_id") or f"interaction:{interaction_id}"
            )
            db.execute(
                "UPDATE interactions SET answer=?,state=?,updated_at=?,message_id=? WHERE id=?",
                (json.dumps(answer), state, timestamp(), identity, interaction_id),
            )
            current = db.execute(
                "SELECT * FROM interactions WHERE id=?", (interaction_id,)
            ).fetchone()
            interaction = self._interaction_message(db, current)
            self._event(
                db,
                session_id,
                {
                    "type": "interaction_answered",
                    "turn_id": row["turn_id"],
                    "interaction_id": interaction_id,
                    "interaction": interaction,
                },
            )
            return True

    def answer_for_sdk(self, session_id: str, interaction_id: str) -> dict | None:
        """Translate retained multiple selections to the pinned SDK's string answers."""
        with self.connect() as db:
            row = db.execute(
                "SELECT answer FROM interactions WHERE id=? AND session_id=?",
                (interaction_id, session_id),
            ).fetchone()
        answer = json.loads(row["answer"]) if row and row["answer"] else None
        if isinstance(answer, dict) and "answers" in answer:
            return {
                **answer,
                "answers": {
                    key: ", ".join(value) if isinstance(value, list) else value
                    for key, value in answer["answers"].items()
                },
            }
        return answer

    def approval_evidence(self, session_id: str, tool_name: str) -> dict:
        """Read durable active-turn permissions independently of message paging."""
        with self.connect() as db:
            db.execute("BEGIN")
            active = db.execute(
                "SELECT id,state FROM turns WHERE session_id=? "
                "AND state IN ('accepted','running','cancelling')",
                (session_id,),
            ).fetchone()
            if active is None:
                return {"active_turn": None, "messages": []}
            rows = db.execute(
                "SELECT * FROM interactions WHERE session_id=? AND turn_id=? "
                "AND state='answered' AND answer IS NOT NULL ORDER BY created_at,id",
                (session_id, active["id"]),
            ).fetchall()
            interactions = [self._interaction_view(row) for row in rows]
            return {
                "active_turn": dict(active),
                "messages": [
                    {"interaction": interaction}
                    for interaction in interactions
                    if interaction.get("tool_name") == tool_name
                ],
            }

    def snapshot(
        self,
        session_id: str,
        *,
        before: int | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> dict:
        """Return a consistent history page and replay cursor without private settings."""
        with self.connect() as db:
            db.execute("BEGIN")
            rows = db.execute(
                "SELECT ordinal,payload FROM messages WHERE session_id=? "
                "AND (? IS NULL OR ordinal<?) ORDER BY ordinal DESC LIMIT ? OFFSET ?",
                (session_id, before, before, limit + 1, offset),
            ).fetchall()
            has_more = len(rows) > limit
            page = rows[:limit]
            active = db.execute(
                "SELECT id AS turn_id,state,started_at FROM turns "
                "WHERE session_id=? AND state IN ('accepted','running','cancelling')",
                (session_id,),
            ).fetchone()
            progress = (
                db.execute(
                    "SELECT runtime_status FROM turns WHERE id=?", (active["turn_id"],)
                ).fetchone()
                if active and active["state"] in {"accepted", "running"}
                else None
            )
            workspace_active = db.execute(
                "SELECT id AS turn_id,session_id,state FROM turns "
                "WHERE state IN ('accepted','running','cancelling')"
            ).fetchone()
            pending = db.execute(
                "SELECT interactions.* FROM interactions "
                "JOIN turns ON turns.id=interactions.turn_id AND turns.session_id=interactions.session_id "
                "WHERE interactions.session_id=? AND answer IS NULL AND turns.state IN ('accepted','running')",
                (session_id,),
            ).fetchall()
            session = db.execute(
                "SELECT draft,history_revision,profile FROM sessions WHERE id=?", (session_id,)
            ).fetchone()
            configuration = dict(
                db.execute("SELECT * FROM runtime_configuration WHERE id=1").fetchone()
            )
            configuration.pop("id")
            configuration["session_profile_id"] = (
                (json.loads(session["profile"] or "null") or {}).get("configurationId")
                if session
                else None
            )
            cursor = db.execute(
                "SELECT COALESCE(MAX(seq),0) FROM events WHERE session_id=?",
                (session_id,),
            ).fetchone()[0]
            return {
                "session_id": session_id,
                "legacy_draft": session["draft"] if session else None,
                "history_revision": session["history_revision"] if session else 0,
                "messages": [
                    {
                        **self._public_message(db, session_id, json.loads(row["payload"])),
                        "ordinal": row["ordinal"],
                    }
                    for row in reversed(page)
                ],
                "active_turn": dict(active) if active else None,
                "runtime_status": json.loads(progress[0]) if progress and progress[0] else None,
                "workspace_active_turn": (dict(workspace_active) if workspace_active else None),
                "runtime_configuration": configuration,
                "interactions": [self._interaction_view(row) for row in pending],
                "cursor": cursor,
                "has_more": has_more,
                "before": page[-1]["ordinal"] if has_more else None,
            }

    def events(self, session_id: str, after: int, limit: int = 100) -> list[dict]:
        """Replay globally monotonic event IDs across SDK turns and service restarts."""
        with self.connect() as db:
            rows = db.execute(
                "SELECT seq,payload FROM events WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?",
                (session_id, after, limit),
            ).fetchall()
            events = []
            for row in rows:
                event = {**json.loads(row["payload"]), "seq": row["seq"]}
                kind = event.get("type")
                if "ordinal" not in event:
                    message_id = (
                        event.get("message", {}).get("id")
                        if kind == "message"
                        else (
                            event.get("message_id")
                            if kind in {"text_delta", "thinking_delta"}
                            else (
                                event.get("tool_use_id")
                                if kind in {"tool_start", "tool_end"}
                                else (
                                    event.get("turn_id")
                                    if kind == "user_anchor"
                                    else (
                                        f"agent:{event['task_id']}"
                                        if kind == "agent_status" and event.get("task_id")
                                        else None
                                    )
                                )
                            )
                        )
                    )
                    position = (
                        db.execute(
                            "SELECT ordinal FROM messages WHERE session_id=? AND id=?",
                            (session_id, message_id),
                        ).fetchone()
                        if message_id
                        else None
                    )
                    if position:
                        event["ordinal"] = position[0]
                if kind == "message" and "ordinal" in event:
                    event["message"] = {**event["message"], "ordinal": event["ordinal"]}
                if kind == "message":
                    event["message"] = self._public_message(db, session_id, event["message"])
                elif kind == "turn_finished" and (event.get("error") or event.get("error_detail")):
                    event = self._public_error_payload(db, session_id, event)
                elif kind in {"text_delta", "thinking_delta"}:
                    turn = db.execute(
                        "SELECT sdk_error_message_ids FROM turns WHERE session_id=? AND id=?",
                        (session_id, event.get("turn_id")),
                    ).fetchone()
                    if turn and event.get("message_id") in json.loads(turn[0]):
                        event = self._public_error_payload(db, session_id, event)
                events.append(event)
            return events
