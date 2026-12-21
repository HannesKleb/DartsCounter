/********* Turniere: Aufbau, Ergebnisse, Tabellen *********/

// Ein Turnier speichert nur Spieler, Spiele und Ergebnisse. Wer in welchem Spiel steht,
// wird jedes Mal aus den Ergebnissen berechnet (wie beim Spiel aus den Darts).
// Ein Platz in einem Spiel ("Slot") ist:
//   { player: i }          fester Spieler (Index in t.players)
//   { bye: true }          Freilos
//   { winnerOf: id }       Sieger eines anderen Spiels, { loserOf: id } Verlierer
//   { groupRank: [g, r] }  Platz r (0 = Erster) in Gruppe g
//   { sideOf: [id, "a"] }  derselbe Spieler wie in einem anderen Spiel (Final-Rückspiel)

const TOURNAMENT_FORMATS = {
    ko: { label: "K.-o.-System", sub: "Verlierer scheidet aus", min: 2 },
    double: { label: "Doppel-K.-o.", sub: "raus erst nach 2 Niederlagen", min: 3 },
    league: { label: "Jeder gegen jeden", sub: "Liga mit Tabelle", min: 2 },
    groups: { label: "Gruppen + K.-o.", sub: "erst Gruppen, dann Turnierbaum", min: 4 }
};
const TOURNAMENT_MAX_PLAYERS = 32;
const BYE = -1;
const POINTS_WIN = 2;
const POINTS_DRAW = 1;

/********* Anlegen *********/

// config: { thirdPlace, twoLegs (Hin- und Rückrunde), groupCount, advance }
function createTournament({ name, format, mode, options, players, config }) {
    const t = {
        id: newId(),
        name,
        format,
        mode,
        options,
        players,
        config,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        groups: [],
        matches: []
    };
    const all = players.map((_, i) => ({ player: i }));

    if (format === "ko") {
        buildKo(t, all, "ko", config.thirdPlace);
    } else if (format === "double") {
        buildDouble(t, all);
    } else if (format === "league") {
        buildRoundRobin(t, players.map((_, i) => i), "league", null, config.twoLegs);
    } else if (format === "groups") {
        // Schlange verteilen: A B C C B A ..., damit die Gruppen gleich stark sind
        const count = config.groupCount;
        t.groups = Array.from({ length: count }, () => []);
        players.forEach((_, i) => {
            const lap = Math.floor(i / count);
            const pos = i % count;
            t.groups[lap % 2 === 0 ? pos : count - 1 - pos].push(i);
        });
        t.groups.forEach((members, g) => buildRoundRobin(t, members, "group", g, config.twoLegs));
        // Erste aller Gruppen, dann Zweite usw.: so treffen Gruppensieger auf Zweite anderer Gruppen
        const qualifiers = [];
        for (let r = 0; r < config.advance; r++) {
            for (let g = 0; g < count; g++) qualifiers.push({ groupRank: [g, r] });
        }
        buildKo(t, qualifiers, "ko", config.thirdPlace);
    }
    return t;
}

// Setzliste für einen Baum mit size Plätzen: 1 gegen size, 2 gegen size-1 … (Starke treffen sich spät)
function seedOrder(size) {
    let order = [1];
    while (order.length < size) {
        const n = order.length * 2;
        order = order.flatMap((s) => [s, n + 1 - s]);
    }
    return order;
}

function addMatch(t, match) {
    t.matches.push({ result: null, ...match });
    return match.id;
}

// K.-o.-Baum; fehlende Plätze werden Freilose für die Besten der Setzliste
function buildKo(t, slots, stage, thirdPlace) {
    const size = 2 ** Math.ceil(Math.log2(Math.max(2, slots.length)));
    const order = seedOrder(size);
    let previous = [];
    for (let i = 0; i < size / 2; i++) {
        previous.push(addMatch(t, {
            id: `${stage}1-${i}`, stage, round: 1,
            a: slots[order[2 * i] - 1] ?? { bye: true },
            b: slots[order[2 * i + 1] - 1] ?? { bye: true }
        }));
    }
    let round = 1;
    const rounds = [previous];
    while (previous.length > 1) {
        round++;
        const next = [];
        for (let i = 0; i < previous.length / 2; i++) {
            next.push(addMatch(t, {
                id: `${stage}${round}-${i}`, stage, round,
                a: { winnerOf: previous[2 * i] },
                b: { winnerOf: previous[2 * i + 1] }
            }));
        }
        rounds.push(next);
        previous = next;
    }
    if (thirdPlace && rounds.length >= 2) {
        const semis = rounds.at(-2);
        addMatch(t, { id: `${stage}-third`, stage: "third", round, a: { loserOf: semis[0] }, b: { loserOf: semis[1] } });
    }
    return rounds;
}

