/********* Turnier-Seite: Übersicht, Anlegen, Turnierbaum *********/

const LOBBY_KEY = "tournamentLobby"; // Spielerliste beim Anlegen, nur in diesem Browser
let tPlayers = [];
let knownPlayers = [];
let tournament = null;
let currentTab = null;

document.addEventListener("DOMContentLoaded", () => runPage(async () => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("id")) await showTournament(params.get("id"));
    else if (params.has("new")) await showCreate();
    else await showList();
}));

function showSection(id) {
    for (const section of ["t-list", "t-create", "t-view"]) {
        document.getElementById(section).hidden = section !== id;
    }
}

/********* Übersicht *********/

async function showList() {
    showSection("t-list");
    document.getElementById("new-tournament").addEventListener("click", () => bar("tournament.html?new"));
    const list = (await loadTournaments()).sort((a, b) =>
        Number(Boolean(a.finishedAt)) - Number(Boolean(b.finishedAt)) || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    const box = document.getElementById("t-list-items");
    if (list.length === 0) {
        box.replaceChildren(h("div", { class: "empty-state" },
            h("p", { text: "Noch kein Turnier." }),
            h("p", { class: "hint", text: "Lege eins an: Format wählen, Spielmodus wählen, Spieler eintragen. Die Spiele startest du dann direkt aus dem Turnierbaum." })));
        return;
    }
    box.replaceChildren(...list.map(tournamentCard));
    animateList(box.children);
}

function tournamentCard(t) {
    const analysis = analyzeTournament(t);
    const total = playableMatches(t, analysis).length;
    const done = playableMatches(t, analysis).filter((m) => analysis.info.get(m.id).status === "done").length;
    const status = analysis.finished
        ? `Sieger: ${t.players[analysis.ranking[0]]?.name ?? "-"}`
        : `${done} von ${total} Spielen`;
    return h("div", { class: "game-card" },
        h("button", { class: "game-card-head", onclick: () => bar(`tournament.html?id=${encodeURIComponent(t.id)}`) },
            h("span", { class: "game-card-players", text: t.name }),
            h("span", { class: "game-card-date", text: `${TOURNAMENT_FORMATS[t.format].label} · ${MODES[t.mode].label} · ${t.players.length} Spieler` }),
            h("span", { class: analysis.finished ? "game-card-winner" : "badge", text: status })));
}

// Spiele, die wirklich gespielt werden (ohne Freilose und nicht nötige Entscheidungsspiele)
function playableMatches(t, analysis) {
    return t.matches.filter((m) => !["bye", "skipped"].includes(analysis.info.get(m.id).status));
}

/********* Anlegen *********/

async function showCreate() {
    showSection("t-create");
    document.getElementById("page-title").textContent = "Neues Turnier";
    tPlayers = readTournamentLobby();
    showMode("format-ko", "format");
    restoreModeChoice();

    document.getElementById("add-player").addEventListener("click", addHuman);
    document.getElementById("player-input").addEventListener("keydown", (event) => {
        if (event.key === "Enter") addHuman();
    });
    document.getElementById("add-bot").addEventListener("click", addBot);
    document.getElementById("t-start").addEventListener("click", () => withButtonLoading(document.getElementById("t-start"), startTournament));
    document.querySelectorAll("#t-create form").forEach((form) => {
        form.addEventListener("submit", (event) => event.preventDefault());
        form.addEventListener("change", renderSummary);
    });
    document.querySelector('[data-group="format"]').addEventListener("modechange", renderSummary);

    const settings = await loadSettings();
    document.getElementById("bot-level").value = settings.botLevel;
    knownPlayers = await loadKnownPlayers();
    document.getElementById("known-players").replaceChildren(...knownPlayers.map((p) => h("option", { value: p.name })));
    renderPlayers();
}

function restoreModeChoice() {
    try {
        const saved = JSON.parse(localStorage.getItem("lastModeChoice") ?? "null");
        for (const [mode, options] of Object.entries(saved?.options ?? {})) writeOptions(mode, options);
        showMode(`mode-${saved?.mode && MODES[saved.mode] ? saved.mode : "X01"}`, "mode");
    } catch {
        showMode("mode-X01", "mode");
    }
}

function selectedFromGroup(group, prefix) {
    const active = document.querySelector(`[data-group="${group}"] .selection-btn button.active`);
    return active ? active.dataset.target.replace(prefix, "") : null;
}

function readFormatConfig(format) {
    const form = document.getElementById(`format-${format}`);
    const config = { thirdPlace: false, twoLegs: false, groupCount: 2, advance: 2 };
    for (const el of form.elements) {
        if (!el.name) continue;
        config[el.name] = el.type === "checkbox" ? el.checked : parseInt(el.value, 10);
    }
    return config;
}

// Fehler, warum das Turnier so nicht geht, sonst null
function setupProblem(format, config, count) {
    const min = TOURNAMENT_FORMATS[format].min;
    if (count < min) return `Für ${TOURNAMENT_FORMATS[format].label} braucht es mindestens ${min} Spieler.`;
    if (count > TOURNAMENT_MAX_PLAYERS) return `Maximal ${TOURNAMENT_MAX_PLAYERS} Spieler.`;
    if (format === "groups") {
        const smallest = Math.floor(count / config.groupCount);
        if (smallest < 2) return `${config.groupCount} Gruppen brauchen mindestens ${config.groupCount * 2} Spieler.`;
        if (config.advance >= smallest) return `In der kleinsten Gruppe sind ${smallest} Spieler. Es können höchstens ${smallest - 1} pro Gruppe weiterkommen.`;
    }
    return null;
}

function renderSummary() {
    const format = selectedFromGroup("format", "format-");
    const summary = document.getElementById("t-summary");
    const button = document.getElementById("t-start");
    if (!format) return;
    const config = readFormatConfig(format);
    const problem = setupProblem(format, config, tPlayers.length);
    if (problem) {
        summary.textContent = problem;
        summary.classList.add("error");
        button.disabled = true;
        return;
    }
    // Probe-Turnier, nur um die Zahl der Spiele zu zeigen
    const probe = createTournament({ name: "", format, mode: "X01", options: {}, players: tPlayers, config });
    const games = playableMatches(probe, analyzeTournament(probe)).filter((m) => !m.ifNeeded).length;
    summary.textContent = `${tPlayers.length} Spieler · ${games} Spiele${format === "double" ? " (+ evtl. Entscheidungsspiel)" : ""}`;
    summary.classList.remove("error");
    button.disabled = false;
}

function readTournamentLobby() {
    try {
        const saved = JSON.parse(localStorage.getItem(LOBBY_KEY) ?? "[]");
        return Array.isArray(saved) ? saved.filter((p) => p && typeof p.name === "string") : [];
    } catch {
        return [];
    }
}

function saveTournamentLobby() {
    try {
        localStorage.setItem(LOBBY_KEY, JSON.stringify(tPlayers));
    } catch {
        // egal
    }
}

function renderPlayers() {
    const list = document.getElementById("t-players");
    if (tPlayers.length === 0) {
        list.replaceChildren(h("div", { class: "hint", text: "Noch keine Spieler." }));
    } else {
        list.replaceChildren(...tPlayers.map((player, index) =>
            h("div", { class: "player-item" },
                h("span", { class: "player-index", text: index + 1 }),
                avatar(player),
                h("span", { class: "player-name" },
                    player.name,
                    player.bot ? h("span", { class: "hint", text: ` · ${BOT_LEVELS[player.level] ?? "Mittel"}` }) : null),
                h("span", { class: "player-actions" },
                    h("button", { class: "icon-btn", "aria-label": `${player.name} nach oben`, title: "Nach oben schieben", disabled: index === 0, onclick: () => movePlayer(index) },
                        icon("M12 19V5M5 12l7-7 7 7")),
                    h("button", { class: "icon-btn delete-btn", "aria-label": `${player.name} entfernen`, title: "Entfernen", onclick: () => removePlayer(index) },
                        icon("M6 6l12 12M18 6L6 18"))))));
    }
    renderSummary();
}

function movePlayer(index) {
    [tPlayers[index - 1], tPlayers[index]] = [tPlayers[index], tPlayers[index - 1]];
    saveTournamentLobby();
    renderPlayers();
}

function removePlayer(index) {
    tPlayers.splice(index, 1);
    saveTournamentLobby();
    renderPlayers();
}

function addHuman() {
    const input = document.getElementById("player-input");
    const name = input.value.trim();
    if (!name) {
        input.focus();
        return;
    }
    if (tPlayers.length >= TOURNAMENT_MAX_PLAYERS) return alert(`Maximal ${TOURNAMENT_MAX_PLAYERS} Spieler.`);
    if (tPlayers.some((p) => p.name.toLowerCase() === name.toLowerCase())) return alert("Dieser Name ist schon dabei.");
    tPlayers.push({ name, bot: false });
    input.value = "";
    saveTournamentLobby();
    renderPlayers();
}

async function addBot() {
    if (tPlayers.length >= TOURNAMENT_MAX_PLAYERS) return alert(`Maximal ${TOURNAMENT_MAX_PLAYERS} Spieler.`);
    const level = document.getElementById("bot-level").value;
    tPlayers.push({ name: await randomBotName(tPlayers.map((p) => p.name)), bot: true, level });
    saveTournamentLobby();
    renderPlayers();
}

async function randomBotName(taken) {
    try {
        const response = await fetch("../saves/botNames.json");
        if (response.ok) {
            const free = (await response.json()).names.filter((name) => !taken.includes(name));
            if (free.length > 0) return free[Math.floor(Math.random() * free.length)];
        }
    } catch {
        // dann Nummer
    }
    let name;
    do {
        name = `Bot#${Math.floor(Math.random() * 900) + 100}`;
    } while (taken.includes(name));
    return name;
}

async function startTournament() {
    const format = selectedFromGroup("format", "format-");
    const mode = selectedFromGroup("mode", "mode-");
    if (!format || !mode) return alert("Bitte Format und Spielmodus wählen.");
    const config = readFormatConfig(format);
    const problem = setupProblem(format, config, tPlayers.length);
    if (problem) return alert(problem);

    const players = tPlayers.map((p) => ({ ...p }));
    if (document.getElementById("t-shuffle").checked) {
        for (let i = players.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [players[i], players[j]] = [players[j], players[i]];
        }
    }
    const name = document.getElementById("t-name").value.trim() || `Turnier ${new Date().toLocaleDateString("de-DE")}`;
    const t = createTournament({ name, format, mode, options: readOptions(mode), players, config });

    // neue Namen in die Spielerliste übernehmen
    const known = new Set(knownPlayers.map((p) => p.name));
    const newPlayers = players.filter((p) => !p.bot && !known.has(p.name));
    if (newPlayers.length > 0) await Store.set("players", [...knownPlayers, ...newPlayers.map((p) => ({ name: p.name }))]);

    await saveTournament(t);
    bar(`tournament.html?id=${encodeURIComponent(t.id)}`);
}

/********* Turnier anzeigen *********/

async function showTournament(id) {
    showSection("t-view");
    tournament = (await loadTournaments()).find((t) => t.id === id) ?? null;
    if (!tournament) {
        document.getElementById("t-view").replaceChildren(h("div", { class: "empty-state" },
            h("p", { text: "Dieses Turnier gibt es nicht (mehr)." }),
            h("button", { class: "primary-btn", text: "Zur Übersicht", onclick: () => bar("tournament.html") })));
        return;
    }
    document.getElementById("page-title").textContent = tournament.name;
    renderTournament();
}

function renderTournament() {
    const t = tournament;
    const analysis = analyzeTournament(t);
    const playable = playableMatches(t, analysis);
    const done = playable.filter((m) => analysis.info.get(m.id).status === "done").length;
    const ready = t.matches.filter((m) => analysis.info.get(m.id).status === "ready");
    const tabs = viewTabs(t);
    if (!tabs.some((tab) => tab.id === currentTab)) currentTab = tabs[0].id;

    document.getElementById("t-view").replaceChildren(...[
        h("p", { class: "hint t-desc", text: describeTournament(t) }),
        analysis.finished ? podium(t, analysis.ranking) : null,
        h("div", { class: "t-progress", role: "img", "aria-label": `${done} von ${playable.length} Spielen gespielt` },
            h("div", { class: "t-progress-bar", style: `width: ${playable.length ? (done / playable.length) * 100 : 0}%` }),
            h("span", { text: `${done} von ${playable.length} Spielen` })),
        ready.length
            ? h("div", { class: "t-next" },
                h("h3", { text: "Als Nächstes" }),
                h("div", { class: "t-next-list" }, ready.slice(0, 4).map((m) => matchCard(m, analysis, true))))
            : null,
        tabs.length > 1
            ? h("div", { class: "selection-btn segmented t-tabs" }, tabs.map((tab) => h("button", {
                class: tab.id === currentTab ? "active" : "",
                text: tab.label,
                onclick: () => {
                    currentTab = tab.id;
                    renderTournament();
                }
            })))
            : null,
        h("div", { class: "t-tab-content" }, tabs.find((tab) => tab.id === currentTab).render(analysis)),
        h("div", { class: "settings-row t-footer" },
            h("button", { class: "input-btn", text: "Alle Turniere", onclick: () => bar("tournament.html") }),
            h("button", { class: "danger-btn", text: "Turnier löschen", onclick: deleteTournament }))
    ].filter(Boolean));
}

function viewTabs(t) {
    const koRounds = (stage) => (analysis) => bracket(t.matches.filter((m) => m.stage === stage), analysis, stage);
    switch (t.format) {
        case "ko":
            return [{ id: "ko", label: "Turnierbaum", render: (a) => [koRounds("ko")(a), thirdPlace(a)] }];
        case "double":
            return [
                { id: "wb", label: "Gewinnerrunde", render: koRounds("wb") },
                { id: "lb", label: "Verliererrunde", render: koRounds("lb") },
                { id: "final", label: "Finale", render: (a) => matchList(t.matches.filter((m) => m.stage === "final"), a) }
            ];
        case "league":
            return [
                { id: "table", label: "Tabelle", render: () => standingsTable(t.players.map((_, i) => i), (m) => m.stage === "league") },
                { id: "plan", label: "Spielplan", render: (a) => schedule(t.matches.filter((m) => m.stage === "league"), a) }
            ];
        case "groups":
            return [
                { id: "groups", label: "Gruppen", render: (a) => t.groups.map((members, g) => groupBlock(members, g, a)) },
                { id: "ko", label: "K.-o.-Runde", render: (a) => [koRounds("ko")(a), thirdPlace(a)] }
            ];
        default:
            return [];
    }
}

function thirdPlace(analysis) {
    const match = tournament.matches.find((m) => m.stage === "third");
    return match ? h("div", { class: "t-third" }, h("h3", { text: "Spiel um Platz 3" }), matchCard(match, analysis)) : null;
}

function podium(t, ranking) {
    const medal = ["1.", "2.", "3."];
    return h("div", { class: "t-podium" },
        h("div", { class: "t-champion" },
            icon("M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4zM7 6H4a3 3 0 0 0 3 4M17 6h3a3 3 0 0 1-3 4"),
            h("div", {},
                h("span", { class: "t-champion-label", text: "Turniersieger" }),
                h("strong", { text: t.players[ranking[0]].name }))),
        h("ol", { class: "t-places" }, ranking.slice(1, 3).map((p, i) => h("li", {},
            h("span", { class: "t-place-num", text: medal[i + 1] }), t.players[p].name))));
}

/********* Spiele *********/

function matchLabel(m) {
    const t = tournament;
    const rounds = (stage) => Math.max(...t.matches.filter((x) => x.stage === stage).map((x) => x.round));
    switch (m.stage) {
        case "ko": return koRoundName(rounds("ko") - m.round + 1);
        case "third": return "Spiel um Platz 3";
        case "wb": return `Gewinnerrunde · ${koRoundName(rounds("wb") - m.round + 1)}`;
        case "lb": return `Verliererrunde · Runde ${m.round}`;
        case "final": return m.round === 1 ? "Finale" : "Entscheidungsspiel";
        case "league": return `Spieltag ${m.round}`;
        case "group": return `${groupName(m.group)} · Spieltag ${m.round}`;
        default: return "";
    }
}

function playerName(p) {
    if (p === BYE) return "Freilos";
    if (p === null || p === undefined) return "offen";
    return tournament.players[p].name;
}

function matchCard(m, analysis, showLabel = false) {
    const info = analysis.info.get(m.id);
    const legs = m.result?.legs ?? [];
    const side = (key, index) => {
        const p = info[key];
        const won = info.winner !== null && info.winner === p && p !== BYE;
        return h("div", { class: `t-side${won ? " won" : ""}${p === BYE || p === null ? " empty" : ""}` },
            h("span", { class: "t-side-name", text: playerName(p) }),
            tournament.players[p]?.bot ? h("span", { class: "t-bot", text: "Bot" }) : null,
            info.status === "done" ? h("span", { class: "t-legs", text: legs[index] ?? "" }) : null);
    };
    const ready = info.status === "ready";
    const bots = ready && tournament.players[info.a].bot && tournament.players[info.b].bot;
    const resettable = info.status === "done" && canResetMatch(tournament, m.id);
    return h("div", { class: `t-match status-${info.status}` },
        showLabel || ready ? h("div", { class: "t-match-label", text: matchLabel(m) }) : null,
        side("a", 0),
        side("b", 1),
        info.status === "done" && m.result && !m.result.winner ? h("div", { class: "t-match-note", text: "Unentschieden" }) : null,
        info.status === "skipped" ? h("div", { class: "t-match-note", text: "nicht nötig" }) : null,
        ready
            ? h("button", { class: "input-btn primary-btn t-play", text: bots ? "Ausspielen" : "Spielen", onclick: (event) => playMatch(m, event.currentTarget) })
            : null,
        resettable
            ? h("button", { class: "link-btn t-reset", text: "Ergebnis zurücksetzen", onclick: () => resetResult(m) })
            : null);
}

function matchList(matches, analysis) {
    return h("div", { class: "t-match-list" }, matches.map((m) => matchCard(m, analysis, true)));
}

// Turnierbaum: eine Spalte pro Runde, waagrecht scrollbar
function bracket(matches, analysis, stage) {
    if (matches.length === 0) return h("p", { class: "hint", text: "Keine Spiele." });
    const rounds = [...new Set(matches.map((m) => m.round))].sort((a, b) => a - b);
    const last = rounds.at(-1);
    return h("div", { class: "bracket" }, rounds.map((round) => {
        const inRound = matches.filter((m) => m.round === round);
        // reine Freilos-Spiele ohne Spieler nicht zeigen
        const visible = inRound.filter((m) => !(analysis.info.get(m.id).a === BYE && analysis.info.get(m.id).b === BYE));
        const title = stage === "lb" ? `Runde ${round}` : koRoundName(last - round + 1);
        return h("div", { class: "bracket-round" },
            h("div", { class: "bracket-title", text: title }),
            h("div", { class: "bracket-matches" }, visible.map((m) => matchCard(m, analysis))));
    }));
}

function schedule(matches, analysis) {
    const rounds = [...new Set(matches.map((m) => m.round))].sort((a, b) => a - b);
    return rounds.map((round) => h("div", { class: "t-day" },
        h("h3", { text: `Spieltag ${round}` }),
        matchList(matches.filter((m) => m.round === round), analysis)));
}

function groupBlock(members, g, analysis) {
    const matches = tournament.matches.filter((m) => m.stage === "group" && m.group === g);
    return h("div", { class: "t-group" },
        h("h3", { text: groupName(g) }),
        standingsTable(members, (m) => m.stage === "group" && m.group === g, tournament.config.advance),
        h("details", { class: "t-group-matches" },
            h("summary", { text: `Spiele (${matches.filter((m) => analysis.info.get(m.id).done).length}/${matches.length})` }),
            matchList(matches, analysis)));
}

function standingsTable(members, filter, advance = 0) {
    const rows = standings(tournament, members, filter);
    return h("div", { class: "table-scroll" },
        h("table", { class: "stats-table t-table" },
            h("thead", {}, h("tr", {}, ["#", "Spieler", "Sp", "S", "U", "N", "Legs", "Diff", "Pkt"].map((label) => h("th", { text: label })))),
            h("tbody", {}, rows.map((row, i) => h("tr", { class: i < advance ? "advance" : "" },
                h("td", { text: i + 1 }),
                h("th", { text: tournament.players[row.player].name }),
                h("td", { text: row.played }),
                h("td", { text: row.won }),
                h("td", { text: row.draw }),
                h("td", { text: row.lost }),
                h("td", { text: `${row.legsFor}:${row.legsAgainst}` }),
                h("td", { text: (row.legsFor - row.legsAgainst > 0 ? "+" : "") + (row.legsFor - row.legsAgainst) }),
                h("td", { class: "t-points", text: row.points }))))));
}

/********* Aktionen *********/

async function playMatch(m, button) {
    const info = analyzeTournament(tournament).info.get(m.id);
    if (info.status !== "ready") return;
    const players = [tournament.players[info.a], tournament.players[info.b]].map((p) => ({ ...p }));

    if (players.every((p) => p.bot)) {
        await withButtonLoading(button, async () => {
            let game = null;
            let outcome = "draw";
            for (let i = 0; i < 5 && outcome === "draw"; i++) {
                game = simulateBotGame(tournament.mode, tournament.options, players);
                if (!game) break;
                game.tournament = { id: tournament.id, matchId: m.id, name: tournament.name, label: matchLabel(m) };
                outcome = recordTournamentResult(tournament, m.id, game);
            }
            if (!game || outcome !== "ok") return alert("Das Spiel ließ sich nicht ausspielen. Bitte nochmal versuchen.");
            await saveFinishedGame(game);
            await saveTournament(tournament);
            renderTournament();
        });
        return;
    }

    const running = await Store.get("currentGame", null);
    if (running && !confirm("Es läuft noch ein Spiel. Trotzdem dieses starten? Das alte wird verworfen.")) return;
    await startNewGame(tournament.mode, tournament.options, players, {
        tournament: { id: tournament.id, matchId: m.id, name: tournament.name, label: matchLabel(m), drawAllowed: allowsDraw(m) }
    });
}

async function resetResult(m) {
    if (!confirm("Ergebnis dieses Spiels zurücksetzen? Das Spiel bleibt im Verlauf, zählt aber nicht mehr fürs Turnier.")) return;
    if (!resetMatch(tournament, m.id)) return;
    await saveTournament(tournament);
    renderTournament();
}

async function deleteTournament() {
    if (!confirm(`Turnier „${tournament.name}“ löschen? Die gespielten Spiele bleiben im Verlauf.`)) return;
    const list = (await loadTournaments()).filter((t) => t.id !== tournament.id);
    await Store.set("tournaments", list);
    bar("tournament.html");
}
