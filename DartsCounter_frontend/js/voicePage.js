/********* Stimme aufnehmen *********/
// Jede Ansage aus VOICE_PHRASES (sound.js) kann hier eingesprochen werden.
// Gespeichert wird nur lokal in IndexedDB (VoiceStore), nichts geht an den Server.

const VOICE_GROUPS = [
    { id: "calls", title: "Ansagen", hint: "„Du brauchst“ wird vor die Restpunkte gesetzt, z. B. „Du brauchst … 40“." },
    { id: "scores", title: "Punkte", hint: "Nur die Zahl, z. B. „hundertvierzig“. Die wichtigsten zuerst: 0 bis 100, 140, 180." },
    { id: "darts", title: "Einzelne Darts", hint: "Nur nötig, wenn „Jeden einzelnen Dart“ an ist." }
];

let recordedKeys = new Set();
let recorder = null;        // { key, media, chunks, stream }
let seriesActive = false;
const groupOpen = {};

document.addEventListener("DOMContentLoaded", () => runPage(async () => {
    const settings = await loadSettings();
    Sound.configure({ ...settings.sound, enabled: true });
    recordedKeys = new Set(await VoiceStore.keys());
    renderGroups();
    document.getElementById("voice-series").addEventListener("click", toggleSeries);
    document.getElementById("voice-delete-all").addEventListener("click", deleteAll);
    document.addEventListener("keydown", (event) => {
        if (event.code !== "Space" || event.target.closest("input, select, textarea")) return;
        event.preventDefault();
        if (recorder) stopRecording();
        else {
            const key = document.querySelector(".voice-row.current")?.dataset.key ?? nextMissing();
            if (key) startRecording(key);
        }
    });
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
        showVoiceError("Aufnehmen geht in diesem Browser nicht. Das Mikrofon braucht HTTPS oder localhost.");
    }
}));

function showVoiceError(text) {
    const box = document.getElementById("voice-error");
    box.textContent = text;
    box.hidden = !text;
}

function renderGroups() {
    const container = document.getElementById("voice-groups");
    for (const el of container.querySelectorAll("details")) groupOpen[el.dataset.group] = el.open;
    container.replaceChildren(...VOICE_GROUPS.map((group) => {
        const phrases = VOICE_PHRASES.filter((p) => p.group === group.id);
        const done = phrases.filter((p) => recordedKeys.has(p.key)).length;
        return h("details", { class: "settings-section voice-group", "data-group": group.id, open: groupOpen[group.id] ?? group.id !== "darts" },
            h("summary", {}, h("h3", { text: group.title }), h("span", { class: "hint", text: `${done} / ${phrases.length}` })),
            h("p", { class: "hint", text: group.hint }),
            h("ul", { class: "voice-list" }, ...phrases.map(voiceRow)));
    }));
    const total = VOICE_PHRASES.length;
    document.getElementById("voice-progress").textContent = `${recordedKeys.size} von ${total} Ansagen aufgenommen.`;
}

function voiceRow(phrase) {
    const has = recordedKeys.has(phrase.key);
    const recording = recorder?.key === phrase.key;
    return h("li", { class: `voice-row${has ? " done" : ""}${recording ? " recording current" : ""}`, "data-key": phrase.key },
        h("span", { class: "voice-text", text: phrase.text }),
        h("span", { class: "voice-state", text: recording ? "nimmt auf …" : has ? "eigene Aufnahme" : "Systemstimme" }),
        h("span", { class: "voice-actions" },
            h("button", {
                class: `input-btn${recording ? " danger-btn" : ""}`, text: recording ? "Stopp" : has ? "Neu" : "Aufnehmen",
                onclick: () => (recording ? stopRecording() : startRecording(phrase.key))
            }),
            h("button", { class: "input-btn icon-btn", "aria-label": `${phrase.text} abspielen`, onclick: () => Sound.say([phrase.key]) }, icon("M8 5v14l11-7z")),
            has ? h("button", { class: "input-btn icon-btn", "aria-label": `${phrase.text} löschen`, onclick: () => removeClip(phrase.key) }, icon("M6 6l12 12M18 6L6 18")) : null));
}

function nextMissing(afterKey = null) {
    const start = afterKey ? VOICE_PHRASES.findIndex((p) => p.key === afterKey) + 1 : 0;
    return VOICE_PHRASES.slice(start).find((p) => !recordedKeys.has(p.key) && p.group !== "darts")?.key ?? null;
}

async function startRecording(key) {
    if (recorder) await stopRecording(false);
    showVoiceError("");
    let stream;
    try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch {
        showVoiceError("Kein Zugriff aufs Mikrofon. Erlaube es in der Adresszeile (geht nur über HTTPS oder localhost).");
        seriesActive = false;
        updateSeriesButton();
        return;
    }
    const media = new MediaRecorder(stream);
    recorder = { key, media, chunks: [], stream };
    media.addEventListener("dataavailable", (event) => event.data.size && recorder?.chunks.push(event.data));
    media.start();
    renderGroups();
    document.querySelector(`.voice-row[data-key="${CSS.escape(key)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
}

function stopRecording(save = true) {
    const current = recorder;
    if (!current) return Promise.resolve();
    return new Promise((resolve) => {
        current.media.addEventListener("stop", async () => {
            current.stream.getTracks().forEach((track) => track.stop());
            recorder = null;
            const blob = new Blob(current.chunks, { type: current.media.mimeType || "audio/webm" });
            if (save && blob.size > 0) {
                await VoiceStore.put(current.key, blob);
                recordedKeys.add(current.key);
                Sound.say([current.key]); // gleich zur Kontrolle abspielen
            }
            renderGroups();
            resolve();
            if (save && seriesActive) {
                const next = nextMissing(current.key);
                if (next) setTimeout(() => seriesActive && startRecording(next), 1400);
                else {
                    seriesActive = false;
                    updateSeriesButton();
                }
            }
        }, { once: true });
        current.media.stop();
    });
}

function toggleSeries() {
    seriesActive = !seriesActive;
    updateSeriesButton();
    if (seriesActive) {
        const key = nextMissing();
        if (key) startRecording(key);
        else {
            seriesActive = false;
            updateSeriesButton();
        }
    } else if (recorder) {
        stopRecording(false);
    }
}

function updateSeriesButton() {
    document.getElementById("voice-series").textContent = seriesActive ? "Serie beenden" : "Serie starten";
}

async function removeClip(key) {
    await VoiceStore.remove(key);
    recordedKeys.delete(key);
    renderGroups();
}

async function deleteAll() {
    if (!confirm("Alle eigenen Aufnahmen in diesem Browser löschen?")) return;
    await VoiceStore.clear();
    recordedKeys = new Set();
    renderGroups();
}