// Doppel-K.-o.: Gewinnerrunde, Verliererrunde, Finale (+ Rückspiel, falls der Sieger der Verliererrunde gewinnt)
function buildDouble(t, slots) {
    const wb = buildKo(t, slots, "wb", false);
    const k = wb.length;
    let previous = [];
    let lbRound = 1;
    for (let i = 0; i < wb[0].length / 2; i++) {
        previous.push(addMatch(t, {
            id: `lb1-${i}`, stage: "lb", round: 1,
            a: { loserOf: wb[0][2 * i] }, b: { loserOf: wb[0][2 * i + 1] }
        }));
    }
    for (let j = 1; j < k; j++) {
        // Verlierer der Gewinnerrunde steigen ein (umgekehrte Reihenfolge, damit es selten Wiederholungen gibt)
        lbRound++;
        const dropIn = wb[j];
        const major = previous.map((id, i) => addMatch(t, {
            id: `lb${lbRound}-${i}`, stage: "lb", round: lbRound,
            a: { winnerOf: id }, b: { loserOf: dropIn[dropIn.length - 1 - i] }
        }));
        previous = major;
        if (j < k - 1) {
            lbRound++;
            const minor = [];
            for (let i = 0; i < major.length / 2; i++) {
                minor.push(addMatch(t, {
                    id: `lb${lbRound}-${i}`, stage: "lb", round: lbRound,
                    a: { winnerOf: major[2 * i] }, b: { winnerOf: major[2 * i + 1] }
                }));
            }
            previous = minor;
        }
    }
    const final = addMatch(t, { id: "final", stage: "final", round: 1, a: { winnerOf: wb.at(-1)[0] }, b: { winnerOf: previous[0] } });
    addMatch(t, { id: "final2", stage: "final", round: 2, ifNeeded: final, a: { sideOf: [final, "a"] }, b: { sideOf: [final, "b"] } });
}

// Jeder gegen jeden nach dem Kreis-Verfahren: jeder spielt pro Spieltag höchstens einmal
function buildRoundRobin(t, members, stage, group, twoLegs) {
    const list = [...members];
    if (list.length % 2 === 1) list.push(null); // spielfrei
    const n = list.length;
    const rounds = n - 1;
    const pairs = [];
    for (let r = 0; r < rounds; r++) {
        const day = [];
        for (let i = 0; i < n / 2; i++) {
            const a = list[i];
            const b = list[n - 1 - i];
            if (a !== null && b !== null) day.push(r % 2 === 0 ? [a, b] : [b, a]); // Anwurf wechselt
        }
        pairs.push(day);
        list.splice(1, 0, list.pop()); // alle außer dem ersten rücken eins weiter
    }
    const legs = twoLegs ? [pairs, pairs.map((day) => day.map(([a, b]) => [b, a]))] : [pairs];
    const prefix = group === null ? stage : `${stage}${group}`;
    legs.flat().forEach((day, d) => {
        day.forEach(([a, b], i) => addMatch(t, {
            id: `${prefix}-${d + 1}-${i}`, stage, round: d + 1, group,
            a: { player: a }, b: { player: b }
        }));
    });
}

/********* Auswerten *********/

