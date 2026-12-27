// Capture and the session API. The UI (app.js) calls start() / stop() and reads
// currentSessionId(); capture.onEnded tells it when the track died on its own.
// { url, token } from main.js: every call awaits the same promise. signIn replaces it.
let server = window.api.server()

// app.js sets onSignedOut to show the code screen
const auth = { onSignedOut: null }

// fetch for the Frizz API: takes a path ("/sessions"), adds the server URL and this device's
// token (#33). Returns the Response like fetch does; callers still check res.ok.
async function apiFetch(path, options = {}) {
    const { url, token } = await server
    const headers = { ...options.headers }
    if (token) {
        headers.Authorization = `Bearer ${token}`
    }
    let res
    try {
        res = await fetch(`${url}${path}`, { ...options, headers })
    } catch (err) {
        err.offline = true   // no answer at all, as opposed to an error from the server
        throw err
    }
    if (res.status === 401) {
        window.api.log("[auth] access code missing or rejected")
        // a request sent before a new code was entered can still fail late: ignore that one
        const current = await server
        if (auth.onSignedOut && current.token === token) { auth.onSignedOut() }
    }
    return res
}

// tests a pasted access code, and saves it only if the server accepts it (#78).
// Returns an error message to show, or null if it worked.
async function signIn(code) {
    const { url } = await server
    let res
    try {
        res = await fetch(`${url}/users/me`, { headers: { Authorization: `Bearer ${code}` } })
    } catch (err) {
        window.api.log(`[auth] server unreachable: ${err.message}`)
        return "Can't reach the server. Check your internet and try again."
    }
    if (res.status === 401) { return "That code didn't work. Check it and try again." }
    if (!res.ok) { return "Something went wrong on the server. Try again in a minute." }

    try {
        await window.api.saveToken(code)
    } catch (err) {
        window.api.log(`[auth] couldn't save the code: ${err.message}`)   // still works until the app quits
    }
    server = Promise.resolve({ url, token: code })
    return null
}

async function createSession() {
    const res = await apiFetch(`/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "system-audio" })
    })

    if (!res.ok) {
        throw new Error(`POST /sessions failed: ${res.status}`)
    }
    const session = await res.json()
    return session.session_id
}

async function endSession(sessionId) {
    const res = await apiFetch(`/sessions/${sessionId}/end`, { 
        method: "PATCH" 
    })
    if (!res.ok) {
        throw new Error(`PATCH end failed: ${res.status}`)
    }
}

// optional video title (#25): sent to question generation as LECTURE TITLE
async function saveSessionTitle(sessionId, title) {
    const res = await apiFetch(`/sessions/${sessionId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
    })
    if (!res.ok) {
        throw new Error(`PATCH title failed: ${res.status}`)
    }
}

const CHUNK = 16000 * 5
const UPLOAD_TIMEOUT_MS = 60000   // the server transcribes before it answers, so allow for a slow one
const RETRY_MS = 3000

