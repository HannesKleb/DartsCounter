/********* Spielseite (alle Modi) *********/

const PAGE_MODE = document.body.dataset.mode;

let game = null;
let state = null;
let settings = { ...DEFAULT_SETTINGS };
let modifier = null;    // "D" oder "T" für den nächsten Tastatur-Dart
let botTimer = null;
let saveQueue = Promise.resolve();
let previousMain = [];      // letzte angezeigte Hauptzahl pro Spieler (Animation bei Änderung)
let previousCurrent = null; // wer zuletzt dran war (Animation beim Spielerwechsel)
let newDart = null;         // zuletzt eingegebener Dart {player, index} für die Einblend-Animation
let boardSvg = null;
let aim = null;             // {x, y, pointerId, lens} solange auf der Scheibe gedrückt wird

const LENS_SPAN_MM = 70;    // Ausschnitt der Lupe beim Antippen (Breite in mm)

document.addEventListener("DOMContentLoaded", () => runPage(initGamePage));

async function initGamePage() {
    settings = await loadSettings();
    game = await Store.get("currentGame", null);

    if (!game || game.mode !== PAGE_MODE) {
        showNoGame();
        return;
    }

    document.getElementById("game-title").textContent = MODES[game.mode].label;
    document.getElementById("game-options").textContent = game.tournament
        ? `${game.tournament.name} · ${game.tournament.label}`
        : describeOptions(game.mode, game.options);

    initKeyboard();
    initBoard();
    showMode(settings.inputMode === "board" ? "score-board-id" : "score-button-id", "board");

    render();
    initDetection();
    initSoundToggle();
}

function showNoGame() {
    const content = document.querySelector(".content");
    content.replaceChildren(
        h("div", { class: "empty-state" },
            h("p", { text: "Hier läuft gerade kein Spiel." }),
            window.location.protocol === "file:"
                ? h("p", {
                    class: "hint",
                    text: "Per Doppelklick geöffnet? Firefox trennt dabei den Speicher zwischen den Seiten. " +
                        "Bitte Chrome/Edge benutzen oder die Seite über einen Webserver öffnen (z. B. VS Code Live Server)."
                })
                : null,
            h("button", { class: "primary-btn", text: "Zur Hauptseite", onclick: () => bar("../mainPages/index.html") }))
    );
}

/********* Darts eingeben *********/

// point = Auftreffpunkt in mm (Scheibe, Bot) oder null (Tastatur), nur zum Einzeichnen
function addDart(field, point = null) {
    if (!state || state.finished) return;
    newDart = { player: state.current, index: state.turn.length };
    const before = state;
    const points = dartPoints();
    points.push(point ? { x: round1(point.x), y: round1(point.y) } : null);
    game.points = points;
    game.darts.push(field);
    afterChange();
    announceDart(game, before, state, field);
}

function addHumanDart(field, point = null) {
    if (!state || state.finished || game.players[state.current].bot) return;
    addDart(field, point);
}

function popDart() {
    game.darts.pop();
    game.points = dartPoints().slice(0, game.darts.length);
}

// Punkte passend zu game.darts (ältere Spiele haben keine)
function dartPoints() {
    const points = Array.isArray(game.points) ? game.points.slice(0, game.darts.length) : [];
    while (points.length < game.darts.length) points.push(null);
    return points;
}

function round1(value) {
    return Math.round(value * 10) / 10;
}

// Rückgängig: entfernt den letzten eigenen Dart (Bot-Darts danach werden mit entfernt)
function undo() {
    if (game.darts.length === 0) return;
    clearTimeout(botTimer);
    botTimer = null;

    const owners = dartOwners(game);
    const hasHuman = game.players.some((p) => !p.bot);
    if (hasHuman) {
        while (owners.length > 0 && game.players[owners.at(-1)].bot) {
            owners.pop();
            popDart();
        }
    }
    popDart();
    afterChange();
}

// welcher Spieler hat welchen Dart geworfen
function dartOwners(g) {
    const s = replayGame({ ...g, darts: [] });
    return g.darts.map((dart) => {
        const owner = s.current;
        applyDart(s, dart);
        return owner;
    });
}

function afterChange() {
    modifier = null;
    updateModifierButtons();
    save();
    render();
}

function save() {
    const snapshot = JSON.parse(JSON.stringify(game));
    saveQueue = saveQueue.then(() => Store.set("currentGame", snapshot));
}

/********* Tastatur *********/

