/********* Erkennung testen *********/
// Nach dem Kalibrieren: Pfeile werfen und sehen, wo das Backend sie erkennt (/services/hits?after=id, damit bei
// schnellen Würfen hintereinander keiner verloren geht).
// Jeder neue Treffer erscheint als Punkt auf der Scheibe, mit Feld und Punktzahl.

const TEST_POLL_MS = 500;
const MAX_HITS = 30;

let hits = [];            // neueste zuerst
let lastHitId = null;     // Treffer, die schon vor dem Öffnen der Seite da waren, nicht anzeigen
let testBoard = null;
let testTimer = null;
let infoCounter = 0;

document.addEventListener("DOMContentLoaded", () => runPage(async () => {
    testBoard = createBoardSvg();
    testBoard.classList.add("calib-svg");
    testBoard.append(svgEl("g", { class: "test-points" }));
    document.getElementById("test-board").replaceChildren(testBoard);

    document.getElementById("test-start").addEventListener("click", () => setRunning(true));
    document.getElementById("test-stop").addEventListener("click", () => setRunning(false));
    document.getElementById("test-clear").addEventListener("click", () => {
        hits = [];
        renderHits();
    });

    window.addEventListener("pagehide", stopTestPolling);
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) stopTestPolling();
        else startTestPolling();
    });

    try {
        lastHitId = (await fetchLastHit())?.id ?? null;
        await refreshInfo();
        showTestError(null);
    } catch (error) {
        showTestError(error.message);
    }
    renderHits();
    startTestPolling();
}));

async function servicesJson(path, options = {}) {
    let response;
    try {
        response = await servicesFetch(path, { cache: "no-store", ...options });
    } catch (error) {
        if (error.name === "AbortError" || error instanceof TypeError) throw new Error("Backend nicht erreichbar.");
        throw error;
    }
    if (response.status === 204) return null;
    let data = null;
    try {
        data = await response.json();
    } catch {
        data = null;
    }
    if (!response.ok) throw new Error(data?.message ?? `Fehler vom Backend (${response.status}).`);
    return data;
}

function fetchLastHit() {
    return servicesJson("/lastHit");
}

async function setRunning(on) {
    try {
        await servicesJson(`/setRunning/${on}`, { method: "POST" });
        await refreshInfo();
        showTestError(null);
    } catch (error) {
        showTestError(error.message);
    }
}

function startTestPolling() {
    if (testTimer) return;
    testTimer = setInterval(async () => {
        try {
            const fresh = await servicesJson(`/hits?after=${lastHitId ?? 0}`) ?? [];
            if (fresh.length) {
                lastHitId = fresh.at(-1).id;
                hits = [...fresh.reverse(), ...hits].slice(0, MAX_HITS);
                renderHits();
            }
            // Kalibrier- und Kamerastatus seltener abfragen
            if (++infoCounter % 4 === 0) await refreshInfo();
            showTestError(null);
        } catch (error) {
            showTestError(error.message);
        }
    }, TEST_POLL_MS);
}

function stopTestPolling() {
    clearInterval(testTimer);
    testTimer = null;
}

async function refreshInfo() {
    const [calibration, cameras] = await Promise.all([servicesJson("/calibration"), servicesJson("/debug/cameras")]);
    const state = document.getElementById("test-state");
    if (calibration?.active) {
        state.textContent = "Es läuft gerade eine Kalibrierung. Würfe gehen dorthin, nicht hierher. Erst fertig machen oder abbrechen.";
    } else if (!calibration?.calibrated) {
        state.textContent = "Noch nicht kalibriert: Die Treffer können über 1 cm danebenliegen.";
    } else {
        state.textContent = `Kalibriert, mittlerer Fehler ${fmtMm(calibration.errorMm)}. Wirf Pfeile und vergleiche mit der Scheibe.`;
    }
    const running = (cameras ?? []).filter((c) => c.state === "läuft");
    document.getElementById("test-cameras").textContent = running.length
        ? running.map((c) => `Kamera ${c.camera + 1}: ${Math.round(c.fps ?? 0)} Bilder/s`).join(" · ")
        : "Kameras laufen nicht. Auf „Kameras starten“ tippen.";
}

function renderHits() {
    const group = testBoard.querySelector(".test-points");
    // ältere Punkte zuerst zeichnen, damit der neueste oben liegt
    group.replaceChildren(...hits.slice().reverse().map((hit, i, list) =>
        svgEl("circle", { cx: hit.x, cy: hit.y, r: i === list.length - 1 ? 6 : 4, class: `test-dot${i === list.length - 1 ? " newest" : ""}` })));

    const last = document.getElementById("test-last");
    if (!hits.length) {
        last.textContent = "Wirf einen Pfeil.";
    } else {
        const hit = hits[0];
        last.replaceChildren(
            h("strong", { text: hit.field === "M" ? "Daneben" : fieldName(hit.field) }),
            h("span", { text: ` · ${hit.score} Punkte` }),
            hit.calibrated ? null : h("span", { class: "hint", text: " (nicht kalibriert)" }));
    }

    document.getElementById("test-list").replaceChildren(...hits.map((hit) =>
        h("li", { text: `${hit.field === "M" ? "Daneben" : fieldName(hit.field)}: ${hit.score} Punkte (x ${Math.round(hit.x)} mm, y ${Math.round(hit.y)} mm)` })));
}

// "T20" -> "Triple 20", "SB" -> "Bull 25"
function fieldName(field) {
    if (field === "DB") return "Bullseye (50)";
    if (field === "SB") return "Bull (25)";
    const kind = { S: "Single", D: "Double", T: "Triple" }[field[0]];
    return kind ? `${kind} ${field.slice(1)}` : fieldLabel(field);
}

function fmtMm(value) {
    return value === null || value === undefined ? "-" : `${value.toLocaleString("de-DE", { maximumFractionDigits: 1 })} mm`;
}

function showTestError(message) {
    const el = document.getElementById("test-error");
    el.hidden = !message;
    el.textContent = message ?? "";
}
