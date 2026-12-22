/********* Ton und Stimme *********/
// Ansagen wie beim Caller im TV. Für jede Ansage gibt es einen Schlüssel (z. B. "score-140", "require").
// Abgespielt wird in dieser Reihenfolge:
//   1. eigene Aufnahme aus diesem Browser (Seite "Stimme aufnehmen", IndexedDB)
//   2. Datei resources/sounds/voice/<schlüssel>.mp3 (gilt für alle Geräte)
//   3. deutsche Systemstimme (immer da, klingt je nach Gerät unterschiedlich)
// Klick-, Bust- und Jingle-Töne werden direkt erzeugt, dafür braucht es keine Dateien.

const DEFAULT_SOUND = {
    enabled: true,
    volume: 0.8,
    voice: "recorded",      // "recorded" (Aufnahmen, sonst Systemstimme), "system", "off"
    callScores: true,       // Punkte jeder Aufnahme, Bust, Game shot
    callRemaining: true,    // "Du brauchst 40", wenn ein Finish möglich ist
    callPlayer: false,      // "Lena ist dran"
    callDarts: false,       // jeder Dart: "Triple 20"
    hitClick: true,
    jingles: false,         // bei 180, High Finish (ab 100) und Sieg
    bustTone: false
};

const VOICE_FILE_DIR = "../resources/sounds/voice/";
const VOICE_QUEUE_MAX = 4;

/********* Ansagen-Katalog *********/

// alle Punktzahlen, die mit 3 Darts möglich sind (163, 166, 169, 172 … gehen nicht)
const POSSIBLE_SCORES = (() => {
    const values = new Set([0, 25, 50]);
    for (let n = 1; n <= 20; n++) [n, 2 * n, 3 * n].forEach((v) => values.add(v));
    const list = [...values];
    const sums = new Set();
    for (const a of list) for (const b of list) for (const c of list) sums.add(a + b + c);
    return [...sums].sort((x, y) => x - y);
})();

const NUMBER_WORDS = { 180: "Hundertachtzig!", 0: "Kein Score" };

function dartSpeech(field) {
    if (field === "M") return "Daneben";
    if (field === "SB") return "Bull";
    if (field === "DB") return "Bullseye";
    const kind = { S: "", D: "Double ", T: "Triple " }[field[0]];
    return `${kind}${field.slice(1)}`;
}

const VOICE_PHRASES = [
    ...POSSIBLE_SCORES.map((n) => ({ key: `score-${n}`, text: NUMBER_WORDS[n] ?? String(n), group: "scores" })),
    { key: "require", text: "Du brauchst", group: "calls" },
    { key: "your-turn", text: "ist dran", group: "calls" },
    { key: "bust", text: "Überworfen", group: "calls" },
    { key: "gameshot", text: "Game shot, und das Leg!", group: "calls" },
    { key: "gameshot-match", text: "Game shot, und das Spiel!", group: "calls" },
    ...["M", "SB", "DB", ...[...Array(20)].flatMap((_, i) => [`S${i + 1}`, `D${i + 1}`, `T${i + 1}`])]
        .map((field) => ({ key: `dart-${field}`, text: dartSpeech(field), group: "darts" }))
];
const VOICE_TEXT = new Map(VOICE_PHRASES.map((p) => [p.key, p.text]));

/********* Eigene Aufnahmen (IndexedDB, nur dieser Browser) *********/

const VoiceStore = (() => {
    let dbPromise = null;
    const open = () => {
        if (!dbPromise) {
            dbPromise = new Promise((resolve, reject) => {
                if (!window.indexedDB) return reject(new Error("IndexedDB nicht verfügbar"));
                const request = indexedDB.open("dartscounter-voice", 1);
                request.onupgradeneeded = () => request.result.createObjectStore("clips");
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
        }
        return dbPromise;
    };
    const run = async (mode, action) => {
        const db = await open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction("clips", mode);
            const request = action(tx.objectStore("clips"));
            tx.oncomplete = () => resolve(request?.result);
            tx.onerror = () => reject(tx.error);
        });
    };
    return {
        get: (key) => run("readonly", (store) => store.get(key)).catch(() => undefined),
        put: (key, blob) => run("readwrite", (store) => store.put(blob, key)),
        remove: (key) => run("readwrite", (store) => store.delete(key)),
        keys: () => run("readonly", (store) => store.getAllKeys()).catch(() => []),
        clear: () => run("readwrite", (store) => store.clear())
    };
})();

/********* Abspielen *********/

