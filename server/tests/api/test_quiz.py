"""POST /sessions/{id}/quiz (#92) against the local Postgres (rolled back after each test)."""
import asyncio
from contextlib import contextmanager
from datetime import UTC, datetime
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

import app.api.sessions as sessions_api
from app.api.deps import get_current_user, get_shift_client, get_smart_client
from app.api.sessions import checkpoint_task, live_sessions, questions_task
from app.db.models import Attempt, Question, Quiz, Session, User
from app.db.session import get_db
from app.main import app
from app.stt.live import LiveSession
from app.stt.transcriber import Word
from app.topic_shift import ShiftResult
from tests.api.test_sessions import audio


@pytest.fixture
def api(db, user, monkeypatch):
    """TestClient whose background tasks are collected in `api.spawned` instead of run."""
    @contextmanager
    def test_session():
        yield db
    spawned = []
    monkeypatch.setattr(sessions_api, "SessionLocal", test_session)
    monkeypatch.setattr(sessions_api, "_spawn", spawned.append)
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    app.dependency_overrides[get_shift_client] = lambda: None
    app.dependency_overrides[get_smart_client] = lambda: None
    client = TestClient(app)
    client.spawned = spawned
    yield client
    app.dependency_overrides.clear()
    live_sessions.clear()
    for coro in spawned:
        coro.close()


def words(start, end):
    return [Word(t, t + 0.5, "glucose") for t in range(start, end)]


@pytest.fixture
def live(recording, monkeypatch) -> LiveSession:
    """`recording` in progress, 200 s in, with someone talking the whole time."""
    live = LiveSession(None)
    live.buffer.add(words(0, 200))
    received = {"s": 200.0}
    monkeypatch.setattr(LiveSession, "audio_s", property(lambda self: received["s"]))
    live.received = received
    live_sessions[recording.session_id] = live
    return live


def ask(api, recording):
    res = api.post(f"/sessions/{recording.session_id}/quiz")
    assert res.status_code == 200
    return res.json()


def quizzes(db, recording) -> list[Quiz]:
    return db.scalars(select(Quiz).where(Quiz.session_id == recording.session_id)).all()


def finish_writing(db, live, quiz_id, status="ready", questions=1) -> list[Question]:
    """What questions_task leaves behind."""
    live.making -= 1
    db.get(Quiz, UUID(quiz_id)).status = status
    rows = [Question(session_id=db.get(Quiz, UUID(quiz_id)).session_id, quiz_id=UUID(quiz_id), prompt=f"q{i}") for i in range(questions)]
    db.add_all(rows)
    db.flush()
    return rows


# --- when a quiz can't be made ---

def test_too_early_says_how_long_and_makes_nothing(api, db, recording, live):
    live.received["s"] = 34.6
    assert ask(api, recording) == {"status": "too_early", "quiz_id": None, "seconds_left": 26}
    assert (quizzes(db, recording), api.spawned) == ([], [])


def test_unlocks_at_exactly_a_minute(api, recording, live):
    live.received["s"] = 60.0
    assert ask(api, recording)["status"] == "started"


def test_the_minute_counts_uploaded_audio_silence_included(api):
    sid = api.post("/sessions", json={}).json()["session_id"]
    for seq in range(4):
        api.post(f"/sessions/{sid}/chunks?seq={seq}", content=audio(10, level=0.0))
    assert api.post(f"/sessions/{sid}/quiz").json()["seconds_left"] == 20


def test_no_speech_makes_nothing(api, db, recording, live):
    live.buffer = LiveSession(None).buffer
    assert ask(api, recording)["status"] == "no_speech"
    assert quizzes(db, recording) == []


def test_not_recording_is_409(api, recording):
    assert api.post(f"/sessions/{recording.session_id}/quiz").status_code == 409


def test_someone_elses_session_is_404(api, db, recording, live):
    other = User(user_name="Other", email=f"{uuid4()}@example.com")
    db.add(other)
    db.flush()
    app.dependency_overrides[get_current_user] = lambda: other
    assert api.post(f"/sessions/{recording.session_id}/quiz").status_code == 404
    assert quizzes(db, recording) == []


# --- making one ---

