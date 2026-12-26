"""file_questions against FakeProvider: no network, no DB."""
import json

import pytest

from app.jobs.filing import FILING_SCHEMA, PROMPT, QuestionToFile, build_message, file_questions, resolve_concept
from app.llm.client import ModelClient
from app.llm.errors import InvalidOutput
from app.llm.providers.fake import FakeProvider

pytestmark = pytest.mark.anyio

QUESTIONS = [QuestionToFile("What does glycolysis split?", "glucose"), QuestionToFile("Where does it happen?", "cytoplasm")]
KNOWN = {"biology 101": ["Cellular respiration", "mitosis"], "economics": ["supply and demand"]}


def make(*filings, course="Biology 101"):
    out = {"course": course, "filings": [{"existing_concept": e, "new_concept": n} for e, n in filings]}
    fake = FakeProvider([json.dumps(out)])
    return fake, ModelClient(provider=fake, model="fake-model")


async def test_files_each_question_in_order():
    fake, client = make(("cellular respiration", ""), ("", "cell structure"))
    result = await file_questions(client, QUESTIONS, KNOWN)
    assert result.course == "biology 101"
    assert result.concepts == ["Cellular respiration", "cell structure"]
    assert (fake.requests[0].system, fake.requests[0].schema) == (PROMPT, FILING_SCHEMA)


async def test_wrong_number_of_filings_raises():
    _, client = make(("mitosis", ""))
    with pytest.raises(InvalidOutput):
        await file_questions(client, QUESTIONS, KNOWN)


def test_message_groups_concepts_by_course_and_numbers_questions():
    assert build_message(QUESTIONS, KNOWN, "Bio lecture", "glycolysis", "biology 101") == (
        "LECTURE TITLE\nBio lecture\n\nCURRENT COURSE\nbiology 101\n\nTOPIC\nglycolysis\n\n"
        "KNOWN CONCEPTS\nbiology 101\n- Cellular respiration\n- mitosis\n\neconomics\n- supply and demand\n\n"
        "QUESTIONS\n1. What does glycolysis split?\n   Answer: glucose\n2. Where does it happen?\n   Answer: cytoplasm"
    )


def test_message_leaves_out_empty_sections():
    assert build_message(QUESTIONS[:1], {}) == "QUESTIONS\n1. What does glycolysis split?\n   Answer: glucose"


@pytest.mark.parametrize("existing, new, expected", [
    ("cellular respiration.", "krebs cycle", "Cellular respiration"),   # existing wins, in the known spelling
    ("supply and demand", "", "supply and demand"),                      # reuse across courses is fine
    ("", " photosynthesis ", "photosynthesis"),
    ("osmosis", "", "osmosis"),                                          # not really known: counts as new
    ("osmosis", "cell transport", "cell transport"),
    ("", "Biology 101", ""),                                             # only repeats the course
    ("", "", ""),
])
def test_resolve_concept(existing, new, expected):
    assert resolve_concept(existing, new, KNOWN, "biology 101") == expected
