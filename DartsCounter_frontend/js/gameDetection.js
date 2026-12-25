/********* Pfeilerkennung im Spiel *********/
// Schalter "Kameras" auf der Spielseite: startet die Erkennung im Backend und holt neue Treffer
// (/services/hits?after=id, so geht bei schnellen Würfen keiner verloren). Jeder Treffer wird wie ein
// Tipp auf die Scheibe eingetragen, mit der erkannten Position. Falsch erkannt: Rückgängig und von Hand tippen.

const DETECT_POLL_MS = 400;
const DETECT_INFO_EVERY = 12;   // Kalibrier-Status nur ab und zu abfragen (~5 s)
const DETECT_RETRY_MS = 3000;   // nach einem Fehler kurz warten statt dauernd anzufragen
const VALID_FIELD = /^(M|SB|DB|[SDT](20|1[0-9]|[1-9]))$/;

const detection = {
    on: false,
    timer: null,
    busy: false,
    lastId: null,      // Treffer bis hier sind schon verarbeitet (oder waren vor dem Einschalten da)
    polls: 0,
    warning: null,     // z. B. "nicht kalibriert"
    error: null,
    retryAt: 0,
    last: null         // zuletzt eingetragener Treffer
};

function initDetection() {
    const panel = document.querySelector(".input-panel");
    if (!panel) return;
    const toggle = h("button", {
        type: "button", class: "camera-toggle", id: "camera-toggle", "aria-pressed": "false",
        onclick: () => setDetection(!detection.on)
    }, icon("M3 8a2 2 0 0 1 2-2h2l2-2h6l2 2h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8zM12 16.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z"),
    h("span", { text: "Kameras" }), h("span", { class: "camera-switch", "aria-hidden": "true" }));
    panel.prepend(h("div", { class: "camera-bar" }, toggle, h("span", { class: "camera-status", id: "camera-status", role: "status" })));

    document.addEventListener("visibilitychange", () => {
        if (document.hidden) stopDetectPolling();
        else if (detection.on) startDetectPolling();
    });
    window.addEventListener("pagehide", stopDetectPolling);

    if (settings.autoDetect) setDetection(true, { remember: false });
    else renderDetection();
}

async function setDetection(on, { remember = true } = {}) {
    detection.on = on;
    detection.error = null;
    detection.warning = null;
    detection.last = null;
    if (remember) {
        settings = { ...settings, autoDetect: on };
        Store.set("settings", settings);
    }
    if (!on) {
        stopDetectPolling();
        renderDetection();
        detectJson("/setRunning/false", { method: "POST" }).catch(() => {});
        return;
    }
    detection.lastId = null; // beim nächsten Abruf: nur Treffer ab jetzt
    detection.retryAt = 0;
    renderDetection();
    try {
        await detectJson("/setRunning/true", { method: "POST" });
    } catch (error) {
        detection.error = error.message;
    }
    renderDetection();
    startDetectPolling();
}

function startDetectPolling() {
    if (detection.timer || !detection.on) return;
    detection.timer = setInterval(pollDetection, DETECT_POLL_MS);
    pollDetection();
}

function stopDetectPolling() {
    clearInterval(detection.timer);
    detection.timer = null;
}

async function pollDetection() {
    if (detection.busy || !detection.on || Date.now() < detection.retryAt) return;
    detection.busy = true;
    try {
        if (detection.lastId === null) {
            detection.lastId = (await detectJson("/lastHit"))?.id ?? 0;
        } else {
            const fresh = await detectJson(`/hits?after=${detection.lastId}`) ?? [];
            for (const hit of fresh) {
                detection.lastId = Math.max(detection.lastId, hit.id);
                applyDetectedHit(hit);
            }
        }
        if (detection.polls++ % DETECT_INFO_EVERY === 0) {
            const calibration = await detectJson("/calibration");
            detection.warning = calibration?.active
                ? "Kalibrierung läuft: Würfe gehen dorthin"
                : calibration?.calibrated ? null : "nicht kalibriert, Treffer ungenau";
        }
        detection.error = null;
    } catch (error) {
        detection.error = error.message;
        detection.retryAt = Date.now() + DETECT_RETRY_MS;
    } finally {
        detection.busy = false;
        if (detection.on) renderDetection();
    }
}

function applyDetectedHit(hit) {
    if (!VALID_FIELD.test(hit.field ?? "")) return;
    if (!state || state.finished) {
        toast("Spiel ist vorbei, Wurf nicht gezählt");
        return;
    }
    if (game.players[state.current].bot) {
        toast("Bot ist dran, Wurf nicht gezählt");
        return;
    }
    const point = Number.isFinite(hit.x) && Number.isFinite(hit.y) ? clampToBoard(hit.x, hit.y) : null;
    detection.last = hit.field;
    addHumanDart(hit.field, point);
    const target = boardSvg?.querySelector(`.board-field[data-field="${hit.field}"]`);
    if (target) replayAnimation(target, "hit");
    toast(`Erkannt: ${hit.field === "M" ? "daneben" : fieldLabel(hit.field)}`);
}

function renderDetection() {
    const toggle = document.getElementById("camera-toggle");
    const status = document.getElementById("camera-status");
    if (!toggle) return;
    toggle.setAttribute("aria-pressed", String(detection.on));
    toggle.classList.toggle("on", detection.on);
    status.classList.toggle("error", Boolean(detection.on && detection.error));
    if (!detection.on) {
        status.textContent = "Aus: Darts per Tastatur oder Scheibe eintragen";
    } else if (detection.error) {
        status.textContent = detection.error;
    } else {
        const parts = [detection.last ? `Zuletzt: ${detection.last === "M" ? "daneben" : fieldLabel(detection.last)}` : "Wirf einen Pfeil"];
        if (detection.warning) parts.push(detection.warning);
        status.textContent = parts.join(" · ");
    }
}

// /services-Aufruf mit verständlicher Fehlermeldung
async function detectJson(path, options = {}) {
    let response;
    try {
        response = await servicesFetch(path, { cache: "no-store", ...options });
    } catch (error) {
        if (error.name === "AbortError" || error instanceof TypeError) throw new Error("Pi nicht erreichbar");
        throw error;
    }
    if (response.status === 204) return null;
    let data = null;
    try {
        data = await response.json();
    } catch {
        data = null;
    }
    if (!response.ok) throw new Error(data?.message ?? `Fehler vom Pi (${response.status})`);
    return data;
}
