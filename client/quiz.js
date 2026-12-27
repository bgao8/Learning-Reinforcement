// Quiz data: polls the server for pending questions and posts answers. No DOM here: the UI
// (app.js) gets questions through quiz.onPending and decides what to show; media.js hooks
// onQuizShown / onQuizDone to pause and resume the video (#20). Uses apiFetch from renderer.js.

const POLL_MS = 5000
const REQUESTED_POLL_MS = 2000   // faster while the user is waiting for a quiz they asked for
const TAIL_MS = 30000   // keep polling this long after recording stops: questions land ~7 s after a trigger

const quiz = {
    sessionId: null,
    timer: null,
    stopAt: null,          // set when recording stops; polling ends at this time
    open: false,           // a quiz is on screen (set by app.js); no polling until it closes
    status: null,          // the server's side of the recording: "quiz_trouble" | "missing_audio" | "making" | null
    requested: null,       // quiz_id of a "Quiz me now!" quiz (#92) that hasn't arrived yet
    onNoQuestions: () => {},   // app.js: the requested quiz ended "empty" (nothing to ask) or "failed"
    onPending: () => {},   // app.js: a quiz with unanswered questions is ready
    // #20 hooks, set by media.js: pause the video when a quiz opens, resume when it closes
    onQuizShown: () => {},
    onQuizDone: () => {},
}

function startQuizPolling(sessionId) {
    stopQuizTimer()
    quiz.sessionId = sessionId
    quiz.stopAt = null
    quiz.status = null
    quiz.requested = null
    quiz.timer = setInterval(pollPending, POLL_MS)
}

// called when recording stops: keep polling a little longer, then quit
function endQuizPolling() {
    quiz.stopAt = Date.now() + TAIL_MS
}

function stopQuizTimer() {
    if (quiz.timer) clearInterval(quiz.timer)
    quiz.timer = null
}

async function pollPending() {
    if (quiz.stopAt && Date.now() > quiz.stopAt && !quiz.open) {
        stopQuizTimer()
        return
    }
    if (quiz.open || !quiz.sessionId) return
    try {
        const res = await apiFetch(`/sessions/${quiz.sessionId}/questions/pending`)
        if (!res.ok) throw new Error(`pending failed: ${res.status}`)
        const pending = await res.json()
        // questions are here, so nothing is being made; polling now rests until the quiz closes
        quiz.status = pending.questions.length > 0 ? null : pending.status || null
        if (quiz.open) return   // opened while this was on its way
        const last = pending.last_quiz
        if (pending.questions.length > 0) {
            quiz.requested = null
            quiz.onPending(pending)
        } else if (quiz.requested && last && last.quiz_id === quiz.requested && last.status) {
            quiz.requested = null
            quiz.onNoQuestions(last.status)
        }
    } catch (err) {
        window.api.log(err.message)
    }
}

// "Quiz me now!" (#92). Resolves the server's reply: { status, quiz_id, seconds_left }. When a quiz
// is on its way, it arrives through quiz.onPending, or quiz.onNoQuestions if there was nothing to ask.
async function requestQuiz() {
    const sessionId = quiz.sessionId
    const res = await apiFetch(`/sessions/${sessionId}/quiz`, { method: "POST" })
    if (!res.ok) throw new Error(`quiz request failed: ${res.status}`)
    const reply = await res.json()
    if (reply.quiz_id && sessionId === quiz.sessionId) {
        quiz.requested = reply.quiz_id
        if (!quiz.status) quiz.status = "making"
        pollRequested(reply.quiz_id)
    }
    return reply
}

async function pollRequested(quizId) {
    while (quiz.requested === quizId && quiz.timer) {
        await pollPending()
        await new Promise((resolve) => setTimeout(resolve, REQUESTED_POLL_MS))
    }
}

// grades and saves one answer ("" is a skip). Resolves the attempt, or null if the server
// couldn't be reached: the question stays unanswered and comes back in a later quiz.
async function postAttempt(questionId, answer) {
    try {
        const res = await apiFetch(`/questions/${questionId}/attempts`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ user_answer: answer }),
        })
        if (!res.ok) throw new Error(`attempt failed: ${res.status}`)
        return await res.json()
    } catch (err) {
        window.api.log(err.message)
        return null
    }
}