// Berechnet für jedes Spiel die Spieler und den Stand. Spiele hängen nur von früheren Spielen ab.
function analyzeTournament(t) {
    const byId = new Map();
    const info = new Map();
    const groupTables = new Map();
    t.matches.forEach((m) => byId.set(m.id, m));

    const groupDone = (g) => t.matches.filter((m) => m.stage === "group" && m.group === g).every((m) => info.get(m.id)?.done);

    const resolve = (slot) => {
        if ("player" in slot) return slot.player;
        if (slot.bye) return BYE;
        if (slot.winnerOf) return info.get(slot.winnerOf)?.winner ?? null;
        if (slot.loserOf) return info.get(slot.loserOf)?.loser ?? null;
        if (slot.sideOf) {
            const [id, side] = slot.sideOf;
            return info.get(id)?.[side] ?? null;
        }
        if (slot.groupRank) {
            const [g, r] = slot.groupRank;
            if (!groupDone(g)) return null;
            if (!groupTables.has(g)) groupTables.set(g, standings(t, t.groups[g], (m) => m.stage === "group" && m.group === g));
            return groupTables.get(g)[r]?.player ?? BYE;
        }
        return null;
    };

    for (const m of t.matches) {
        const a = resolve(m.a);
        const b = resolve(m.b);
        const entry = { a, b, status: "waiting", winner: null, loser: null, done: false };
        if (m.ifNeeded) {
            const first = byId.get(m.ifNeeded);
            if (first.result && first.result.winner === "a") {
                entry.status = "skipped";
                entry.done = true;
            }
        }
        if (!entry.done && a !== null && b !== null) {
            if (a === BYE || b === BYE) {
                entry.status = "bye";
                entry.done = true;
                entry.winner = a === BYE ? b : a;
                entry.loser = BYE;
            } else if (m.result) {
                entry.status = "done";
                entry.done = true;
                if (m.result.winner) {
                    entry.winner = m.result.winner === "a" ? a : b;
                    entry.loser = m.result.winner === "a" ? b : a;
                }
            } else if (!m.ifNeeded || byId.get(m.ifNeeded).result) {
                entry.status = "ready";
            }
        }
        info.set(m.id, entry);
    }

    const finished = t.matches.every((m) => info.get(m.id).done);
    return { info, finished, ranking: finalRanking(t, info, finished) };
}

// Tabelle: 2 Punkte für Sieg, 1 für Unentschieden; dann Leg-Differenz, gewonnene Legs, Setzliste
function standings(t, members, filter) {
    const rows = new Map(members.map((p) => [p, { player: p, played: 0, won: 0, draw: 0, lost: 0, legsFor: 0, legsAgainst: 0, points: 0 }]));
    for (const m of t.matches) {
        if (!filter(m) || !m.result) continue;
        const a = rows.get(m.a.player);
        const b = rows.get(m.b.player);
        if (!a || !b) continue;
        const [la, lb] = m.result.legs ?? [0, 0];
        a.played++;
        b.played++;
        a.legsFor += la;
        a.legsAgainst += lb;
        b.legsFor += lb;
        b.legsAgainst += la;
        if (m.result.winner === "a") {
            a.won++;
            b.lost++;
            a.points += POINTS_WIN;
        } else if (m.result.winner === "b") {
            b.won++;
            a.lost++;
            b.points += POINTS_WIN;
        } else {
            a.draw++;
            b.draw++;
            a.points += POINTS_DRAW;
            b.points += POINTS_DRAW;
        }
    }
    return [...rows.values()].sort((x, y) =>
        y.points - x.points ||
        (y.legsFor - y.legsAgainst) - (x.legsFor - x.legsAgainst) ||
        y.legsFor - x.legsFor ||
        x.player - y.player);
}

// Plätze 1-3 (bei Liga die ganze Tabelle), nur wenn das Turnier fertig ist
function finalRanking(t, info, finished) {
    if (!finished) return [];
    if (t.format === "league") {
        return standings(t, t.players.map((_, i) => i), (m) => m.stage === "league").map((row) => row.player);
    }
    const get = (id) => info.get(id);
    let final;
    if (t.format === "double") {
        final = get("final2").status === "done" ? get("final2") : get("final");
    } else {
        const ko = t.matches.filter((m) => m.stage === "ko");
        final = get(ko.at(-1).id);
    }
    const ranking = [final.winner, final.loser];
    const third = t.matches.find((m) => m.stage === "third");
    if (third && get(third.id).winner !== null) ranking.push(get(third.id).winner);
    return ranking.filter((p) => p !== null && p !== BYE);
}

