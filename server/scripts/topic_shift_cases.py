"""Build topic-shift eval cases from your own recorded sessions, and label them by hand.

Run from server/ with the venv active (pull also needs Postgres running):
    python scripts/topic_shift_cases.py pull     # pick passages from past sessions
    python scripts/topic_shift_cases.py label    # label them, one key each; quit and resume any time
    python scripts/eval_topic_shift.py evals/topic_shift_real.jsonl   # then score the prompt

pull replays each session through run_checkpoint, so a case holds exactly what the app would have
sent, TOPIC SO FAR included. Every check is one real model call (FAST_MODEL). Nothing is written to
the DB. Half the cases are ones the model called a shift, so that both answers come up often; the
rest are ones it didn't. label never shows what the model said, or its TOPIC SO FAR, so they
can't sway you.

Simplification: only the transcript's 5-7 s pieces are saved, so words are spread evenly over each.

The cases contain transcripts of other people's videos: the file is gitignored, keep it that way.
"""
import argparse
import asyncio
import json
import os
import random
import sys
import termios
import textwrap
import tty
from pathlib import Path
from types import SimpleNamespace

from sqlalchemy import func, select

from app.checkpoint import CheckpointGate
from app.config import settings
from app.db.models import Session, TranscriptChunk
from app.db.session import SessionLocal
from app.llm import make_client
from app.stt.buffer import TranscriptBuffer
from app.stt.transcriber import Word
from app.topic_shift import SHIFT_RELATIONS, run_checkpoint

CASES = Path(__file__).parent.parent / "evals" / "topic_shift_real.jsonl"
MIN_SESSION_S = 180     # the first check needs two minutes of audio
MIN_GAP_S = 90          # between cases from one session: closer ones share most of their text
MIN_WORDS = 40          # in each passage; less is mostly silence or music
PARALLEL = 8            # sessions replayed at once


class RecordingClient:
    """Passes calls on to the real client and keeps each input and answer."""

    def __init__(self, client):
        self._client = client
        self.calls: list[tuple[str, dict]] = []

    async def generate(self, system, messages, schema=None):
        response = await self._client.generate(system=system, messages=messages, schema=schema)
        self.calls.append((messages[0].content, response.output))
        return response


def load_sessions() -> list[tuple[str, str | None, list[tuple[float, float, str]]]]:
    """(session id, title, pieces), one session per title: the same video was often recorded twice."""
    with SessionLocal() as db:
        rows = db.execute(
            select(Session.session_id, Session.title)
            .join(TranscriptChunk, TranscriptChunk.session_id == Session.session_id)
            .group_by(Session.session_id)
            .having(func.max(TranscriptChunk.end_ts) >= MIN_SESSION_S)
            .order_by(func.max(TranscriptChunk.end_ts).desc())
        ).all()

        sessions, titles = [], set()
        for session_id, title in rows:
            if title in titles:
                continue
            if title:
                titles.add(title)
            chunks = db.scalars(
                select(TranscriptChunk).where(TranscriptChunk.session_id == session_id).order_by(TranscriptChunk.seq)
            ).all()
            sessions.append((str(session_id), title, [(c.start_ts, c.end_ts, c.text_) for c in chunks]))
        return sessions


def to_words(start: float, end: float, text: str) -> list[Word]:
    parts = text.split()
    step = (end - start) / max(len(parts), 1)
    return [Word(start + i * step, start + (i + 1) * step, part) for i, part in enumerate(parts)]


def split_input(text: str) -> tuple[str | None, str, str]:
    """Undo detect_shift's message: (topic so far, previous, recent)."""
    head, recent = text.split("\n\nRECENT\n", 1)
    before, previous = head.split("PREVIOUS\n", 1)
    topic = before.removeprefix("TOPIC SO FAR\n").strip() or None
    return topic, previous, recent


async def replay(session_id: str, title: str | None, pieces, client, limit: asyncio.Semaphore) -> list[dict]:
    """Run every checkpoint of one session, in order: each depends on the ones before it."""
    recorder = RecordingClient(client)
    # the parts of LiveSession that run_checkpoint uses
    live = SimpleNamespace(
        buffer=TranscriptBuffer(),
        gate=CheckpointGate(settings.gate_cooldown_s, settings.gate_force_s, settings.gate_check_every_s),
        topic_so_far=None, pending_shift=False, pending_end=None, shift_failures=0,
    )
    cases = []
    async with limit:
        for start, end, text in pieces:
            live.buffer.add(to_words(start, end, text))
            seen = len(recorder.calls)
            await run_checkpoint(live, recorder)
            if len(recorder.calls) == seen:
                continue
            sent, answer = recorder.calls[-1]
            topic, previous, recent = split_input(sent)
            case = {
                "id": f"{session_id[:8]}-{round(end)}s", "kind": "real", "shift": None, "title": title,
                "topic_so_far": topic, "previous": previous, "recent": recent,
            }
            cases.append({"at": end, "session": session_id, "said_shift": answer["relation"] in SHIFT_RELATIONS, "case": case})
    return cases


