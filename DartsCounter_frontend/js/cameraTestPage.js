/********* Erkennung testen *********/
// Nach dem Kalibrieren: Pfeile werfen und sehen, wo das Backend sie erkennt (/services/hits?after=id, damit bei
// schnellen Würfen hintereinander keiner verloren geht).
// Jeder neue Treffer erscheint als Punkt auf der Scheibe, mit Feld und Punktzahl.
// Liegt ein Punkt daneben, lässt er sich auf die echte Einstichstelle ziehen und als Kalibrierwurf übernehmen.

const TEST_POLL_MS = 500;
const MAX_HITS = 30;

let hits = [];            // neueste zuerst
let lastHitId = null;     // Treffer, die schon vor dem Öffnen der Seite da waren, nicht anzeigen
let testBoard = null;
let testTimer = null;
let infoCounter = 0;
let selectedId = null;    // ausgewählter Treffer (zum Verschieben)
let dragging = false;
let grabOffset = { x: 0, y: 0 };
const TEST_GRAB_MM = 15;  // so nah am Finger zählt ein Punkt als angefasst

document.addEventListener("DOMContentLoaded", () => runPage(async () => {
    testBoard = createBoardSvg();
    testBoard.classList.add("calib-svg");
    testBoard.append(svgEl("g", { class: "test-points" }));
    document.getElementById("test-board").replaceChildren(testBoard);
    initDragging();
    document.getElementById("fix-save").addEventListener("click", saveCorrection);
    document.getElementById("fix-reset").addEventListener("click", resetCorrection);
    document.querySelectorAll("[data-fix-nudge]").forEach((btn) => btn.addEventListener("click", () => {
        const [dx, dy] = btn.dataset.fixNudge.split(",").map(Number);
        const hit = selectedHit();
        if (!hit || hit.saved) return;
        const from = hit.fix ?? hit;
        hit.fix = clampToBoard(from.x + dx, from.y + dy);
        renderHits();
    }));

    document.getElementById("test-start").addEventListener("click", () => setRunning(true));
    document.getElementById("test-stop").addEventListener("click", () => setRunning(false));
    document.getElementById("test-clear").addEventListener("click", () => {
        hits = [];
        selectedId = null;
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
    // ältere Punkte zuerst zeichnen, damit der neueste und der ausgewählte oben liegen
    const ordered = hits.slice().reverse();
    const selected = selectedHit();
    if (selected) ordered.push(ordered.splice(ordered.indexOf(selected), 1)[0]);
    group.replaceChildren(...ordered.flatMap((hit) => {
        const newest = hit === hits[0];
        const cls = ["test-dot", newest ? "newest" : "", hit.fix ? "moved" : "", hit.saved ? "fixed" : "",
            hit.id === selectedId ? "selected" : ""].filter(Boolean).join(" ");
        const pos = shownPos(hit);
        const parts = [];
        if (hit.fix) {
            // erkannte Stelle als Ring, Linie zur echten Stelle
            parts.push(svgEl("line", { x1: hit.x, y1: hit.y, x2: pos.x, y2: pos.y, class: "test-fix-line" }));
            parts.push(svgEl("circle", { cx: hit.x, cy: hit.y, r: 3, class: "test-dot-origin" }));
        }
        parts.push(svgEl("circle", { cx: pos.x, cy: pos.y, r: newest || hit.id === selectedId ? 6 : 4, class: cls }));
        return parts;
    }));
    renderFixPanel();

    const last = document.getElementById("test-last");
    if (!hits.length) {
        last.textContent = "Wirf einen Pfeil.";
    } else {
        const hit = hits[0];
        last.replaceChildren(...[
            h("strong", { text: hit.field === "M" ? "Daneben" : fieldName(hit.field) }),
            h("span", { text: ` · ${hit.score} Punkte` }),
            hit.calibrated ? null : h("span", { class: "hint", text: " (nicht kalibriert)" })].filter(Boolean));
    }

    document.getElementById("test-list").replaceChildren(...hits.map((hit) => {
        const text = `${hit.field === "M" ? "Daneben" : fieldName(hit.field)}: ${hit.score} Punkte (x ${Math.round(hit.x)} mm, y ${Math.round(hit.y)} mm)`;
        const real = hit.saved ? ` → korrigiert auf ${fieldName(fieldFromXY(hit.fix.x, hit.fix.y))}` : "";
        return h("li", { text: text + real });
    }));
}

/********* Treffer auf die echte Stelle ziehen *********/

function selectedHit() {
    return hits.find((hit) => hit.id === selectedId) ?? null;
}

function shownPos(hit) {
    return hit.fix ?? { x: hit.x, y: hit.y };
}

function initDragging() {
    testBoard.style.touchAction = "none"; // Ziehen soll nicht die Seite scrollen
    testBoard.addEventListener("pointerdown", (event) => {
        const p = boardPointFromClient(testBoard, event.clientX, event.clientY);
        // nächsten Punkt suchen, der noch nicht übernommen ist
        let best = null;
        let bestDist = TEST_GRAB_MM;
        for (const hit of hits) {
            if (hit.saved) continue;
            const pos = shownPos(hit);
            const dist = Math.hypot(pos.x - p.x, pos.y - p.y);
            if (dist <= bestDist) {
                best = hit;
                bestDist = dist;
            }
        }
        let hit = best;
        if (!hit) {
            // daneben getippt: ausgewählten Punkt dorthin setzen
            hit = selectedHit();
            if (!hit || hit.saved) return;
            grabOffset = { x: 0, y: 0 };
        } else {
            const pos = shownPos(hit);
            grabOffset = { x: pos.x - p.x, y: pos.y - p.y };
        }
        event.preventDefault();
        selectedId = hit.id;
        dragging = true;
        testBoard.setPointerCapture(event.pointerId);
        moveSelected(event);
    });
    testBoard.addEventListener("pointermove", (event) => {
        if (dragging) moveSelected(event);
    });
    const end = () => { dragging = false; };
    testBoard.addEventListener("pointerup", end);
    testBoard.addEventListener("pointercancel", end);
}

function moveSelected(event) {
    const hit = selectedHit();
    if (!hit) return;
    const p = boardPointFromClient(testBoard, event.clientX, event.clientY);
    const next = clampToBoard(p.x + grabOffset.x, p.y + grabOffset.y);
    // nur ein Antippen ohne Bewegung zählt nicht als Verschieben
    if (hit.fix || Math.hypot(next.x - hit.x, next.y - hit.y) > 1) hit.fix = next;
    renderHits();
}

function renderFixPanel() {
    const panel = document.getElementById("test-fix");
    const hit = selectedHit();
    if (!hit) {
        panel.hidden = true;
        return;
    }
    panel.hidden = false;
    const before = hit.field === "M" ? "Daneben" : fieldName(hit.field);
    const text = document.getElementById("fix-text");
    if (hit.saved) {
        text.textContent = `Übernommen: ${before} war eigentlich ${fieldName(fieldFromXY(hit.fix.x, hit.fix.y))}. Die Kalibrierung wurde neu berechnet.`;
    } else if (!hit.fix) {
        text.textContent = `Erkannt: ${before}. Steckt der Pfeil woanders, zieh den Punkt genau auf die Einstichstelle.`;
    } else {
        const after = fieldFromXY(hit.fix.x, hit.fix.y);
        const dist = Math.hypot(hit.fix.x - hit.x, hit.fix.y - hit.y);
        text.textContent = `Erkannt: ${before}, echte Stelle: ${after === "M" ? "Daneben" : fieldName(after)} `
            + `(${fmtMm(Math.round(dist * 10) / 10)} daneben). Genau ausrichten und übernehmen.`;
    }
    const open = Boolean(hit.fix) && !hit.saved;
    document.getElementById("fix-save").disabled = !open;
    document.getElementById("fix-reset").disabled = !open;
    document.querySelectorAll("[data-fix-nudge]").forEach((btn) => { btn.disabled = hit.saved; });
}

function resetCorrection() {
    const hit = selectedHit();
    if (!hit || hit.saved) return;
    hit.fix = null;
    renderHits();
}

async function saveCorrection() {
    const hit = selectedHit();
    if (!hit?.fix || hit.saved) return;
    const button = document.getElementById("fix-save");
    button.disabled = true;
    try {
        const status = await servicesJson("/calibration/correct", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ hitId: hit.id, x: Math.round(hit.fix.x * 10) / 10, y: Math.round(hit.fix.y * 10) / 10 })
        });
        hit.saved = true;
        showTestError(null);
        renderHits();
        await refreshInfo();
        if (status?.errorMm !== undefined) {
            document.getElementById("fix-text").textContent += ` Mittlerer Fehler jetzt ${fmtMm(status.errorMm)}.`;
        }
    } catch (error) {
        showTestError(error.message);
        renderFixPanel();
    }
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