/********* Ergebnisse *********/

// Ergebnis aus einem beendeten Spiel eintragen. Unentschieden zählt nur in Liga und Gruppen.
// Rückgabe: "ok", "draw" (K.-o.: nochmal spielen) oder "unknown"
function recordTournamentResult(t, matchId, game) {
    const match = t.matches.find((m) => m.id === matchId);
    if (!match) return "unknown";
    const winner = game.winner === 0 ? "a" : game.winner === 1 ? "b" : null;
    if (winner === null && !allowsDraw(match)) return "draw";
    match.result = {
        winner,
        legs: [game.legsWon?.[0] ?? (winner === "a" ? 1 : 0), game.legsWon?.[1] ?? (winner === "b" ? 1 : 0)],
        gameId: game.id
    };
    t.updatedAt = new Date().toISOString();
    if (analyzeTournament(t).finished && !t.finishedAt) t.finishedAt = t.updatedAt;
    return "ok";
}

function allowsDraw(match) {
    return match.stage === "league" || match.stage === "group";
}

// Zurücksetzen nur, solange kein späteres Spiel darauf aufbaut
function canResetMatch(t, matchId) {
    const match = t.matches.find((m) => m.id === matchId);
    if (!match?.result) return false;
    const dependsOn = (m) => [m.a, m.b].some((s) =>
        s.winnerOf === matchId || s.loserOf === matchId || s.sideOf?.[0] === matchId ||
        (match.stage === "group" && s.groupRank?.[0] === match.group)) || m.ifNeeded === matchId;
    return !t.matches.some((m) => m.result && dependsOn(m));
}

function resetMatch(t, matchId) {
    const match = t.matches.find((m) => m.id === matchId);
    if (!match || !canResetMatch(t, matchId)) return false;
    match.result = null;
    t.finishedAt = undefined;
    t.updatedAt = new Date().toISOString();
    return true;
}

/********* Bots unter sich *********/

// Bot gegen Bot sofort ausspielen (gleiche Regeln und Trefferstreuung wie im Spiel)
function simulateBotGame(mode, options, players) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const game = { id: newId(), mode, options, players, startedAt: new Date().toISOString(), darts: [] };
        const state = replayGame(game);
        for (let i = 0; i < 5000 && !state.finished; i++) {
            const dart = simulateThrow(botTarget(state), players[state.current].level ?? "medium");
            game.darts.push(dart);
            applyDart(state, dart);
        }
        if (!state.finished) continue;
        game.finishedAt = new Date().toISOString();
        game.winner = state.winner;
        game.legsWon = state.legsWon;
        return game;
    }
    return null;
}

/********* Texte *********/

function koRoundName(roundsLeft) {
    return { 1: "Finale", 2: "Halbfinale", 3: "Viertelfinale", 4: "Achtelfinale" }[roundsLeft] ?? `Runde der letzten ${2 ** roundsLeft}`;
}

function groupName(g) {
    return `Gruppe ${String.fromCharCode(65 + g)}`;
}

function describeTournament(t) {
    const parts = [TOURNAMENT_FORMATS[t.format].label];
    if (t.format === "groups") parts.push(`${t.groups.length} Gruppen, ${t.config.advance} weiter`);
    if ((t.format === "league" || t.format === "groups") && t.config.twoLegs) parts.push("Hin- und Rückrunde");
    if (t.config.thirdPlace && (t.format === "ko" || t.format === "groups")) parts.push("Spiel um Platz 3");
    parts.push(`${MODES[t.mode].label}: ${describeOptions(t.mode, t.options)}`);
    return parts.join(" · ");
}

/********* Speichern *********/

async function loadTournaments() {
    const list = await Store.get("tournaments", []);
    return Array.isArray(list) ? list : [];
}

async function saveTournament(t) {
    const list = await loadTournaments();
    const index = list.findIndex((x) => x.id === t.id);
    if (index >= 0) list[index] = t;
    else list.push(t);
    await Store.set("tournaments", list);
}
