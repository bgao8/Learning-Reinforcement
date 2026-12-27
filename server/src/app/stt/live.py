"""LiveSession: runs one recording's audio through the transcription pipeline."""
import logging

import numpy as np
from dataclasses import dataclass

from app.stt.buffer import TranscriptBuffer
from app.stt.names import NameGlossary, whisper_prompt
from app.stt.silence import is_silent
from app.stt.transcriber import Transcriber, TranscriptionError
from app.stt.windower import AudioWindower, Window, owned_words
from app.checkpoint import CheckpointGate
from app.config import settings

log = logging.getLogger(__name__)


STT_FAILURES = 3     # untranscribed windows in a row before the app is told (about 20 s of audio)
SHIFT_FAILURES = 3   # same for topic checks


class OutOfOrderChunk(Exception):
    """A chunk arrived with a different sequence than what was expected."""

# Windows with transcript pieces, aka windows with transcribed words
@dataclass(frozen=True)
class TranscriptPiece:
    seq: int
    start: float
    end: float
    text: str


class LiveSession:
    def __init__(self, transcriber: Transcriber, title: str | None = None):
        self._transcriber = transcriber
        self.title = title            # the video title; PATCH /sessions/{id} updates it mid-session
        self.names = NameGlossary()   # names Whisper has written so far, for the Whisper prompt
        self._windower = AudioWindower(step_s=settings.stt_window_s)
        self.buffer = TranscriptBuffer()
        self.next_seq = 0
        self._window_seq = 0
        self.gate = CheckpointGate(
            cooldown_s=settings.gate_cooldown_s,
            force_s=settings.gate_force_s,
            check_every_s=settings.gate_check_every_s,
        )
        self.checking = False  # a checkpoint task is running
        self.topic_so_far: str | None = None
        self.pending_shift = False
        self.pending_end: float | None = None
        # what status reports: failures in a row, each back to 0 on a success
        self.stt_failures = 0
        self.shift_failures = 0
        self.quiz_failures = 0
        self.making = 0        # quizzes being generated right now

    @property
    def audio_s(self) -> float:
        """Seconds of audio received since the recording started, silence included."""
        return self._windower.buf_end()

    @property
    def status(self) -> str | None:
        """What the app should tell the user, most serious first, or None if all is well."""
        # one lost quiz is worth telling: the next try can be minutes away
        if self.quiz_failures or self.shift_failures >= SHIFT_FAILURES:
            return "quiz_trouble"
        if self.stt_failures >= STT_FAILURES:
            return "missing_audio"
        return "making" if self.making else None

    async def add_chunk(self, seq: int, samples: np.ndarray) -> list[TranscriptPiece]:
        if seq != self.next_seq:
            raise OutOfOrderChunk("Sequence out of order.")

        self.next_seq += 1

        pieces = []
        for window in self._windower.feed(samples):
            piece = await self._process(window)
            if piece is not None:
                pieces.append(piece)

        return pieces

    async def finish(self) -> list[TranscriptPiece]:
        window = self._windower.flush()
        if window is None:
            return []
        
        piece = await self._process(window)
        if piece is not None:
            return [piece]
        return []
    

    async def _process(self, window: Window) -> TranscriptPiece | None:
        seq = self._window_seq
        self._window_seq += 1
        
        if is_silent(window.samples):
            return None

        prompt = self.whisper_prompt(window)
        try:
            words = await self._transcriber.transcribe_words(window.samples, prompt=prompt)
        except TranscriptionError as e:
            # a hosted transcriber can fail (network, rate limit): lose this window, not the upload
            log.warning("window %d (%.0f-%.0f s) not transcribed: %s", seq, window.own_start, window.own_end, e)
            self.stt_failures += 1
            return None
        self.stt_failures = 0
        kept = owned_words(window, words)
        self.buffer.add(kept)
        self.names.add([w.text for w in kept])

        if not kept:
            return None

        text = " ".join(w.text for w in kept)
        return TranscriptPiece(seq, window.own_start, window.own_end, text)

    def whisper_prompt(self, window: Window) -> str | None:
        """Title, names so far and the text right before the window's audio starts (not the
        margin it shares with the previous window, or Whisper would expect those words twice).
        None without that text: Whisper can repeat a bare title instead of hearing the speech."""
        recent = self.buffer.between(window.t0 - 30, window.t0)
        if not recent.strip():
            return None
        return whisper_prompt(self.title, self.names.terms(), recent)