function initKeyboard() {
    document.querySelectorAll("[data-number]").forEach((btn) => {
        btn.addEventListener("click", () => pressNumber(parseInt(btn.dataset.number, 10)));
    });
    document.getElementById("single-btn").addEventListener("click", () => toggleModifier(null));
    document.getElementById("double-btn").addEventListener("click", () => toggleModifier("D"));
    document.getElementById("triple-btn").addEventListener("click", () => toggleModifier("T"));
    document.getElementById("undo-btn").addEventListener("click", undo);
}

function toggleModifier(type) {
    modifier = modifier === type ? null : type;
    updateModifierButtons();
}

// Single/Double/Triple: genau einer ist aktiv; die Zahlentasten zeigen den Wert mit (siehe style.css)
function updateModifierButtons() {
    for (const [id, type] of [["single-btn", null], ["double-btn", "D"], ["triple-btn", "T"]]) {
        const btn = document.getElementById(id);
        btn?.classList.toggle("active", modifier === type);
        btn?.setAttribute("aria-pressed", String(modifier === type));
    }
    const keys = document.getElementById("score-button-id");
    if (keys) keys.dataset.mod = modifier ?? "";
}

function pressNumber(number) {
    let field;
    if (number === 0) field = "M";
    else if (number === 25) {
        if (modifier === "T") {
            toast("Triple-Bull gibt es nicht");
            return;
        }
        field = modifier === "D" ? "DB" : "SB";
    } else {
        field = `${modifier ?? "S"}${number}`;
    }
    addHumanDart(field);
}

/********* Scheibe *********/

function initBoard() {
    const container = document.getElementById("board");
    if (!container) return;
    boardSvg = createBoardSvg();
    boardSvg.append(svgEl("g", { class: "board-marks" }), svgEl("g", { class: "board-aim" }));

    const lensSvg = createBoardSvg();
    lensSvg.removeAttribute("role");
    lensSvg.append(svgEl("g", { class: "board-marks" }));
    const lens = h("div", { class: "board-lens", hidden: true, "aria-hidden": "true" },
        lensSvg, h("div", { class: "calib-lens-cross" }), h("div", { class: "board-lens-label" }));
    container.replaceChildren(boardSvg, lens);

    // Drücken zeigt die Stelle (am Handy mit Lupe), Ziehen korrigiert, Loslassen zählt den Dart
    boardSvg.addEventListener("pointerdown", (event) => {
        if (event.button > 0 || !state || state.finished || game.players[state.current].bot) return;
        event.preventDefault();
        boardSvg.setPointerCapture(event.pointerId);
        aim = { pointerId: event.pointerId, lens: event.pointerType !== "mouse" };
        moveAim(event);
    });
    boardSvg.addEventListener("pointermove", (event) => {
        if (aim?.pointerId === event.pointerId) moveAim(event);
    });
    boardSvg.addEventListener("pointerup", (event) => {
        if (aim?.pointerId !== event.pointerId) return;
        moveAim(event);
        const point = { x: aim.x, y: aim.y };
        aim = null;
        renderAim();
        const field = fieldFromXY(point.x, point.y);
        const target = boardSvg.querySelector(`.board-field[data-field="${field}"]`);
        if (target) replayAnimation(target, "hit");
        addHumanDart(field, point);
    });
    boardSvg.addEventListener("pointercancel", () => {
        aim = null;
        renderAim();
    });
    document.querySelector(".board-miss")?.addEventListener("click", () => addHumanDart("M"));
    document.querySelector(".board-undo")?.addEventListener("click", undo);
}

function moveAim(event) {
    const p = boardPointFromClient(boardSvg, event.clientX, event.clientY);
    Object.assign(aim, clampToBoard(p.x, p.y));
    renderAim();
}

// Fadenkreuz und Lupe an der gedrückten Stelle
function renderAim() {
    const group = boardSvg.querySelector(".board-aim");
    const lens = document.querySelector(".board-lens");
    if (!aim) {
        group.replaceChildren();
        lens.hidden = true;
        return;
    }
    const { x, y } = aim;
    group.replaceChildren(
        svgEl("circle", { cx: x, cy: y, r: 7, class: "calib-marker-ring" }),
        svgEl("line", { x1: x - 13, y1: y, x2: x - 4, y2: y, class: "calib-marker-line" }),
        svgEl("line", { x1: x + 4, y1: y, x2: x + 13, y2: y, class: "calib-marker-line" }),
        svgEl("line", { x1: x, y1: y - 13, x2: x, y2: y - 4, class: "calib-marker-line" }),
        svgEl("line", { x1: x, y1: y + 4, x2: x, y2: y + 13, class: "calib-marker-line" }));
    group.setAttribute("class", "board-aim calib-marker");

    if (!aim.lens) return;
    const lensSvg = lens.querySelector("svg");
    lensSvg.setAttribute("viewBox", `${x - LENS_SPAN_MM / 2} ${y - LENS_SPAN_MM / 2} ${LENS_SPAN_MM} ${LENS_SPAN_MM}`);
    lens.querySelector(".board-lens-label").textContent = fieldLabel(fieldFromXY(x, y));
    lens.hidden = false;

    // über dem Finger, oben kein Platz: darunter
    const wrap = lens.parentElement.getBoundingClientRect();
    const screen = boardPointToClient(boardSvg, x, y);
    const size = lens.offsetWidth || 130;
    const gap = 60;
    let left = screen.x - wrap.left - size / 2;
    let top = screen.y - wrap.top - size - gap;
    if (screen.y - size - gap < 8) top = screen.y - wrap.top + gap;
    left = Math.max(-8, Math.min(left, wrap.width - size + 8));
    lens.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}