def pick(found: list[dict], count: int, seed: int) -> list[dict]:
    """Up to count cases: half the model called a shift, spread over sessions and shuffled."""
    rng = random.Random(seed)
    usable = [f for f in found if min(len(f["case"]["previous"].split()), len(f["case"]["recent"].split())) >= MIN_WORDS]
    rng.shuffle(usable)
    picked: list[dict] = []

    def take(wanted: bool, target: int) -> None:
        # one per session per round, so a long session can't fill the set
        progress = True
        while progress and len(picked) < target:
            progress = False
            used = set()
            for f in usable:
                if len(picked) >= target:
                    return
                if f in picked or f["said_shift"] != wanted or f["session"] in used:
                    continue
                if any(p["session"] == f["session"] and abs(p["at"] - f["at"]) < MIN_GAP_S for p in picked):
                    continue
                picked.append(f)
                used.add(f["session"])
                progress = True

    take(True, count // 2)
    take(False, count)
    rng.shuffle(picked)
    return picked


def read_cases() -> list[dict]:
    return [json.loads(line) for line in CASES.read_text().splitlines() if line.strip()]


def write_cases(cases: list[dict]) -> None:
    # write a copy, then swap it in: stopping midway can't lose labels
    part = CASES.with_suffix(".part")
    part.write_text("".join(json.dumps(c, ensure_ascii=False) + "\n" for c in cases))
    os.replace(part, CASES)


async def pull(count: int, seed: int, force: bool) -> None:
    if CASES.exists() and not force:
        done = sum(c["shift"] is not None or c.get("unsure", False) for c in read_cases())
        sys.exit(f"{CASES.name} already exists, with {done} labeled. Use --force to replace it and lose them.")
    sessions = load_sessions()
    print(f"replaying {len(sessions)} sessions with {settings.fast_model}...")
    client, limit = make_client("fast"), asyncio.Semaphore(PARALLEL)
    results = await asyncio.gather(*(replay(*s, client, limit) for s in sessions))
    found = [f for r in results for f in r]
    picked = pick(found, count, seed)
    write_cases([p["case"] for p in picked])
    print(f"{len(found)} checks, {sum(f['said_shift'] for f in found)} of them called a shift by the model")
    print(f"saved {len(picked)} cases from {len({p['session'] for p in picked})} sessions to {CASES}")


def read_key() -> str:
    fd = sys.stdin.fileno()
    old = termios.tcgetattr(fd)
    try:
        tty.setcbreak(fd)
        return sys.stdin.read(1).lower()
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, old)


def show(case: dict, number: int, total: int) -> None:
    width = min(os.get_terminal_size().columns - 2, 96)
    label = {True: "moved on", False: "same topic"}.get(case["shift"], "not sure" if case.get("unsure") else "")
    print("\033[2J\033[H", end="")   # clear the screen
    print(f"\033[2m{number}/{total}   {case['title'] or 'untitled'}{'   [now: ' + label + ']' if label else ''}\033[0m\n")
    for name in ("previous", "recent"):
        print(f"\033[1m{name.upper()}\033[0m")
        print(textwrap.fill(case[name], width), "\n")
    print("Is RECENT mostly about a different topic or subtopic than PREVIOUS?")
    print("\033[2mMore detail, an example, a side story, a recap or an ad break on the way through is still the same topic.\033[0m")
    print("\n  \033[1my\033[0m moved on    \033[1mn\033[0m same topic    \033[1mu\033[0m not sure    \033[1mb\033[0m back    \033[1mq\033[0m save and quit")


def label() -> None:
    if not CASES.exists():
        sys.exit("No cases yet. Run: python scripts/topic_shift_cases.py pull")
    cases = read_cases()
    todo = [i for i, c in enumerate(cases) if c["shift"] is None and not c.get("unsure")]
    i = todo[0] if todo else len(cases)
    while i < len(cases):
        show(cases[i], i + 1, len(cases))
        key = read_key()
        if key == "q":
            break
        if key == "b":
            i = max(i - 1, 0)
        elif key in ("y", "n", "u"):
            cases[i]["shift"] = {"y": True, "n": False}.get(key)
            cases[i]["unsure"] = key == "u"
            write_cases(cases)   # after every answer, so nothing is lost
            i += 1
    moved, same = (sum(c["shift"] is v for c in cases) for v in (True, False))
    unsure = sum(c.get("unsure", False) for c in cases)
    left = len(cases) - moved - same - unsure
    print(f"\n{moved} moved on, {same} same topic, {unsure} not sure, {left} left")
    if not left:
        print("All done. Score them: python scripts/eval_topic_shift.py evals/topic_shift_real.jsonl")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build and label topic-shift cases from recorded sessions.")
    commands = parser.add_subparsers(dest="command", required=True)
    p = commands.add_parser("pull")
    p.add_argument("--count", type=int, default=40)
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--force", action="store_true", help="replace existing cases, labels included")
    commands.add_parser("label")
    args = parser.parse_args()
    if args.command == "pull":
        asyncio.run(pull(args.count, args.seed, args.force))
    else:
        label()
