// Frizz overlay UI. One black "island" sits on the notch and grows out of it, Dynamic Island
// style, in one of three modes:
//   hidden    exactly the notch's size, so it disappears into it
//   island    wings out on both sides of the notch: status on the left, waveform on the right
//   expanded  the panel drops down from the wings: session, quiz, results (#59's screens)
// A click on the island (or, when open, its top row) steps through hidden -> island -> expanded
// -> hidden. Cmd+Shift+K always opens the panel, and pressing it again returns to the mode it
// was opened from; Escape, the minimize button and finishing a quiz do the same. A ready quiz
// counts down in the island first ("Quiz in 5, 4, 3, 2, 1"), then opens the panel and pauses
// the video. Clicking the island during the countdown opens it now; "Later" pushes it back once.
// A quiz asked for with "Quiz me now!" skips the countdown and opens as soon as it's ready.
//
// Real mode (in Electron): capture and the session API come from renderer.js, quiz data from
// quiz.js, pause/resume from media.js. Demo mode (a plain browser, or ?demo / ?preset=<name>)
// runs on built-in data, so every screen can be designed and screenshotted without the audio
// pipeline or the server. Presets: hidden, idle, empty, listening, title, title-auto, title-edit, session, stopped,
// ended, access, offline-start, starting, no-sound, unheard, paused, offline, lost,
// quiz-trouble, missing-audio, making, asking, too-early, nothing-new, signin,
// waiting, question, answered, short, graded, done, countdown (collapsed) and countdown-panel
// (open). Add &nonotch=1 for the floating capsule used on screens without a notch.
//
// The island element stays in the page and only its contents are rebuilt, so CSS can animate
// its size between modes. render() is the only place innerHTML is used. Every string from the
// server, the model or the user goes through esc(); the only raw markup is ICON and the
// templates themselves.