def test_starts_a_quiz_on_everything_since_the_last_one(api, db, recording, live):
    live.gate.mark_quiz(20.0)
    live.topic_so_far = "glycolysis"
    body = ask(api, recording)

    [quiz] = quizzes(db, recording)
    assert body == {"status": "started", "quiz_id": str(quiz.quiz_id), "seconds_left": None}
    assert (quiz.trigger_reason, quiz.span_start_ts, quiz.span_end_ts, quiz.topic) == ("on_demand", 20.0, 199.5, "glycolysis")
    assert [c.cr_code for c in api.spawned] == [questions_task.__code__]
    assert live.status == "making"


def test_reaches_back_when_the_last_quiz_was_just_now(api, db, recording, live):
    live.gate.mark_quiz(190.0)
    ask(api, recording)
    assert quizzes(db, recording)[0].span_start_ts == 49.5   # 150 s before the last word


def test_never_reaches_back_before_the_start(api, db, recording, live):
    live.buffer = LiveSession(None).buffer
    live.buffer.add(words(0, 70))
    ask(api, recording)
    assert quizzes(db, recording)[0].span_start_ts == 0.0


def test_restarts_the_automatic_timer_and_forgets_a_half_confirmed_shift(api, recording, live):
    live.pending_shift = True
    ask(api, recording)
    assert (live.gate.last_quiz, live.pending_shift) == (199.5, False)


# --- one at a time ---

def test_double_click_makes_one_quiz(api, db, recording, live):
    first, second = ask(api, recording), ask(api, recording)
    assert (first["status"], second["status"]) == ("started", "in_progress")
    assert second["quiz_id"] == first["quiz_id"]
    assert len(quizzes(db, recording)) == len(api.spawned) == 1


def test_waits_for_a_quiz_that_isnt_answered_yet_then_allows_another(api, db, user, recording, live):
    first = ask(api, recording)
    [question] = finish_writing(db, live, first["quiz_id"])
    assert ask(api, recording)["status"] == "in_progress"

    db.add(Attempt(question_id=question.question_id, user_id=user.user_id, user_answer=""))   # a skip counts
    db.flush()
    assert ask(api, recording)["status"] == "started"   # no cooldown
    assert len(quizzes(db, recording)) == 2


def test_can_ask_again_after_a_quiz_came_back_empty(api, db, recording, live):
    finish_writing(db, live, ask(api, recording)["quiz_id"], status="empty", questions=0)
    assert ask(api, recording)["status"] == "started"


@pytest.mark.anyio
async def test_a_topic_check_already_running_adds_no_second_quiz(api, db, recording, live, monkeypatch):
    """The check is waiting on the model when the button is clicked, and would confirm a shift."""
    asked, clicked = asyncio.Event(), asyncio.Event()

    async def slow_shift(*args):
        asked.set()
        await clicked.wait()
        return ShiftResult(shift=True, relation="new_concept", reason="", previous_topic="a", recent_topic="b")

    monkeypatch.setattr("app.topic_shift.detect_shift", slow_shift)
    live.pending_shift, live.pending_end = True, 100.0
    check = asyncio.create_task(checkpoint_task(live, None, None, recording.session_id))
    await asked.wait()
    ask(api, recording)
    clicked.set()
    await check
    assert [q.trigger_reason for q in quizzes(db, recording)] == ["on_demand"]


# --- how it ended, through questions/pending ---

def pending(api, recording):
    return api.get(f"/sessions/{recording.session_id}/questions/pending").json()


@pytest.mark.parametrize("status", ["empty", "failed"])
def test_pending_says_when_a_quiz_ended_without_questions(api, db, recording, live, status):
    quiz_id = ask(api, recording)["quiz_id"]
    assert pending(api, recording)["last_quiz"] == {"quiz_id": quiz_id, "status": None}
    finish_writing(db, live, quiz_id, status=status, questions=0)
    body = pending(api, recording)
    assert (body["questions"], body["last_quiz"]) == ([], {"quiz_id": quiz_id, "status": status})


def test_pending_reports_the_newest_quiz(api, db, recording):
    for day, status in ((1, "ready"), (3, "empty"), (2, "failed")):
        db.add(Quiz(session_id=recording.session_id, status=status, triggered_at=datetime(2026, 12, day, tzinfo=UTC)))
    db.flush()
    assert pending(api, recording)["last_quiz"]["status"] == "empty"