// Darts der laufenden Aufnahme genau an ihrer Stelle als nummerierte Punkte;
// ist die Aufnahme gerade vorbei, bleibt die letzte blass stehen
function renderBoardMarks() {
    if (!boardSvg) return;
    const current = state.turn.length > 0 || state.finished;
    const turnDarts = current ? state.turn.length : state.turns.at(-1)?.darts.length ?? 0;
    const points = dartPoints();
    const first = game.darts.length - turnDarts;
    const seen = {};
    const marks = [];
    for (let i = first; i < game.darts.length; i++) {
        const field = game.darts[i];
        let point = points[i];
        if (!point) {
            if (field === "M") continue;
            // ohne Position (Tastatur): Feldmitte, gleiches Feld mehrfach daneben setzen
            const center = fieldCenter(field);
            seen[field] = (seen[field] ?? -1) + 1;
            point = { x: center.x + seen[field] * 20, y: center.y };
        }
        const isNew = i === game.darts.length - 1 && newDart !== null;
        const mark = svgEl("g", { class: `board-pin${isNew ? " mark-in" : ""}`, transform: `translate(${point.x} ${point.y})` });
        const label = svgEl("text", { class: "board-mark-number", y: 0.5 });
        label.textContent = i - first + 1;
        mark.append(svgEl("circle", { r: 10, class: "board-mark" }), label);
        marks.push(mark);
    }
    document.querySelectorAll("#board .board-marks").forEach((group, n) => {
        group.setAttribute("class", `board-marks${current ? "" : " old"}`);
        group.replaceChildren(...(n === 0 ? marks : marks.map((m) => m.cloneNode(true))));
    });
}

/********* Anzeige *********/

function render() {
    state = replayGame(game);
    renderInfo();
    renderBoardMarks();
    renderPlayers();
    if (game.mode === "CRICKET") renderCricketBoard();
    renderResult();
    scheduleBot();
}

function renderInfo() {
    const info = document.getElementById("game-info");
    const parts = [];
    if (state.legsToWin > 1) parts.push(`Leg ${state.leg}`);
    if (game.mode === "FREE") parts.push(`Runde ${Math.min(state.round, game.options.rounds)}/${game.options.rounds}`);
    else if (game.mode === "CRICKET" && game.options.rounds > 0) parts.push(`Runde ${Math.min(state.round, game.options.rounds)}/${game.options.rounds}`);
    else if (game.mode !== "G121") parts.push(`Runde ${state.round}`);
    if (!state.finished) parts.push(`${game.players[state.current].name} ist dran`);
    info.textContent = parts.join(", ");
}

function renderPlayers() {
    const container = document.getElementById("players");
    container.replaceChildren(...game.players.map((player, p) => playerCard(player, p)));
    previousCurrent = state.finished ? null : state.current;
    newDart = null;
}