async function uploadChunk(sessionId, seq, samples) {
    const res = await apiFetch(`/sessions/${sessionId}/chunks?seq=${seq}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: samples,
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    })
    if (res.ok) return

    const err = new Error(`chunk ${seq} failed: ${res.status}`)
    err.status = res.status
    if (res.status === 409) {
        const { detail } = await res.json().catch(() => ({}))
        // the server already has this chunk: an earlier try arrived, but its answer didn't
        if (detail === `expected seq ${seq + 1}`) return
        err.lost = true   // the server no longer has this session (it restarted)
    }
    throw err
}

// The server only takes chunks in order, so one that's skipped gets every later one rejected.
// Keep trying the same chunk until it goes through; the ones behind it wait in rec.uploads.
async function uploadInOrder(rec, seq, samples) {
    while (!rec.lost) {
        try {
            await uploadChunk(rec.sessionId, seq, samples)
            rec.failures = 0
            return
        } catch (err) {
            window.api.log(err.message)
            // stopping: don't hold up the stop by retrying; without this chunk the rest are useless
            if (err.lost || rec.stopping) rec.lost = true
            else if (err.status !== 401) rec.failures++   // 401 has its own screen, and waits for a new code
            if (rec.lost) return
            await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
        }
    }
}

// joins the small worklet batches into one array and empties the pile
function takePending(rec) {
    const out = new Float32Array(rec.pendingLen)
    let offset = 0
    for (const batch of rec.pending) {
        out.set(batch, offset)
        offset += batch.length
    }
    rec.pending = []
    rec.pendingLen = 0
    return out
}

// sends a chunk only after the previous finishes
function queueUpload(rec, samples) {
    const seq = rec.seq++
    rec.uploads = rec.uploads.then(() => uploadInOrder(rec, seq, samples))
}


// #20: is something playing right now? Read by media.js before pressing ⏯, which is a toggle.
// A paused video sends digital silence, so any batch above the floor means "playing".
const LOUD_FLOOR = 0.0003          // same RMS floor as the server's silence gate (stt/silence.py)
const AUDIBLE_WINDOW_MS = 1500     // speech has short gaps, so look back a little
let lastLoudAt = 0

function batchRms(samples) {
    let sum = 0
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i]
    return Math.sqrt(sum / samples.length)
}

function isAudible() {
    return recording !== null && performance.now() - lastLoudAt < AUDIBLE_WINDOW_MS
}

const OFFLINE_AFTER = 3        // failed uploads in a row before calling it offline
const NO_SOUND_MS = 20000
const PAUSED_MS = 120000

// what's wrong with the recording, or null: a key of STATUS in app.js, most serious first.
// quietFrom: don't count silence from before this time (the video is paused during a quiz).
function captureStatus(quietFrom = 0) {
    if (!recording) return null
    const { rec } = recording
    if (rec.lost) return "lost"
    if (rec.failures >= OFFLINE_AFTER) return "offline"
    if (quiz.status && quiz.status !== "making") return quiz.status   // from the server (quiz.js)
    const quiet = performance.now() - Math.max(lastLoudAt, rec.startedAt, quietFrom)
    if (quiet < NO_SOUND_MS) return quiz.status
    if (lastLoudAt === 0) return "unheard"   // nothing since the start: maybe a permission, not a pause
    return quiet < PAUSED_MS ? "silent" : "paused"
}

let recording = null

const capture = {
    onEnded: () => {},   // set by app.js: capture stopped without the user asking
}

function currentSessionId() {
    return recording ? recording.sessionId : null
}

// Resolves null once recording, or why it couldn't start: "access" | "offline" | "error"
async function start() {
    let stream
    try {
        stream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: false })
    } catch (err) {
        // macOS doesn't say why; a missing recording permission is by far the usual reason
        window.api.log(`getDisplayMedia failed: ${err.message}`)
        return "access"
    }
    
    const track = stream.getAudioTracks()[0]
    if (!track) {
        window.api.log("No audio track returned")
        stream.getTracks().forEach(t => t.stop())
        return "access"
    }

    // fires only if the track dies on its own (e.g. capture permission revoked),
    // never for our own track.stop()
    track.onended = async () => {
        window.api.log("Capture ended unexpectedly")
        await stop()
        capture.onEnded()
    }

    // creates a new context for the audio to live in, starts audio thread
    let context
    try {
        context = new AudioContext({ sampleRate: 16000 })

        // context's audio thread will load (but not run) file capture-processor.js
        // we do this to allow for multi-threading
        await context.audioWorklet.addModule("capture-processor.js") 

        // brings system audio into the context
        const source = context.createMediaStreamSource(stream)

        // runs capture-processor.js code and sends samples to the renderer
        const node = new AudioWorkletNode(context, "capture-processor")

        // volume knob
        const sink = context.createGain()
        // set to mute
        sink.gain.value = 0

        source.connect(node)
        node.connect(sink)
        sink.connect(context.destination)

        const rec = { pending: [], pendingLen: 0, seq: 0, uploads: Promise.resolve(), sessionId: null,
            startedAt: performance.now(), failures: 0, lost: false, stopping: false }
        lastLoudAt = 0
        node.port.onmessage = (e) => {
            // each batch is 4096 samples = 256 ms at 16 kHz
            if (batchRms(e.data) >= LOUD_FLOOR) lastLoudAt = performance.now()
            rec.pending.push(e.data)
            rec.pendingLen += e.data.length
            if (rec.sessionId && rec.pendingLen >= CHUNK) {
                queueUpload(rec, takePending(rec))
            }
        }

        rec.sessionId = await createSession()
        window.api.log(`Session started: ${rec.sessionId} sampleRate=${context.sampleRate}`)
        recording = { stream, track, context, source, node, sessionId: rec.sessionId, rec }
        startQuizPolling(rec.sessionId)
        return null
    } catch(err) {
        window.api.log(`Audio setup failed: ${err.message}`)
        track.stop()
        // context is undefined if new AudioContext() itself threw
        context?.close()
        return err.offline ? "offline" : "error"
    }
}

async function stop() {
    // safe to call from onended even if a click already stopped it
    if (!recording) return
    const { sessionId, rec } = recording
    rec.stopping = true
    recording.source.disconnect()
    recording.node.disconnect()
    recording.track.stop()
    await recording.context.close()
    recording = null
    endQuizPolling()

    if (rec.pendingLen > 0) {
        queueUpload(rec, takePending(rec))
    }
    await rec.uploads

    try {
        await endSession(sessionId)
        window.api.log(`Session ended: ${sessionId}`)
    } catch(err) {
        window.api.log(`Error ending session: ${err.message}`)
    }
}

// app.js calls this at startup, once onSignedOut is set
async function checkSignIn() {
    try {
        const res = await apiFetch("/users/me")
        window.api.log(res.ok ? "[auth] signed in" : `[auth] not signed in (${res.status})`)
    } catch (err) {
        window.api.log(`[auth] server unreachable: ${err.message}`)
    }
}