(function () {
    "use strict"

    // ------------------------------------------------------------ demo data

    const DEMO_QUIZ = {
        topic: "Training neural networks",
        questions: [
            {
                question_id: "q1", question_type: "multiple_choice",
                prompt: "What does the learning rate control in gradient descent?",
                options: ["How many layers the network has", "How big each weight update is", "How many examples are in a batch", "Which activation function is used"],
            },
            {
                question_id: "q2", question_type: "multiple_choice",
                prompt: "What does backpropagation compute?",
                options: ["The model's final predictions", "The best learning rate to use", "The gradient of the loss for every weight", "Which neurons to drop"],
            },
            {
                question_id: "q3", question_type: "short_answer",
                prompt: "In one sentence: why does an overfit model do worse on new data?",
                options: null,
            },
        ],
    }

    // demo only: what the server knows about each question (never sent to the real client)
    const DEMO_ANSWERS = {
        q1: { key: "How big each weight update is", concept: "gradient descent" },
        q2: { key: "The gradient of the loss for every weight", concept: "neural networks" },
        q3: {
            key: "It memorized noise in the training data instead of patterns that generalize.",
            concept: "model evaluation",
            words: ["memor", "noise", "general"],
            right: "Right: it fit the noise in its training data, and noise doesn't carry over to new data.",
            partial: "On track. Say why: it learned noise specific to the training data, which doesn't generalize.",
        },
    }

    // demo ratings before this quiz: one calibrated concept, one new, one on its last calibration answer
    const demoRatings = { "gradient descent": 1084, "neural networks": 1000, "model evaluation": 958 }
    const demoSeen = { "gradient descent": 5, "neural networks": 0, "model evaluation": 2 }

    const DEMO_TOPICS = [
        { name: "Gradient descent", time: "2:31", score: "3/3" },
        { name: "Backpropagation", time: "8:40", score: "2/3" },
        { name: "Training neural networks", time: "14:15", score: null },
    ]

    // the same rules as server/src/app/jobs/mastery.py, so demo numbers look real
    function demoGrade(q, answer) {
        const d = DEMO_ANSWERS[q.question_id]
        let score = 0
        if (q.question_type === "multiple_choice") {
            score = answer === d.key ? 1 : 0
        } else if (answer.trim()) {
            const hits = d.words.filter((w) => answer.toLowerCase().includes(w)).length
            score = hits >= 2 ? 1 : hits === 1 ? 0.5 : 0
        }
        let feedback
        if (q.question_type === "multiple_choice") feedback = score ? "Correct." : `Not quite. The answer is: ${d.key}`
        else feedback = score === 1 ? d.right : score > 0 ? d.partial : `The answer: ${d.key}`

        const seen = demoSeen[d.concept]
        const before = demoRatings[d.concept]
        const expected = 1 / (1 + 10 ** ((1000 - before) / 900))
        const after = seen < 3 ? before + 60 * (score - 0.5) : before + 42 * (score - expected)
        demoRatings[d.concept] = after
        demoSeen[d.concept] = seen + 1
        return {
            graded: true, is_correct: score === 1, score, feedback, answer_key: d.key,
            concept: d.concept, elo_before: before, elo_after: after, calibrating: seen + 1 < 3,
        }
    }

    // ------------------------------------------------------------ state

    const BASE = {
        mode: "island",       // hidden | island | expanded
        back: "island",       // the mode the panel was opened from, to return to when it closes
        rec: false,
        busy: false,          // starting or stopping: the record buttons are disabled
        error: "",
        asking: false,        // "Quiz me now!" was clicked and its quiz hasn't arrived yet (#92)
        askNote: "",          // why there's no quiz: nothing to ask, it failed...
        askFrom: 0,           // "Quiz me now!" is locked until then (performance.now() time)
        status: null,         // a key of STATUS: what's wrong with listening, if anything
        signedOut: false,     // no working access code: the code screen replaces the session view (#78)
        code: "",             // the access code being typed
        codeSaving: false,
        codeError: "",
        view: "session",      // session | quiz | done
        topics: [],           // one row per quiz this session: { name, time, score }
        title: "",            // the video's title, saved on the server: detected or typed (#25)
        titleDraft: "",       // what's in the title box
        titleAsk: false,      // nothing was detected in time: offer the box
        titleEditing: false,  // "Edit" was clicked
        titleDone: false,     // stop offering it: dismissed, or a quiz was made without it
        titleSaved: false,
        titleAuto: false,     // detected from the browser, not typed
        titleSaving: false,
        titleError: "",
        topic: "",            // the open quiz's topic
        quiz: [],             // its questions, from GET /sessions/{id}/questions/pending
        quizRow: -1,          // its row in topics
        q: 0,
        picked: null,         // the option text picked (multiple choice)
        text: "",             // the typed answer (short answer)
        grading: false,
        checked: false,       // the current question has a result
        result: null,         // its attempt; null after a check means the server couldn't be reached
        results: [],          // [{ question, attempt, answer }] for the questions answered so far
        // a ready quiz counting down before it opens: { topic, questions, left, start, from, snoozes }
        //   left: seconds to go; start: when the countdown began (for the ring); from: the mode
        //   it interrupted, to return to after the quiz; snoozes: how often "Later" was used
        soon: null,
    }

    // What the bar says instead of "Listening", and the panel's explanation. captureStatus
    // (renderer.js) picks one while recording; access and offline-start come from a failed start.
    //   calm: not a problem, so no warning color; wave: the waveform keeps moving; settings: offer the recording-permission page
    const STATUS = {
        access: { bar: "No access", text: "Frizz isn't allowed to hear your Mac yet. Turn it on under Screen & System Audio Recording, then quit and reopen Frizz.", settings: true },
        "offline-start": { bar: "Offline", text: "Can't reach the Frizz server. Check your internet and try again." },
        lost: { bar: "Cut off", text: "The Frizz server lost this session. Stop listening, then start a new one." },
        offline: { bar: "Offline", text: "Can't send audio to the Frizz server. Check your internet. Frizz will catch up when it's back." },
        unheard: { bar: "No sound", text: "Frizz hasn't heard anything yet. Is your video playing? If it is, check that Frizz is allowed to record.", settings: true },
        silent: { bar: "No sound", text: "Frizz can't hear anything. Is your video playing?" },
        quiz_trouble: { bar: "No quizzes", text: "Frizz is having trouble making quizzes. It's still listening and will keep trying." },
        missing_audio: { bar: "Audio gaps", text: "Some of what's playing isn't being written down, so quizzes may skip parts of it. Frizz will keep trying." },
        making: { bar: "Making quiz", text: "Writing questions about what you just heard.", calm: true, wave: true },
        paused: { bar: "Paused", text: "Play your video to continue.", calm: true },
    }
    // under the "Quiz me now!" button, when a click doesn't lead to a quiz
    const askNotes = {
        too_early: (s) => `Keep listening: about ${s} more second${s === 1 ? "" : "s"} until there's enough for a quiz.`,
        no_speech: "Frizz hasn't heard anyone talking yet, so there's nothing to ask about.",
        empty: "Nothing new to ask about yet. Keep listening, then try again.",
        failed: "Couldn't make that quiz. Try again.",
        error: "Couldn't ask for a quiz. Try again.",
    }

    // the server needs 60 s of audio (on_demand_min_s); it arrives in 5 s pieces, so allow a bit more
    const ASK_LOCK_MS = 62000
    const ASK_GIVE_UP_MS = 100000   // past the server's 90 s limit: never leave the video paused for good

    const STATUS_MS = 1000      // how often to check

    const COUNTDOWN_S = 5       // "Quiz in 5, 4, 3, 2, 1", then the quiz opens and the video pauses
    const SNOOZE_MS = 30000     // "Later" pushes the quiz back this long...
    const MAX_SNOOZES = 1       // ...once per quiz: one you can push back forever is one you'll ignore

    const params = new URLSearchParams(location.search)
    const DEMO = !window.api || params.has("demo") || params.has("preset")
    const log = (msg) => (window.api ? window.api.log(msg) : console.log(msg))

    // demo presets: each builds its state when chosen, so the demo ratings start fresh
    const A = [
        "How many layers the network has",          // q1, wrong
        "The gradient of the loss for every weight",  // q2, right
        "It memorizes the training data, noise included, so it doesn't generalize.",   // q3, right
    ]
    const T = (n) => DEMO_TOPICS.slice(0, n)

    function quizAt(q, answers) {
        const results = answers.map((answer, i) => {
            const question = DEMO_QUIZ.questions[i]
            return { question, attempt: demoGrade(question, answer), answer }
        })
        return {
            view: "quiz", topic: DEMO_QUIZ.topic, quiz: DEMO_QUIZ.questions, quizRow: 2,
            q, results, picked: null, text: "", checked: false, result: null,
        }
    }

    function answeredAt(q, answers) {
        const state = quizAt(q, answers)
        const last = state.results[state.results.length - 1]
        const mc = last.question.question_type === "multiple_choice"
        return Object.assign(state, {
            checked: true, result: last.attempt, picked: mc ? last.answer : null, text: mc ? "" : last.answer,
        })
    }

    const OPEN = { mode: "expanded" }
    const PRESETS = {
        hidden: () => ({ mode: "hidden", rec: true }),
        idle: () => ({}),
        empty: () => OPEN,
        listening: () => ({ rec: true }),
        title: () => ({ mode: "expanded", rec: true, titleAsk: true, titleDraft: "Stanford CS229: Lecture 4" }),
        "title-auto": () => ({ mode: "expanded", rec: true, title: "Stanford CS229: Lecture 4", titleSaved: true, titleAuto: true }),
        "title-edit": () => ({ mode: "expanded", rec: true, title: "Stanford CS229: Lecture 4", titleSaved: true, titleAuto: true, titleEditing: true, titleDraft: "Stanford CS229: Lecture 4" }),
        session: () => ({ mode: "expanded", rec: true, titleSaved: true, title: "Stanford CS229: Lecture 4", topics: T(2) }),
        stopped: () => ({ topics: T(3) }),
        ended: () => ({ mode: "expanded", titleSaved: true, title: "Stanford CS229: Lecture 4", topics: T(3) }),
        access: () => ({ mode: "expanded", status: "access" }),
        "offline-start": () => ({ mode: "expanded", status: "offline-start" }),
        starting: () => ({ mode: "expanded", busy: true }),
        "no-sound": () => ({ mode: "expanded", rec: true, status: "silent", titleSaved: true, title: "Stanford CS229: Lecture 4" }),
        unheard: () => ({ mode: "expanded", rec: true, status: "unheard" }),
        paused: () => ({ rec: true, status: "paused" }),
        offline: () => ({ mode: "expanded", rec: true, status: "offline", topics: T(2) }),
        "quiz-trouble": () => ({ mode: "expanded", rec: true, status: "quiz_trouble", topics: T(2) }),
        "missing-audio": () => ({ mode: "expanded", rec: true, status: "missing_audio", topics: T(2) }),
        making: () => ({ mode: "expanded", rec: true, status: "making", topics: T(2) }),
        asking: () => ({ mode: "expanded", rec: true, status: "making", asking: true, topics: T(2) }),
        "too-early": () => ({ mode: "expanded", rec: true, titleSaved: true, title: "Stanford CS229: Lecture 4", askFrom: performance.now() + 25000 }),
        "nothing-new": () => ({ mode: "expanded", rec: true, topics: T(2), askNote: askNotes.empty }),
        lost: () => ({ mode: "expanded", rec: true, status: "lost", topics: T(2) }),
        signin: () => ({ mode: "expanded", signedOut: true }),
        waiting: () => Object.assign({ rec: true, topics: T(3) }, quizAt(1, A.slice(0, 1))),
        question: () => Object.assign({ mode: "expanded", rec: true, topics: T(3) }, quizAt(0, [])),
        answered: () => Object.assign({ mode: "expanded", rec: true, topics: T(3) }, answeredAt(0, A.slice(0, 1))),
        short: () => Object.assign({ mode: "expanded", rec: true, topics: T(3) }, quizAt(2, A.slice(0, 2)), { text: A[2] }),
        graded: () => Object.assign({ mode: "expanded", rec: true, topics: T(3) }, answeredAt(2, A)),
        done: () => Object.assign({ mode: "expanded", rec: true, topics: T(3) }, answeredAt(2, A), { view: "done" }),
        // these two start a countdown once the page is up (see the bottom of this file)
        countdown: () => ({ rec: true, topics: T(2) }),
        "countdown-panel": () => ({ mode: "expanded", rec: true, titleSaved: true, title: "Stanford CS229: Lecture 4", topics: T(2) }),
    }

    const preset = PRESETS[params.get("preset")]
    let S = Object.assign({}, BASE, preset ? preset() : {})
    let sessionStart = Date.now()
    let timers = []
    let countdownTimer = null   // ticks the countdown; kept apart from timers, which stopping clears
    let snoozed = null          // the quiz waiting behind "Later", so "Quiz me now!" can open it
    let askTimer = null         // gives up waiting for a quiz that was asked for
    let lockTimer = null        // counts down until "Quiz me now!" unlocks
    let snoozeTimer = null      // brings a snoozed quiz back
    let statusTimer = null      // checks for silence and failed uploads while listening
    let quizClosedAt = 0        // the video was paused until then, so that silence doesn't count
    let titleAskTimer = null    // offers the title box if nothing is detected
    let titleTimer = null       // looks for the playing video's title early in a session

    // the island: built once and kept, so its size can animate; render() fills band and content
    const root = document.getElementById("root")
    root.innerHTML = `<div class="island" id="island">
        <div class="clip"><div class="band" id="band"></div><div class="content" id="content"></div></div>
        <div class="catch" id="catch"></div>
    </div>`
    const island = document.getElementById("island")
    const band = document.getElementById("band")
    const content = document.getElementById("content")
    const catcher = document.getElementById("catch")

    function set(patch) {
        S = Object.assign({}, S, patch)
        render()
    }

    // ------------------------------------------------------------ helpers

    const esc = (s) => String(s == null ? "" : s)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&#39;")

    const svg = (n, body, extra = "") =>
        `<svg width="${n}" height="${n}" viewBox="0 0 24 24" ${extra} aria-hidden="true">${body}</svg>`
    const stroke = (w) => `fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"`

    const ICON = {
        mic: svg(14, '<path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z"/><path d="M19 11a7 7 0 0 1-14 0"/><path d="M12 18v3"/>', stroke(2)),
        stop: svg(12, '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/>'),
        play: svg(10, '<path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" fill="currentColor"/>'),
        pause: svg(10, '<rect x="6" y="5" width="4" height="14" rx="1.2" fill="currentColor"/><rect x="14" y="5" width="4" height="14" rx="1.2" fill="currentColor"/>'),
        down: svg(14, '<path d="M6 9l6 6 6-6"/>', stroke(2.2)),
        up: svg(14, '<path d="M6 15l6-6 6 6"/>', stroke(2.2)),
        arrow: svg(14, '<path d="M5 12h14M13 6l6 6-6 6"/>', stroke(2.2)),
        check: (n) => svg(n, '<path d="M5 12.5l4.5 4.5L19 7.5"/>', stroke(3)),
        x: (n) => svg(n, '<path d="M7 7l10 10M17 7L7 17"/>', stroke(3)),
        half: (n) => svg(n, '<circle cx="12" cy="12" r="7.5" fill="none" stroke="currentColor" stroke-width="2.6"/><path d="M12 4.5a7.5 7.5 0 0 0 0 15z" fill="currentColor"/>'),
        dash: (n) => svg(n, '<path d="M7 12h10"/>', stroke(3)),
    }
    const wave = (live) => `<span class="wave ${live ? "live" : "off"}" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>`
    // the countdown ring drains over the whole countdown. The band is rebuilt every second, so
    // the animation starts each time with a negative delay: already as far along as the clock
    const ring = () => {
        const elapsed = (Date.now() - S.soon.start) / 1000
        return `<svg class="ring" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <circle class="ring-track" cx="8" cy="8" r="6"/>
            <circle class="ring-fill" cx="8" cy="8" r="6" style="animation-duration: ${COUNTDOWN_S}s; animation-delay: -${elapsed}s"/>
        </svg>`
    }
    const canSnooze = () => S.soon && S.soon.snoozes < MAX_SNOOZES

    const lastTopic = () => (S.topics.length ? S.topics[S.topics.length - 1].name : "")
    const inQuiz = () => S.view !== "session"
    const remaining = () => S.quiz.length - S.results.length
    const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`
    const fmtElapsed = (ms) => {
        const s = Math.max(0, Math.floor(ms / 1000))
        return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0")
    }

    // how one answer went, for the feedback box and the results rows
    function verdict(attempt, { mc = false, skipped = false } = {}) {
        if (!attempt) {
            return {
                cls: "neutral", icon: ICON.dash, title: "Couldn't reach the server", short: "Not saved",
                body: "Your answer wasn't saved. This question will come back in a later quiz.",
            }
        }
        if (!attempt.graded) {
            return { cls: "neutral", icon: ICON.dash, title: "Couldn't grade this one", short: "Not graded", body: "Your answer was saved." }
        }
        // multiple choice: the marked options already say it all
        const body = mc ? "" : attempt.feedback
        if (attempt.is_correct) return { cls: "ok", icon: ICON.check, title: "Correct", short: "Correct", body }
        if (attempt.score > 0) return { cls: "partial", icon: ICON.half, title: "Partly right", short: "Partly", body }
        return { cls: "miss", icon: ICON.x, title: skipped ? "Skipped" : "Not quite", short: "Review", body }
    }

    // #25: the change from the server's rating, rounded first so the numbers shown always add up
    function ratingChange(attempt) {
        if (!attempt || attempt.elo_after == null) return null
        const before = Math.round(attempt.elo_before)
        const after = Math.round(attempt.elo_after)
        return { delta: after - before, after, calibrating: !!attempt.calibrating }
    }

    function deltaView(delta) {
        const cls = delta > 0 ? "up" : delta < 0 ? "down" : ""
        const text = delta > 0 ? `+${delta}` : delta < 0 ? `−${-delta}` : "±0"
        return `<span class="delta ${cls}">${text}</span>`
    }

    // ------------------------------------------------------------ views

    // the wings on either side of the notch: status on the left, waveform on the right
    function bandView() {
        let text
        // the video is paused during a quiz, so the waveform rests too (still listening, though)
        const status = STATUS[S.status]
        let right = wave(S.rec && !inQuiz() && (!status || status.wave))
        if (S.soon) {
            // the number is its own element, rebuilt each second, so its pop animation replays
            text = `<span class="wing-text accent">Quiz in <span class="tick">${S.soon.left}</span></span>`
            const later = canSnooze() ? `<button type="button" class="wing-later" data-action="snooze">Later</button>` : ""
            right = `${later}${ring()}`
        } else if (inQuiz() && S.mode !== "expanded") {
            text = S.view === "done"
                ? `<span class="wing-text accent">Results ready</span>`
                : `<span class="wing-text accent">Quiz · ${remaining()} left</span>`
        } else if (S.busy) {
            text = `<span class="wing-text muted">${S.rec ? "Stopping…" : "Starting…"}</span>`
        } else if (status) {
            text = `<span class="wing-text ${status.calm ? "muted" : "warn"}">${status.bar}</span>`
        } else if (S.rec) {
            text = `<span class="wing-text">Listening</span>`
        } else if (S.topics.length) {
            text = `<span class="wing-text muted">Stopped</span>`
        } else {
            text = `<span class="wing-text">Frizz</span>`
        }
        // play / pause starts or stops listening; its own action, so it doesn't step the island
        const label = S.rec ? "Stop listening" : "Start listening"
        const toggle = `<button type="button" class="wing-btn ${S.rec ? "on" : ""}" data-action="toggleRec" aria-label="${label}" title="${label}" ${S.busy ? "disabled" : ""}>${S.rec ? ICON.pause : ICON.play}</button>`
        return `<div class="wing left">${toggle}${text}</div><div class="notch-gap"></div><div class="wing right">${right}</div>`
    }

    // the panel's top row; the wings above it show the status and the play/pause toggle
    function headView() {
        return `<div class="head">
            <span class="brand">Frizz</span>
            <span class="spacer"></span>
            <button type="button" class="icon-btn" data-action="collapse" aria-label="Minimize" title="Minimize">${ICON.up}</button>
        </div>`
    }

    function errorView() {
        return S.error ? `<div class="error" role="alert">${esc(S.error)}</div>` : ""
    }

    // optional video title (#25): offered while listening, until typed and saved or the first quiz.
    // A detected title is already saved but stays here, so a wrong guess can be fixed.
    // Only shown when it's needed: nothing was detected, or "Edit" was clicked. Never taken away
    // from someone who's typing in it.
    function titleView() {
        const offer = S.titleAsk && !S.titleSaved && !S.titleDone
        if (!S.rec || !(offer || S.titleEditing || S.titleDraft.trim())) return ""
        const can = S.titleDraft.trim().length > 0 && !S.titleSaving
        const hint = S.titleEditing && S.titleAuto ? "Detected from your browser." : "Helps name concepts the way a course would."
        return `<div class="card pad">
            <div class="meta">
                <div class="eyebrow">Video title · optional</div>
                <button type="button" class="link-btn" data-action="closeTitle" aria-label="Close" title="Close" ${S.titleSaving ? "disabled" : ""}>${ICON.x(12)}</button>
            </div>
            <div class="title-row">
                <input id="title-input" type="text" maxlength="300" placeholder="Paste the lecture or video title" value="${esc(S.titleDraft)}" ${S.titleSaving ? "disabled" : ""}>
                <button type="button" class="btn btn-white btn-sm" id="title-save" data-action="saveTitle" ${can ? "" : "disabled"}>${S.titleSaving ? "Saving…" : "Save"}</button>
            </div>
            <div class="hint ${S.titleError ? "warn" : ""}">${esc(S.titleError || hint)}</div>
        </div>`
    }

    // with the panel open, the countdown also shows at the top of it, with both choices spelled out
    function soonView() {
        if (!S.soon) return ""
        const later = canSnooze() ? `<button type="button" class="btn btn-white" data-action="snooze">Later</button>` : `<span></span>`
        return `<div class="card pad soon-card">
            <div class="eyebrow">Quiz in <span class="tick">${S.soon.left}</span></div>
            <div class="lead">${esc(S.soon.topic || "Quick check")}</div>
            <div class="actions">${later}<button type="button" class="btn btn-blue" data-action="quizNow">Start now ${ICON.arrow}</button></div>
        </div>`
    }

    // the bar's status, spelled out
    function statusView() {
        const status = STATUS[S.status]
        if (!status) return ""
        const settings = status.settings
            ? `<div><button type="button" class="btn btn-white btn-sm" data-action="openSettings">Open Settings</button></div>`
            : ""
        return `<div class="card pad" role="status">
            <div class="eyebrow ${status.calm ? "" : "warn"}">${status.bar}</div>
            <div class="copy">${status.text}</div>${settings}
        </div>`
    }

    // first launch, or the code was rejected (#78)
    function signinView() {
        const can = S.code.trim() && !S.codeSaving
        return `<div class="body"><div class="stack-12">
            <div class="lead">Welcome to Frizz</div>
            <div class="copy">Paste the access code you were given to get started.</div>
            <div class="title-row">
                <input id="code-input" type="password" aria-label="Access code" placeholder="frz_…" value="${esc(S.code)}">
                <button type="button" class="btn btn-white btn-sm" id="code-save" data-action="submitCode" ${can ? "" : "disabled"}>${S.codeSaving ? "Checking…" : "Continue"}</button>
            </div>
            ${S.codeError ? `<div class="hint warn" role="alert">${esc(S.codeError)}</div>` : ""}
        </div></div>`
    }

    // "Quiz me now!" (#92) and stop share a row to keep the panel short. No quiz button during a
    // countdown, which has its own "Start now". Stop is secondary (white) so it doesn't compete
    // with the quiz, and is here because the wing's pause button is small and far up. It hides
    // while a requested quiz is being made (the wing's button still stops)
    const askLeft = () => Math.ceil((S.askFrom - performance.now()) / 1000)   // seconds; 0 or less: unlocked

    function listeningButtons() {
        const stop = `<button type="button" class="btn btn-white btn-lg" data-action="toggleRec" ${S.busy ? "disabled" : ""}>${ICON.stop}Stop listening</button>`
        if (S.soon) return stop
        const left = askLeft()
        const note = left > 0 ? askNotes.too_early(left) : S.askNote || "Quizzes also start on their own as topics wrap up."
        return `<div class="stack-8">
            <div class="btn-row">
                <button type="button" class="btn btn-blue btn-lg" data-action="quizMe" ${S.asking || S.busy || left > 0 ? "disabled" : ""}>${S.asking ? "Making your quiz…" : "Quiz me now!"}</button>
                ${S.asking ? "" : stop}
            </div>
            <div class="center-note" id="ask-note">${note}</div>
        </div>`
    }

    function sessionView() {
        if (!S.rec && !S.topics.length) {
            return `<div class="body"><div class="stack-12">
                ${statusView()}
                <div class="lead">${S.busy ? "Getting ready to listen" : "Ready when you are"}</div>
                <div class="copy">Play a lecture or video. Frizz listens, notices when the topic changes, and pauses the video for a short quiz.</div>
                <button type="button" class="btn btn-blue btn-lg" data-action="toggleRec" ${S.busy ? "disabled" : ""}>${ICON.mic}Start listening</button>
                ${errorView()}
            </div></div>`
        }

        const heading = S.rec
            ? { eyebrow: "Now", title: S.titleSaved ? S.title : "Listening…" }
            : { eyebrow: "Session ended", title: S.titleSaved ? S.title : plural(S.topics.length, "quiz", "quizzes") }
        const note = S.rec && !S.topics.length ? `<div class="copy">The first quiz comes after a few minutes.</div>` : ""

        // while a quiz is being made, the "Making quiz" card takes this spot
        const making = S.rec && (S.asking || S.status === "making")
        const edit = S.rec && S.titleSaved && !S.titleEditing ? `<button type="button" class="link-btn" data-action="editTitle">Edit</button>` : ""
        const now = making ? "" : `<div class="stack-4"><div class="meta"><div class="eyebrow">${heading.eyebrow}</div>${edit}</div><div class="title">${esc(heading.title)}</div>${note}</div>`

        const rows = S.topics.map((t) =>
            `<div class="row"><span class="time">${esc(t.time)}</span><span class="name">${esc(t.name)}</span><span class="hint">${esc(t.score || "In progress")}</span></div>`
        ).join("")
        const topics = S.topics.length ? `<div class="card"><div class="eyebrow">Topics this session</div>${rows}</div>` : ""

        const cta = S.rec
            ? listeningButtons()
            : `<button type="button" class="btn btn-blue btn-lg" data-action="toggleRec" ${S.busy ? "disabled" : ""}>${ICON.mic}Start a new session</button>`

        return `<div class="body">
            ${soonView()}${statusView()}
            ${now}
            ${titleView()}${topics}${cta}${errorView()}
        </div>`
    }

    function optionState(label) {
        if (!S.checked) return S.picked === label ? "picked" : ""
        const a = S.result
        if (!a || !a.graded) return label === S.picked ? "picked" : "dim"
        if (label === a.answer_key) return "right"
        return label === S.picked ? "wrong" : "dim"
    }

    function ratingView(attempt) {
        const r = ratingChange(attempt)
        if (!r) return ""
        return `<div class="fb-rating">
            <span class="concept">${esc(attempt.concept)}</span>${deltaView(r.delta)}<span class="to">→ ${r.after}</span>
            ${r.calibrating ? `<span class="tag">calibrating</span>` : ""}
        </div>`
    }

    function quizView() {
        const q = S.quiz[S.q]
        if (!q) return ""
        const n = S.quiz.length
        const mc = q.question_type === "multiple_choice" && Array.isArray(q.options)
        const segs = S.quiz.map((_, i) => {
            const on = i < S.q || (i === S.q && S.checked)
            const cur = i === S.q && !S.checked
            return `<i class="${on ? "on" : cur ? "cur" : ""}"></i>`
        }).join("")

        let input
        if (mc) {
            input = `<div class="options">${q.options.map((label, i) => {
                const st = optionState(label)
                const mark = st === "right" ? ICON.check(12) : st === "wrong" ? ICON.x(12) : "ABCD".charAt(i)
                return `<button type="button" class="opt ${st}" data-action="pick" data-i="${i}" ${S.checked || S.grading ? "disabled" : ""}><span class="mark">${mark}</span><span>${esc(label)}</span></button>`
            }).join("")}</div>`
        } else {
            input = `<label class="answer"><span>Your answer</span>
                <textarea id="answer" placeholder="Type a sentence…" ${S.checked || S.grading ? "disabled" : ""}>${esc(S.text)}</textarea></label>`
        }

        let fb = ""
        if (S.checked) {
            const last = S.results[S.results.length - 1]
            const v = verdict(S.result, { mc, skipped: last && last.answer === "" })
            fb = `<div class="feedback ${v.cls}" role="status">
                <div class="fb-title">${v.icon(14)}${esc(v.title)}</div>
                ${v.body ? `<div class="fb-body">${esc(v.body)}</div>` : ""}
                ${ratingView(S.result)}
            </div>`
        }

        let actions
        if (S.checked) {
            actions = `<span></span><button type="button" class="btn btn-blue" data-action="next">${S.q < n - 1 ? "Next" : "See results"} ${ICON.arrow}</button>`
        } else if (mc) {
            actions = `<button type="button" class="btn btn-white" data-action="skip" ${S.grading ? "disabled" : ""}>Skip</button>
                <span class="hint">${S.grading ? "Checking…" : "Pick one to check"}</span>`
        } else {
            const can = S.text.trim().length > 0 && !S.grading
            actions = `<button type="button" class="btn btn-white" data-action="skip" ${S.grading ? "disabled" : ""}>Skip</button>
                <span class="right"><span class="hint">Enter ↵</span>
                <button type="button" class="btn btn-blue" id="check-btn" data-action="checkShort" ${can ? "" : "disabled"}>${S.grading ? "Checking…" : "Check"}</button></span>`
        }

        return `<div class="body">
            <div class="stack-8">
                <div class="meta"><span class="eyebrow">${esc(S.topic)}</span><span class="hint">${S.q + 1} / ${n}</span></div>
                <div class="progress" aria-hidden="true">${segs}</div>
            </div>
            <div class="question">${esc(q.prompt)}</div>
            ${input}${fb}
            <div class="actions">${actions}</div>
        </div>`
    }

    function doneView() {
        const n = S.results.length
        const right = S.results.filter((r) => r.attempt && r.attempt.is_correct).length
        const msg = right === n ? "Perfect run" : right >= n - 1 ? "Solid, one to review" : "Worth another pass"
        const rows = S.results.map(({ question, attempt, answer }) => {
            const v = verdict(attempt, { mc: question.question_type === "multiple_choice", skipped: answer === "" })
            const r = ratingChange(attempt)
            const end = r
                ? `${deltaView(r.delta)}<span class="to">→ ${r.after}</span>`
                : `<span class="hint">${v.short}</span>`
            return `<div class="row"><span class="res-icon ${v.cls}">${v.icon(11)}</span>
                <span class="name">${esc((attempt && attempt.concept) || S.topic)}</span><span class="row-end">${end}</span></div>`
        }).join("")
        return `<div class="body">
            <div class="score-row">
                <div class="stack-4"><span class="eyebrow">Quiz complete</span><span class="lead">${msg}</span></div>
                <span class="score">${right}/${n}</span>
            </div>
            <div class="card"><div class="eyebrow">Mastery</div>${rows}</div>
            <button type="button" class="btn btn-blue btn-lg" data-action="finish">${S.rec ? "Back to listening" : "Done"} ${ICON.arrow}</button>
        </div>`
    }

    function panelView() {
        // an open quiz comes first: the code screen waits until it's finished
        const body = S.view === "quiz" ? quizView() : S.view === "done" ? doneView() : S.signedOut ? signinView() : sessionView()
        return `<section class="panel" aria-label="Frizz">
            ${headView()}
            ${body}
            <div class="foot">
                <span class="keys"><kbd>⌘</kbd><kbd>⇧</kbd><kbd>K</kbd> back</span>
                <span>Click the bar above to hide</span>
            </div>
        </section>`
    }

    const KEEP_FOCUS = ["answer", "title-input", "code-input"]

    function render() {
        const active = document.activeElement
        const keep = active && KEEP_FOCUS.includes(active.id) ? active.id : null
        const open = S.mode === "expanded"

        island.className = `island mode-${S.mode}${(inQuiz() && !open) || S.soon ? " ready" : ""}`
        // collapsed, a click anywhere on the island steps the mode; open, only the top row does,
        // so clicks in the panel stay with its buttons. During a countdown, a click starts the
        // quiz instead (stepping could hide the countdown)
        const click = S.soon ? "quizNow" : "step"
        if (open) island.removeAttribute("data-action")
        else island.dataset.action = click
        band.dataset.action = click
        band.innerHTML = bandView()
        // the panel stays rendered while collapsed, so it's still there as the island shrinks
        // over it; inert keeps it out of clicks and keyboard focus
        content.innerHTML = panelView()
        content.inert = !open
        fitIsland()
        reportIsland()   // the catch strip comes and goes with the mode

        // a rebuild drops focus: give it back to the field being typed in, or to the next step
        const field = keep && open && document.getElementById(keep)
        if (field && !field.disabled) {
            field.focus()
            field.setSelectionRange(field.value.length, field.value.length)
        } else if (open && S.view === "quiz") {
            const target = S.checked ? root.querySelector('[data-action="next"]') : document.getElementById("answer")
            if (target && !target.disabled) target.focus()
        }
    }

    // open, the island is as tall as the wings plus the panel; CSS animates the change
    function fitIsland() {
        const open = S.mode === "expanded"
        island.style.setProperty("--panel-h", open ? `${content.offsetHeight}px` : "0px")
    }
    new ResizeObserver(fitIsland).observe(content)

    // Electron: tell main where the island is, so it catches clicks only there. The area is the
    // island plus its invisible .catch area (styles.css): collapsed, a strip below the shape, so
    // the notch can be clicked without pushing the cursor to the top edge (which brings down a
    // hidden menu bar); hidden, also where the wings would be, since the notch alone is tiny.
    function reportIsland() {
        if (!window.api) return
        const a = island.getBoundingClientRect()
        const c = catcher.getBoundingClientRect()   // zero-size when open (display: none)
        const box = c.width === 0 ? a : {
            left: Math.min(a.left, c.left), top: Math.min(a.top, c.top),
            right: Math.max(a.right, c.right), bottom: Math.max(a.bottom, c.bottom),
        }
        window.api.islandRect({ x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top })
    }
    // fires on every size change, including each frame of an animation and the hover bulge
    new ResizeObserver(reportIsland).observe(island)
    new ResizeObserver(reportIsland).observe(catcher)

    // ------------------------------------------------------------ actions

    // the state change for a new mode; opening the panel remembers where it was opened from
    function modePatch(mode) {
        return mode === "expanded" && S.mode !== "expanded" ? { mode, back: S.mode } : { mode }
    }

    function goTo(mode) {
        set(modePatch(mode))
        if (mode === "expanded" && !DEMO) window.api.focus()   // so the panel can be typed in
    }

    const NEXT = { hidden: "island", island: "expanded", expanded: "hidden" }
    // during a countdown, closing never goes all the way to hidden, where the countdown can't be seen
    const closePanel = () => set({ mode: S.soon && S.back === "hidden" ? "island" : S.back })

    function clearTimers() {
        timers.forEach(clearTimeout)
        timers = []
    }

    function later(ms, fn) {
        timers.push(setTimeout(fn, ms))
    }

    async function startListening() {
        // a new session: forget the last one's topics, title and any quiz still counting down or
        // snoozed, and open the panel for the title box
        cancelCountdown()
        clearInterval(titleTimer)
        set(Object.assign(modePatch("expanded"), { busy: true, error: "", status: null, asking: false, askNote: "", askFrom: 0, topics: [], title: "", titleDraft: "", titleAsk: false, titleEditing: false, titleDone: false, titleSaved: false, titleAuto: false, titleError: "" }))
        if (DEMO) {
            sessionStart = Date.now()
            set({ busy: false, rec: true })
            later(4000, () => announceQuiz(DEMO_QUIZ.topic, DEMO_QUIZ.questions))
            return
        }
        const problem = await start()   // renderer.js: logs its own errors and leaves no session on failure
        if (!problem) {
            sessionStart = Date.now()
            log("Recording started")
            set({ busy: false, rec: true })
            lockAsking(ASK_LOCK_MS)
            watchTitle(currentSessionId())
            watchStatus()
        } else {
            log(`Recording failed to start: ${problem}`)
            if (S.signedOut) set({ busy: false })   // the code screen already explains it
            else if (problem === "error") set({ busy: false, error: "Couldn't start listening. Try again in a minute." })
            else set({ busy: false, status: problem === "offline" ? "offline-start" : problem })
        }
    }

    // renders only when the status changes. During a quiz or its countdown silence is expected,
    // so only the upload problems count.
    function watchStatus() {
        clearInterval(statusTimer)
        quizClosedAt = 0
        statusTimer = setInterval(() => {
            if (inQuiz() || S.soon || S.asking) quizClosedAt = performance.now()
            const status = captureStatus(quizClosedAt)
            if (status === S.status) return
            log(`status: ${status || "listening"}`)
            // the first quiz decides the course, so a title helps much less from here on
            set(status === "making" ? { status, titleDone: true } : { status })
        }, STATUS_MS)
    }

    async function stopListening() {
        // before stop(): resuming needs to hear whether it's playing again already
        if (S.asking && !DEMO) quiz.onQuizDone()
        set({ busy: true })
        clearTimers()
        clearInterval(titleTimer)
        clearTimeout(titleAskTimer)
        clearInterval(statusTimer)
        clearTimeout(askTimer)
        clearInterval(lockTimer)
        if (!DEMO) {
            await stop()   // renderer.js: flushes the last audio and ends the session
            log("Recording stopped")
        }
        set({ busy: false, rec: false, status: null, asking: false, askNote: "" })
    }

    function toggleRec() {
        if (S.busy) return
        if (S.signedOut && !S.rec) return goTo("expanded")   // to the code screen
        return S.rec ? stopListening() : startListening()
    }

    // questions are ready. A quiz the user asked for and is waiting on opens right away
    function quizReady(topic, questions) {
        if (S.asking) openQuiz(topic, questions)
        else announceQuiz(topic, questions)
    }

    // push, not pull: a ready quiz announces itself with a countdown, then opens on its own and
    // pauses the video, so it can't be ignored. From hidden, the island grows out so the
    // countdown shows; from is remembered so the quiz returns there when it's done.
    function announceQuiz(topic, questions, snoozes = 0) {
        quiz.open = true   // quiz.js stops polling: this quiz is taken
        clearInterval(countdownTimer)
        const from = S.mode
        set({
            askNote: "", titleDone: true,
            soon: { topic, questions, left: COUNTDOWN_S, start: Date.now(), from, snoozes },
            mode: from === "hidden" ? "island" : from,
        })
        countdownTimer = setInterval(tick, 1000)
    }

    function tick() {
        if (!S.soon) return clearInterval(countdownTimer)
        const left = S.soon.left - 1
        if (left > 0) set({ soon: Object.assign({}, S.soon, { left }) })
        else quizNow()
    }

    // the countdown ran out, or the island / "Start now" was clicked
    function quizNow() {
        if (!S.soon) return
        clearInterval(countdownTimer)
        openQuiz(S.soon.topic, S.soon.questions, S.soon.from)
    }

    // "Later": put the island back how it was, and bring the same quiz back in SNOOZE_MS.
    // quiz.open stays true, so polling doesn't announce it again in the meantime
    function snooze() {
        if (!canSnooze()) return
        clearInterval(countdownTimer)
        const { topic, questions, from, snoozes } = S.soon
        set({ soon: null, mode: from === "hidden" && S.mode === "island" ? "hidden" : S.mode })
        log(`quiz snoozed for ${SNOOZE_MS / 1000} s`)
        if (!DEMO) quiz.onQuizDone()   // "Quiz me now!" had paused the video
        snoozed = { topic, questions, snoozes }
        snoozeTimer = setTimeout(unsnooze, SNOOZE_MS)
    }

    function unsnooze() {
        clearTimeout(snoozeTimer)
        snoozeTimer = null
        announceQuiz(snoozed.topic, snoozed.questions, snoozed.snoozes + 1)
    }

    // gray out "Quiz me now!" for ms, counting down under it
    function lockAsking(ms) {
        clearInterval(lockTimer)
        set({ asking: false, askNote: "", askFrom: performance.now() + ms })
        lockTimer = setInterval(() => {
            const left = askLeft()
            if (left > 0) {
                // only the text: re-rendering every second would disturb whatever is being typed
                const note = document.getElementById("ask-note")
                if (note) note.textContent = askNotes.too_early(left)
                return
            }
            clearInterval(lockTimer)
            set({ askFrom: 0 })
        }, 1000)
    }

    // the quiz that was asked for isn't coming: say why, and let the video play on
    function noQuiz(reason) {
        clearTimeout(askTimer)
        set({ asking: false, askNote: askNotes[reason] || "" })
        quiz.onQuizDone()
    }

    // "Quiz me now!": the quiz arrives like any other, through quiz.onPending, but opens without
    // a countdown (quizReady)
    async function quizMe() {
        if (S.asking || S.soon || !S.rec || askLeft() > 0) return
        if (snoozeTimer) {   // there's already one waiting behind "Later"
            clearTimeout(snoozeTimer)
            snoozeTimer = null
            return openQuiz(snoozed.topic, snoozed.questions)
        }
        clearTimeout(askTimer)
        set({ asking: true, askNote: "" })
        if (DEMO) return later(3000, () => quizReady(DEMO_QUIZ.topic, DEMO_QUIZ.questions))
        const sessionId = currentSessionId()
        let reply
        try {
            reply = await requestQuiz()   // quiz.js
        } catch (err) {
            log(err.message)
            reply = { status: "error" }
        }
        if (!S.rec || S.busy || currentSessionId() !== sessionId) return   // stopped meanwhile
        log(`quiz requested: ${reply.status}`)
        if (reply.status === "started" || reply.status === "in_progress") {
            if (!S.asking) return   // it arrived already
            set({ titleDone: true })
            quiz.onQuizShown()      // media.js pauses the video now, not when the quiz opens
            askTimer = setTimeout(() => noQuiz("failed"), ASK_GIVE_UP_MS)
            return
        }
        // the server has less audio than we thought (slow uploads): lock again for what's missing
        if (reply.status === "too_early") lockAsking(reply.seconds_left * 1000)
        else set({ asking: false, askNote: askNotes[reply.status] })
    }

    // drop a countdown or a snoozed quiz without opening it (a new session is starting)
    function cancelCountdown() {
        clearInterval(countdownTimer)
        clearTimeout(snoozeTimer)
        if (S.soon || snoozeTimer) {
            quiz.open = false
            if (!DEMO) quiz.onQuizDone()   // the video may be paused for it already
        }
        snoozeTimer = null
        if (S.soon) S = Object.assign({}, S, { soon: null })
    }

    // from: the mode before the countdown; the quiz returns there when it's done
    function openQuiz(topic, questions, from = S.mode) {
        quiz.open = true   // quiz.js stops polling: this quiz is taken
        clearTimeout(askTimer)
        const name = topic || "Quick check"
        set({
            mode: "expanded", back: from === "expanded" ? S.back : from, soon: null,
            asking: false, askNote: "", titleDone: true,
            view: "quiz", topic: name, quiz: questions,
            topics: S.topics.concat([{ name, time: fmtElapsed(Date.now() - sessionStart), score: null }]),
            quizRow: S.topics.length,
            q: 0, picked: null, text: "", grading: false, checked: false, result: null, results: [],
        })
        if (!DEMO) {
            window.api.focus()       // so the answer can be typed right away
            quiz.onQuizShown()       // media.js pauses the video
        }
    }

    // every answer goes to the server, multiple choice included, so grading and ratings stay there
    async function submit(answer) {
        const q = S.quiz[S.q]
        if (!q || S.checked || S.grading) return
        set({ grading: true, picked: q.question_type === "multiple_choice" ? answer : null })
        let attempt
        if (DEMO) {
            await new Promise((done) => setTimeout(done, q.question_type === "multiple_choice" ? 250 : 900))
            attempt = demoGrade(q, answer)
        } else {
            attempt = await postAttempt(q.question_id, answer)
        }
        set({ grading: false, checked: true, result: attempt, results: S.results.concat([{ question: q, attempt, answer }]) })
    }

    function next() {
        if (S.q < S.quiz.length - 1) {
            set({ q: S.q + 1, picked: null, text: "", grading: false, checked: false, result: null })
            return
        }
        const right = S.results.filter((r) => r.attempt && r.attempt.is_correct).length
        const topics = S.topics.slice()
        if (topics[S.quizRow]) topics[S.quizRow] = Object.assign({}, topics[S.quizRow], { score: `${right}/${S.results.length}` })
        set({ view: "done", topics })
    }

    // results screen → back to the video, and to the mode the quiz interrupted
    async function finish() {
        quiz.open = false
        set({ view: "session", mode: S.signedOut ? "expanded" : S.back, quiz: [], results: [], checked: false, result: null, picked: null, text: "" })
        if (DEMO) {
            if (S.rec) later(8000, () => announceQuiz(DEMO_QUIZ.topic, DEMO_QUIZ.questions))
            return
        }
        await pollPending()                  // another quiz may already be waiting...
        if (!quiz.open) quiz.onQuizDone()    // ...if so, stay paused through it
    }

    async function submitCode() {
        const code = S.code.trim()
        if (!code || S.codeSaving) return
        set({ codeSaving: true, codeError: "" })
        const error = DEMO ? null : await signIn(code)   // renderer.js
        if (error) set({ codeSaving: false, codeError: error })
        else set({ codeSaving: false, signedOut: false, code: "", error: "" })
    }

    async function saveTitle() {
        const title = S.titleDraft.trim()
        const sessionId = DEMO ? "demo" : currentSessionId()
        if (!title || S.titleSaving || !sessionId) return
        set({ titleSaving: true, titleError: "" })
        try {
            if (!DEMO) await saveSessionTitle(sessionId, title)
            log(`title saved: ${title}`)
            set({ titleSaving: false, titleSaved: true, titleAuto: false, titleEditing: false, titleDraft: "", title })
        } catch (err) {
            log(err.message)
            set({ titleSaving: false, titleError: "Couldn't save the title. Try again." })
        }
    }

    function editTitle() {
        set({ titleEditing: true, titleDraft: S.title, titleError: "" })
        document.getElementById("title-input").select()
    }

    // the box's ✕: drop what was typed, and don't offer the box again (Edit still opens it)
    function closeTitle() {
        set({ titleEditing: false, titleDraft: "", titleDone: true, titleError: "" })
    }

    // Fill in the title from the browser (native/videotitle via main.js), so concepts get named
    // well even when nobody types one. A window playing sound ("sound") or on a video site ("site")
    // is used right away. The frontmost browser window ("front") is only a guess, and listening
    // often starts before the video does, so keep looking every TITLE_POLL_MS for a better match.
    // The first quiz can't come before the cooldown (TITLE_GIVE_UP_MS): by then, settle for the guess.
    const TITLE_POLL_MS = 10000
    const TITLE_ASK_MS = 20000        // no title by then: offer the box
    const TITLE_GIVE_UP_MS = 120000   // the server's gate_cooldown_s
    const TITLE_SOURCES = {
        sound: "the window playing sound",
        site: "a video site window",
        front: "the frontmost browser window (still looking for a better match)",
    }

    function watchTitle(sessionId) {
        clearInterval(titleTimer)
        clearTimeout(titleAskTimer)
        titleAskTimer = setTimeout(() => {
            if (S.rec && !S.titleSaved) set({ titleAsk: true })
        }, TITLE_ASK_MS)
        const started = Date.now()
        let lastSeen = null   // log what the checks find only when it changes, not every 10 s
        log("watching for the video title")
        const check = async () => {
            if (!S.rec || currentSessionId() !== sessionId) return clearInterval(titleTimer)
            const found = await window.api.videoTitle()
            const seen = found.title ? `${TITLE_SOURCES[found.source] || found.source}: "${found.title}"` : "no titled browser window"
            if (seen !== lastSeen) {
                log(`video title check: ${seen}`)
                lastSeen = seen
            }
            const giveUp = Date.now() - started >= TITLE_GIVE_UP_MS
            if (found.title && (found.source !== "front" || giveUp)) {
                clearInterval(titleTimer)
                await useDetectedTitle(sessionId, found.title)
            } else if (giveUp) {
                clearInterval(titleTimer)
                log("no video title detected")
            }
        }
        check()
        titleTimer = setInterval(check, TITLE_POLL_MS)
    }

    async function useDetectedTitle(sessionId, title) {
        // never replace what the user typed, saved or not
        if (S.titleDraft.trim() || S.titleSaved || S.titleSaving) return
        try {
            await saveSessionTitle(sessionId, title)
        } catch (err) {
            log(`detected title not saved: ${err.message}`)
            return
        }
        if (currentSessionId() !== sessionId || S.titleSaved || S.titleSaving || S.titleDraft.trim()) return   // stopped, or typed meanwhile
        log(`title detected: ${title}`)
        // the cursor is in the box already: leave it open, with what was found
        const typing = document.activeElement?.id === "title-input"
        set({ title, titleSaved: true, titleAuto: true, titleEditing: typing, titleDraft: typing ? title : "" })
    }

    // Cmd+Shift+K (from main.js): open the panel, or close it back to where it was opened from
    function onShortcut(name) {
        if (name !== "panel") return
        if (S.mode === "expanded") closePanel()
        else goTo("expanded")
    }

    const ACTIONS = {
        step: () => goTo(NEXT[S.mode]),
        collapse: closePanel,
        toggleRec,
        saveTitle,
        editTitle,
        closeTitle,
        submitCode,
        openSettings: () => { if (!DEMO) window.api.openRecordingSettings() },
        pick: (el) => {
            const q = S.quiz[S.q]
            if (q && q.options) submit(q.options[Number(el.dataset.i)])
        },
        checkShort: () => { if (S.text.trim()) submit(S.text.trim()) },
        skip: () => submit(""),   // graded as blank: wrong, and the feedback gives the answer
        next,
        finish,
        quizNow,
        quizMe,
        snooze,
    }

    root.addEventListener("click", (e) => {
        const el = e.target.closest("[data-action]")
        if (!el || el.disabled) return
        const fn = ACTIONS[el.dataset.action]
        if (fn) fn(el)
    })

    // typing updates state without a re-render, so the caret stays put
    root.addEventListener("input", (e) => {
        if (e.target.id === "answer") {
            S.text = e.target.value
            const btn = document.getElementById("check-btn")
            if (btn) btn.disabled = !S.text.trim() || S.grading
        } else if (e.target.id === "title-input") {
            S.titleDraft = e.target.value
            const btn = document.getElementById("title-save")
            if (btn) btn.disabled = !S.titleDraft.trim() || S.titleSaving
        } else if (e.target.id === "code-input") {
            S.code = e.target.value
            const btn = document.getElementById("code-save")
            if (btn) btn.disabled = !S.code.trim() || S.codeSaving
        }
    })

    document.addEventListener("keydown", (e) => {
        if (e.target.id === "answer" && e.key === "Enter" && !e.shiftKey) {
            e.preventDefault()
            ACTIONS.checkShort()
        } else if (e.target.id === "title-input" && e.key === "Enter") {
            saveTitle()
        } else if (e.target.id === "code-input" && e.key === "Enter") {
            submitCode()
        } else if (e.key === "Escape" && S.mode === "expanded") {
            closePanel()
        }
    })

    // ------------------------------------------------------------ Electron wiring

    // the notch's size sets the island's (CSS variables); without one, it floats as a capsule
    function useGeometry(g) {
        const css = document.documentElement.style
        css.setProperty("--notch-w", `${g.width}px`)
        css.setProperty("--notch-h", `${g.height}px`)
        document.body.classList.toggle("no-notch", !g.notch)
    }

    if (window.api) {
        window.api.geometry().then((g) => { if (g) useGeometry(g) })
        window.api.onShortcut(onShortcut)
    } else {
        useGeometry({ notch: params.get("nonotch") !== "1", width: 185, height: 32 })
        // demo: the same shortcuts, from the page itself
        document.addEventListener("keydown", (e) => {
            if (!e.metaKey || !e.shiftKey) return
            if (e.code !== "KeyK") return
            e.preventDefault()
            onShortcut("panel")
        })
    }

    if (!DEMO) {
        quiz.onPending = (pending) => quizReady(pending.topic, pending.questions)
        quiz.onNoQuestions = noQuiz
        capture.onEnded = () => {
            clearInterval(statusTimer)
            clearTimeout(askTimer)
            clearInterval(lockTimer)
            if (S.asking) quiz.onQuizDone()
            set({ rec: false, busy: false, status: null, asking: false, askNote: "", error: "Listening stopped: the audio capture ended." })
        }
        auth.onSignedOut = () => {
            if (S.signedOut) return   // every failed upload lands here: show the screen once
            const patch = inQuiz() ? {} : modePatch("expanded")
            set(Object.assign(patch, { signedOut: true }))
            if (inQuiz()) return
            window.api.focus()
            document.getElementById("code-input").focus()
        }
    }

    render()
    if (!DEMO) checkSignIn()   // no code, or a rejected one, brings up the code screen
    if (params.get("preset") && params.get("preset").startsWith("countdown")) {
        announceQuiz(DEMO_QUIZ.topic, DEMO_QUIZ.questions)
    }
})()