function playerCard(player, p) {
    const isCurrent = !state.finished && state.current === p;
    const view = playerView(p);
    const shownDarts = isCurrent ? state.turn : lastTurnOf(p)?.darts ?? [];
    const changed = previousMain[p] !== undefined && previousMain[p] !== view.main;
    previousMain[p] = view.main;
    const turnStart = isCurrent && previousCurrent !== null && previousCurrent !== p;
    const animateDartIndex = newDart?.player === p ? newDart.index : -1;

    return h("div", { class: `scoring-stats${isCurrent ? " current" : ""}${turnStart ? " turn-start" : ""}` },
        h("div", { class: "big-scoring-stats" },
            h("div", { class: "player-name-line" },
                h("span", { text: player.name }),
                player.bot ? h("span", { class: "badge", text: "Bot" }) : null,
                state.legsToWin > 1 ? h("span", { class: "badge", text: `Legs ${state.legsWon[p]}` }) : null),
            h("div", { class: "score-left" }, h("span", { class: changed ? "score-change" : "", text: view.main })),
            view.mainLabel ? h("div", { class: "score-label", text: view.mainLabel }) : null,
            h("div", { class: "last-score" },
                [0, 1, 2].map((i) => h("div", {
                    class: `last-score-field${shownDarts[i] === undefined ? " empty" : ""}${i === animateDartIndex ? " dart-in" : ""}`,
                    text: shownDarts[i] !== undefined ? fieldLabel(shownDarts[i]) : ""
                })))),
        h("div", { class: "small-scoring-stats" },
            view.finish ? h("div", { class: "finish" },
                h("span", { class: "finish-label", text: "Finish" }),
                view.finish.map((field) => h("span", {
                    class: `finish-chip${field[0] === "D" ? " double" : ""}`,
                    text: fieldLabel(field)
                }))) : null,
            view.lines.map((line) => h("div", { text: line }))));
}

function lastTurnOf(p) {
    for (let i = state.turns.length - 1; i >= 0; i--) {
        if (state.turns[i].player === p) return state.turns[i];
    }
    return null;
}

// Was auf der Karte eines Spielers steht, je nach Modus
function playerView(p) {
    const ps = state.ps[p];
    const st = playerGameStats(state, p);
    const last = lastTurnOf(p);
    const isCurrent = !state.finished && state.current === p;
    const dartsLeft = isCurrent ? 3 - state.turn.length : 3;

    switch (game.mode) {
        case "X01": {
            const lines = [
                `Letzte Aufnahme: ${last ? (last.bust ? "Bust" : last.points) : "-"}`,
                `Average: ${fmt.dec(st.average)}`
            ];
            if (!ps.opened) lines.push("Noch kein Double getroffen");
            const path = ps.opened && ps.score <= 170 ? findCheckout(ps.score, dartsLeft, game.options.out) : null;
            return { main: ps.score, finish: path, lines };
        }
        case "CRICKET":
            return {
                main: ps.points,
                mainLabel: "Punkte",
                lines: [`Marks pro Runde: ${fmt.dec(st.mpr)}`]
            };
        case "ATC": {
            const target = state.targets[ps.index];
            return {
                main: target === undefined ? "Fertig" : target === 25 ? "Bull" : target,
                mainLabel: "Nächstes Ziel",
                lines: [`Geschafft: ${ps.index}/${state.targets.length}`, `Trefferquote: ${fmt.pct(st.hitRate)}`]
            };
        }
        case "G121": {
            const done = ps.attemptsDone >= game.options.attempts;
            const lines = done
                ? ["Alle Versuche gemacht"]
                : [`Ziel ${ps.target}, Versuch ${ps.attemptsDone + 1}/${game.options.attempts}`,
                    `Aufnahme ${ps.turnInAttempt + 1}/3`];
            lines.push(`Geschafft: ${ps.successes}, bestes Ziel: ${ps.best || "-"}`);
            const path = done ? null : findCheckout(ps.remaining, dartsLeft, "double");
            return { main: done ? "Fertig" : ps.remaining, finish: path, lines };
        }
        case "FREE":
            return {
                main: ps.total,
                mainLabel: "Punkte",
                lines: [`Letzte Aufnahme: ${last ? last.points : "-"}`, `Pro Aufnahme: ${fmt.dec(st.perTurn)}`]
            };
        default:
            return { main: "", lines: [] };
    }
}

function renderCricketBoard() {
    const container = document.getElementById("cricket-board");
    const markSymbol = ["", "/", "X", "Ⓧ"];
    const header = h("tr", {}, h("th", { text: "" }), game.players.map((p) => h("th", { text: p.name })));
    const rows = CRICKET_NUMBERS.map((n) => {
        const closedByAll = state.ps.every((ps) => ps.marks[n] >= 3);
        return h("tr", { class: closedByAll ? "closed" : "" },
            h("th", { text: n === 25 ? "Bull" : n }),
            state.ps.map((ps, p) => h("td", {
                class: !state.finished && state.current === p ? "current" : "",
                text: markSymbol[ps.marks[n]]
            })));
    });
    container.replaceChildren(h("table", { class: "cricket-table" }, h("thead", {}, header), h("tbody", {}, rows)));
}

/********* Spielende *********/