const Sound = {
    settings: { ...DEFAULT_SOUND },
    audioCtx: null,
    queue: [],
    playing: false,
    missingFiles: new Set(),

    configure(soundSettings) {
        this.settings = { ...DEFAULT_SOUND, ...(soundSettings ?? {}) };
    },

    // Browser spielen Ton erst nach einer Berührung ab: beim ersten Tippen freischalten
    unlock() {
        try {
            this.audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
            if (this.audioCtx.state === "suspended") this.audioCtx.resume();
        } catch {
            // kein Web Audio, dann eben ohne Effekte
        }
    },

    // parts: Schlüssel aus dem Katalog oder { text } (z. B. Spielernamen)
    say(parts) {
        if (!this.settings.enabled || this.settings.voice === "off" || parts.length === 0) return;
        this.queue.push(parts);
        while (this.queue.length > VOICE_QUEUE_MAX) this.queue.shift(); // lieber auslassen als hinterherhinken
        this.next();
    },

    async next() {
        if (this.playing) return;
        const parts = this.queue.shift();
        if (!parts) return;
        this.playing = true;
        try {
            for (const part of parts) await this.playPart(part);
        } finally {
            this.playing = false;
            this.next();
        }
    },

    async playPart(part) {
        if (typeof part === "object") return this.speak(part.text);
        if (this.settings.voice === "recorded") {
            const blob = await VoiceStore.get(part);
            if (blob && await this.playUrl(URL.createObjectURL(blob), true)) return;
            if (!this.missingFiles.has(part)) {
                if (await this.playUrl(`${VOICE_FILE_DIR}${part}.mp3`)) return;
                this.missingFiles.add(part);
            }
        }
        return this.speak(VOICE_TEXT.get(part) ?? part);
    },

    // true, wenn abgespielt; false, wenn die Quelle fehlt
    playUrl(url, revoke = false) {
        return new Promise((resolve) => {
            const audio = new Audio(url);
            audio.volume = this.settings.volume;
            const done = (ok) => {
                if (revoke) URL.revokeObjectURL(url);
                resolve(ok);
            };
            audio.addEventListener("ended", () => done(true), { once: true });
            audio.addEventListener("error", () => done(false), { once: true });
            audio.play().catch(() => done(false));
        });
    },

    speak(text) {
        return new Promise((resolve) => {
            if (!window.speechSynthesis || !text) return resolve();
            const utterance = new SpeechSynthesisUtterance(text);
            utterance.lang = "de-DE";
            const voice = speechSynthesis.getVoices().find((v) => v.lang?.startsWith("de"));
            if (voice) utterance.voice = voice;
            utterance.volume = this.settings.volume;
            utterance.rate = 1.05;
            const timer = setTimeout(resolve, 4000); // manche Browser melden das Ende nie
            utterance.onend = utterance.onerror = () => {
                clearTimeout(timer);
                resolve();
            };
            speechSynthesis.speak(utterance);
        });
    },

    /********* Effekte *********/

    effect(name) {
        if (!this.settings.enabled) return;
        this.unlock();
        const ctx = this.audioCtx;
        if (!ctx) return;
        const tone = (freq, start, length, type = "triangle", endFreq = freq, gain = 0.25) => {
            const osc = ctx.createOscillator();
            const amp = ctx.createGain();
            const t = ctx.currentTime + start;
            osc.type = type;
            osc.frequency.setValueAtTime(freq, t);
            osc.frequency.exponentialRampToValueAtTime(endFreq, t + length);
            amp.gain.setValueAtTime(0.0001, t);
            amp.gain.exponentialRampToValueAtTime(gain * this.settings.volume, t + 0.005);
            amp.gain.exponentialRampToValueAtTime(0.0001, t + length);
            osc.connect(amp).connect(ctx.destination);
            osc.start(t);
            osc.stop(t + length + 0.02);
        };
        if (name === "hit") tone(1400, 0, 0.06, "triangle", 500, 0.3);
        else if (name === "bust") {
            tone(330, 0, 0.18, "square", 220, 0.12);
            tone(220, 0.2, 0.3, "square", 110, 0.12);
        } else if (name === "jingle") {
            [523, 659, 784, 1047].forEach((f, i) => tone(f, i * 0.09, i === 3 ? 0.45 : 0.12, "triangle", f, 0.22));
        }
    }
};

document.addEventListener("pointerdown", () => Sound.unlock(), { once: true });
document.addEventListener("keydown", () => Sound.unlock(), { once: true });

/********* Ansagen im Spiel *********/

// nach jedem Dart: before/after sind die Spielstände vor und nach dem Dart
function announceDart(game, before, after, field) {
    const o = Sound.settings;
    if (!o.enabled) return;
    if (o.hitClick) Sound.effect("hit");

    const turnEnded = after.turns.length > before.turns.length;
    if (!turnEnded) {
        if (o.callDarts) Sound.say([`dart-${field}`]);
        return;
    }
    const record = after.turns.at(-1);
    const parts = [];
    if (o.callDarts && !record.bust && !record.legWon) parts.push(`dart-${field}`);

    if (after.finished && after.winner !== null) {
        if (o.jingles) Sound.effect("jingle");
        if (o.callScores) parts.push("gameshot-match");
    } else if (record.legWon) {
        if (o.jingles) Sound.effect("jingle");
        if (o.callScores) parts.push("gameshot");
    } else if (record.bust) {
        if (o.bustTone) Sound.effect("bust");
        if (o.callScores) parts.push("bust");
    } else if (o.callScores && ["X01", "FREE", "G121"].includes(game.mode) && Number.isInteger(record.points)) {
        if (o.jingles && (record.points === 180 || (record.checkout ?? 0) >= 100)) Sound.effect("jingle");
        parts.push(`score-${record.points}`);
    }

    if (!after.finished) parts.push(...nextPlayerCall(game, after));
    Sound.say(parts);
}

// "Lena, du brauchst 40" / "Lena ist dran" / "Du brauchst 40"
function nextPlayerCall(game, s) {
    const o = Sound.settings;
    const p = s.current;
    const player = game.players[p];
    const ps = s.ps?.[p];
    const remaining = game.mode === "X01" && ps?.opened && ps.score <= 170 && findCheckout(ps.score, 3, game.options.out)
        ? ps.score : null;
    if (o.callRemaining && remaining !== null && !player.bot) {
        return [...(o.callPlayer ? [{ text: player.name }] : []), "require", `score-${remaining}`];
    }
    if (o.callPlayer) return [{ text: player.name }, "your-turn"];
    return [];
}
