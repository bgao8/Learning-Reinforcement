"""Filing questions under a course and concepts, as its own model call after the questions are written.

Not used by the app yet: scripts/eval_filing.py measures it first. Kept apart from question
generation so each prompt has one job, and so filing can be tested on saved questions.
"""
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

from app.jobs.questions import concept_key
from app.llm import Message, ModelClient
from app.llm.errors import InvalidOutput

PROMPT = (Path(__file__).parent.parent / "prompts" / "filing_v1.txt").read_text()

FILING_SCHEMA = {
    "type": "object",
    "properties": {
        "course": {"type": "string"},
        "filings": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    # reuse is its own field, asked first, so the model checks the list before naming anything
                    "existing_concept": {"type": "string"},  # one of KNOWN CONCEPTS, or ""
                    "new_concept": {"type": "string"},       # "" when existing_concept is set
                },
                "required": ["existing_concept", "new_concept"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["course", "filings"],
    "additionalProperties": False,
}


@dataclass(frozen=True)
class QuestionToFile:
    prompt: str
    answer_key: str


@dataclass(frozen=True)
class Filing:
    course: str
    concepts: list[str]   # one per question, in order; "" means none, so no rating


def build_message(
    questions: Sequence[QuestionToFile], known: Mapping[str, Sequence[str]],
    title: str | None = None, topic: str | None = None, course: str | None = None,
) -> str:
    """LECTURE TITLE, CURRENT COURSE, TOPIC, KNOWN CONCEPTS (course -> its concepts) and QUESTIONS; empty ones left out."""
    sections = []
    if title:
        sections.append(f"LECTURE TITLE\n{title}")
    if course:
        sections.append(f"CURRENT COURSE\n{course}")
    if topic:
        sections.append(f"TOPIC\n{topic}")
    if known:
        sections.append("KNOWN CONCEPTS\n" + "\n\n".join(
            f"{name}\n" + "\n".join(f"- {c}" for c in concepts) for name, concepts in known.items()
        ))
    sections.append("QUESTIONS\n" + "\n".join(
        f"{i}. {q.prompt}\n   Answer: {q.answer_key}" for i, q in enumerate(questions, 1)
    ))
    return "\n\n".join(sections)


def resolve_concept(existing: str, new: str, known: Mapping[str, Sequence[str]], course: str) -> str:
    """The concept to file under, from the model's two fields. "" means none.

    An existing_concept that isn't really known counts as a new name. A concept that only repeats
    the course is dropped, because its rating wouldn't say which part is weak.
    """
    names = {concept_key(c): c for concepts in known.values() for c in concepts}
    name = names.get(concept_key(existing)) or new.strip() or existing.strip()
    return "" if concept_key(name) == concept_key(course) else name


async def file_questions(
    client: ModelClient, questions: Sequence[QuestionToFile], known: Mapping[str, Sequence[str]],
    title: str | None = None, topic: str | None = None, course: str | None = None,
) -> Filing:
    text = build_message(questions, known, title, topic, course)
    response = await client.generate(system=PROMPT, messages=[Message(role="user", content=text)], schema=FILING_SCHEMA)
    filings = response.output["filings"]
    if len(filings) != len(questions):
        raise InvalidOutput(f"{len(filings)} filings for {len(questions)} questions", response.raw.text)
    decided = response.output["course"].strip().lower()
    return Filing(
        course=decided,
        concepts=[resolve_concept(f["existing_concept"], f["new_concept"], known, decided) for f in filings],
    )