function renderResult() {
    const overlay = document.getElementById("result-overlay");
    if (!state.finished) {
        overlay.hidden = true;
        return;
    }

    const title = state.winner === null ? "Unentschieden!" : `${game.players[state.winner].name} gewinnt!`;
    const koDraw = game.tournament && state.winner === null && !game.tournament.drawAllowed;
    overlay.replaceChildren(
        h("div", { class: "result-box" },
            h("h2", { text: title }),
            h("div", { class: "result-list" },
                game.players.map((player, p) => h("div", { class: "result-item" },
                    h("strong", { text: player.name }),
                    h("span", { text: gameStatsLine(game.mode, playerGameStats(state, p)) })))),
            koDraw ? h("p", { class: "hint", text: "Im K.-o. braucht es einen Sieger. Das Spiel wird gespeichert und neu gestartet." }) : null,
            h("div", { class: "result-buttons" },
                h("button", { text: "Rückgängig", onclick: undo }),
                game.tournament
                    ? h("button", { class: "primary-btn", text: koDraw ? "Nochmal spielen" : "Speichern & zum Turnier", onclick: () => finishGame(false) })
                    : [
                        h("button", { text: "Revanche", onclick: () => finishGame(true) }),
                        h("button", { class: "primary-btn", text: "Speichern & beenden", onclick: () => finishGame(false) })
                    ]))
    );
    overlay.hidden = false;
}

async function finishGame(rematch) {
    game.finishedAt = new Date().toISOString();
    game.winner = state.winner;
    game.legsWon = state.legsWon;
    showLoader(rematch ? "Revanche wird gestartet …" : "Spiel wird gespeichert …");
    await saveQueue;
    await saveFinishedGame(game);
    await Store.remove("currentGame");

    if (game.tournament) {
        await finishTournamentGame();
        return;
    }
    if (rematch) {
        // gleiche Spieler, Startreihenfolge eins weiter
        const players = [...game.players.slice(1), game.players[0]];
        await startNewGame(game.mode, game.options, players);
    } else {
        bar("../mainPages/index.html");
    }
}

// Ergebnis ins Turnier eintragen; Unentschieden im K.-o.: dasselbe Spiel nochmal
async function finishTournamentGame() {
    const { id, matchId } = game.tournament;
    const tournament = (await loadTournaments()).find((t) => t.id === id);
    if (tournament && recordTournamentResult(tournament, matchId, game) === "draw") {
        await startNewGame(game.mode, game.options, game.players, { tournament: game.tournament });
        return;
    }
    if (tournament) await saveTournament(tournament);
    bar(tournamentUrl());
}

function homeUrl() {
    return game?.tournament ? tournamentUrl() : "../mainPages/index.html";
}

function tournamentUrl() {
    return `../mainPages/tournament.html?id=${encodeURIComponent(game.tournament.id)}`;
}

async function abortGame() {
    if (!confirm("Spiel wirklich abbrechen? Es wird nicht gespeichert.")) return;
    clearTimeout(botTimer);
    await saveQueue;
    await Store.remove("currentGame");
    bar(homeUrl());
}

function backBtn() {
    // Spiel bleibt gespeichert und kann auf der Hauptseite fortgesetzt werden
    bar(homeUrl());
}

/********* Bots *********/

function scheduleBot() {
    if (botTimer || state.finished) return;
    const player = game.players[state.current];
    if (!player.bot) return;

    botTimer = setTimeout(() => {
        botTimer = null;
        const hit = simulateThrowPoint(botTarget(state), player.level ?? settings.botLevel);
        addDart(hit.field, hit);
    }, settings.botDelayMs);
}

/********* Ton *********/

// Ton-Schalter neben dem Kamera-Schalter; gemerkt in den Einstellungen
function initSoundToggle() {
    Sound.configure(settings.sound);
    const bar = document.querySelector(".camera-bar");
    if (!bar) return;
    const button = h("button", {
        type: "button", class: "camera-toggle sound-toggle", "aria-label": "Ton",
        onclick: () => {
            settings = { ...settings, sound: { ...Sound.settings, enabled: !Sound.settings.enabled } };
            Sound.configure(settings.sound);
            Store.set("settings", settings);
            update();
        }
    });
    const update = () => {
        const on = Sound.settings.enabled;
        button.classList.toggle("on", on);
        button.setAttribute("aria-pressed", String(on));
        button.replaceChildren(
            icon(on ? "M11 5L6 9H2v6h4l5 4V5zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" : "M11 5L6 9H2v6h4l5 4V5zM22 9l-6 6M16 9l6 6"),
            h("span", { text: "Ton" }));
    };
    update();
    bar.insertBefore(button, bar.querySelector(".camera-status"));
}

/********* Hinweise *********/

let toastTimer = null;
function toast(text) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = text;
    el.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("visible"), 1800);
}
