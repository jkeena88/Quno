const express = require('express');
const app = express();
const server = require('http').Server(app);
const port = process.env.PORT || 3000;
const path = require('path');
const crypto = require('crypto');

// Browsers always send an Origin header on WebSocket handshakes and cross-origin requests.
// Only accept pages served from this same host, so another site can't make a visitor's
// browser connect here (for example, to guess admin passwords from many different IPs).
function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true; // not a browser page (same-origin polling requests, test tools)
    try { return new URL(origin).host === req.headers.host; }
    catch (e) { return false; }
}

const io = require('socket.io')(server, {
    maxHttpBufferSize: 16 * 1024,
    allowRequest: (req, callback) => callback(null, sameOrigin(req)),
});

const {
    buildCard, createDeck: buildDeck, shuffle,
    canPlay: canPlayHand, getPoints, nextPlayerID, reshuffleSeats: reshuffleSeatsMap, recordDrawStats, clearQunoCallOnDraw,
    buildRequiredPlay: buildRequiredPlayFor,
} = require('./Gamelogic');

app.disable('x-powered-by');

// Security headers on every response
const CSP = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data:",
    "media-src 'self'",
    "connect-src 'self' ws: wss:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
].join('; ');

app.use((req, res, next) => {
    res.set({
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'same-origin',
        'Strict-Transport-Security': 'max-age=15552000', // browsers ignore this over plain http
        'Content-Security-Policy': CSP,
    });
    next();
});

app.use(express.static(__dirname + '/public', { 'Content-Type': 'application/javascript' }));
app.get('/admin', (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    res.sendFile(path.join(__dirname, 'admin.html'));
});

// The admin page's script lives outside public/ too, so it is only served from here
app.get('/admin.js', (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    res.sendFile(path.join(__dirname, 'admin.js'));
});

io.on('connection', onConnection);
server.listen(port, () => console.log('listening on port ' + port));

// Keep one bad event from taking every game down with the server. Errors are logged
// and shown on the admin event log instead of crashing the process.
function reportError(kind, err) {
    console.error(kind + ':', err);
    try { recordEvent('[server] ' + kind + ': ' + ((err && err.message) || err)); } catch (e) {}
}
process.on('uncaughtException', err => reportError('Uncaught exception', err));
process.on('unhandledRejection', err => reportError('Unhandled rejection', err));

// ── Game constants ──
const maxPlayers = 8;
const CARD_DRAW_DELAY_MS = 300; // milliseconds between each card drawn in a multi-draw sequence
const REJOIN_GRACE_MS = 10000;  // how long to wait before treating a disconnect as a permanent leave

// ── Game state ──
let playDirection = -1;  // 1 = clockwise, -1 = counter-clockwise
let currentPlayer;       // socket ID of the player whose turn it is
let currentColor;        // active card color
let currentType;         // active card type (number, skip, etc.)
let cardsToDraw = 0;     // accumulated cards a player must draw (from stacked draw 2s / draw 4s)
let stackType = null;    // 'draw2' | 'draw4' | null — which draw type is currently being stacked
let stackContributions = new Map(); // player name → cards they added to the current draw stack (for "forced" stats)
let pendingSkipTarget = null; // socket ID of the player who is about to be skipped (null if no skip pending)
let discardPile = [];
let players = new Map(); // socket ID → player object
let pendingPlayers = []; // socket IDs of players waiting to join at the next hand start
let waitingList = [];    // socket IDs waiting for a seat because the game is full (oldest first)
let playersInLobby = []; // ordered list of player names, for the lobby display
let hostName = null;
let deck = [];
let playerA = null;      // socket ID of the host
let gameIsOver = false;
let pendingWinners = [];          // socket IDs of players who emptied their hand on a draw/skip/reverse card, in the order they did; the win is decided once the effect resolves
const latestDisconnect = new Map(); // player name → socket ID of their latest disconnect, so an older grace timer knows it was superseded
const playerTokens = new WeakMap(); // player object → secret of the browser that owns it (never sent to clients)

// ── Per-hand / per-match stats ──
let matchStartTime = null;
let handStartTime = null;
let handsPlayed = 0;
let matchCardsPlayed = 0;
let handCardsPlayed = 0;
let turnStartTime = null;
let lastHandSummary = null; // stats snapshot from the most recently completed hand

// ── Options (all off by default) ──
let playWildDraw4 = false;  // allow Wild Draw 4 regardless of hand contents
let stackDraw2 = false;     // next player can stack a Draw 2 on a Draw 2
let skipDraw2 = false;      // next player can play a Skip to dodge a Draw 2
let reverseDraw2 = false;   // next player can play a Reverse to dodge a Draw 2
let skipSkip = false;       // targeted player can play a Skip to redirect a plain Skip
let stackDraw4 = false;
let skipDraw4 = false;
let reverseDraw4 = false;
let drawUntilPlay = false;  // keep drawing until a card can be played (Uno rules: draw one, then pass if it can't be played)

// All card types — used to build the "excluded" list when checking who can stack
const cardList = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 'skip', 'reverse', 'draw2', 'wild', 'draw4'];

// Cards a player is required to play on their turn (e.g. when stacking is enabled)
let requiredPlay = [];

// Snapshot of every option, as sent to clients and the admin page
function currentOptions() {
    return { playWildDraw4, drawUntilPlay, stackDraw2, skipDraw2, reverseDraw2, skipSkip, stackDraw4, skipDraw4, reverseDraw4 };
}

// Strip control, zero-width and bidi-override characters, then trim and cap the length
function cleanName(raw) {
    return raw
        .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '')
        .trim()
        .substring(0, 29);
}

// Names that could pass for the admin or the server in the game log
const RESERVED_NAME = /^\[admin\]|^\W*(admin|administrator|server|system)\W*$/i;

function onConnection(socket) {

    // Per-socket throttle: a burst of 30 events, refilling at 15 per second. Extra events are
    // dropped, and a socket that keeps flooding is disconnected (a player can rejoin within the grace period).
    const RATE_BURST = 30, RATE_PER_MS = 0.015;
    let tokens = RATE_BURST, lastRefill = Date.now(), dropped = 0;
    socket.use((packet, next) => {
        const now = Date.now();
        tokens = Math.min(RATE_BURST, tokens + (now - lastRefill) * RATE_PER_MS);
        lastRefill = now;
        if (tokens >= 1) { tokens -= 1; return next(); }
        if (++dropped > 100) socket.disconnect(true);
    });

    // Boot a player from the game (host only)
    socket.on('bootPlayer', (targetName) => {
        if(socket.id == playerA) bootPlayerByName(targetName);
    });

    socket.on('disconnect', () => {
        // If this socket was booted by the host, bootPlayer already cleaned everything up
        if (socket.wasBooted) return;

        // Someone waiting for a seat just stops waiting; nothing else to clean up
        if (waitingList.includes(socket.id)) {
            waitingList = waitingList.filter(id => id !== socket.id);
            recordEvent(`${socket.playerName} stopped waiting for a seat`);
            waitingList.forEach((id, i) => io.to(id).emit('roomFull', { position: i + 1, maxPlayers }));
            return;
        }

        const disconnectedName = socket.playerName;
        const disconnectedId = socket.id;
        if (disconnectedName) latestDisconnect.set(disconnectedName, disconnectedId);

        recordEvent(`${disconnectedName || 'A visitor'} disconnected`);

        // If the host disconnected, promote a new host immediately, unless the admin just
        // refreshed their page; then they keep the role through the grace period below
        if (disconnectedId === playerA && !socket.adminRefresh) {
            promoteNextHost(disconnectedId);
        }

        // Stamp the disconnect time so requestJoin can enforce the grace window
        const disconnectedPlayer = players.get(disconnectedId);
        if (disconnectedPlayer) {
            disconnectedPlayer.disconnectedAt = Date.now();
        }

        setTimeout(() => {
            // A host whose page was refreshed by the admin never came back: hand the role on now
            if (disconnectedId === playerA) promoteNextHost(disconnectedId);

            // They came back and dropped again since this timer started; the newer disconnect has its own timer
            if (disconnectedName && latestDisconnect.get(disconnectedName) !== disconnectedId) return;
            if (disconnectedName) latestDisconnect.delete(disconnectedName);

            // The player rejoined successfully if their old socket ID was replaced in the
            // map (disconnectedAt cleared) or if the old entry is simply gone (new socket
            // took over). If the entry still has a disconnectedAt stamp it means nobody
            // has reclaimed this slot — treat it as a permanent leave.
            const entry = players.get(disconnectedId);
            const hasRejoined = entry
                ? entry.disconnectedAt === undefined
                : (!disconnectedName || Array.from(io.sockets.sockets.values()).some(s => s.playerName === disconnectedName));

            if (!hasRejoined) {
                playersInLobby = playersInLobby.filter(p => p !== disconnectedName);
                pendingPlayers = pendingPlayers.filter(id => id !== disconnectedId);
                const leavingPlayerId = entry ? entry.PlayerID : -1;

                // If it was their turn, move on while they're still in `players`:
                // nextTurn looks up the current player's seat to work out who is next
                if (entry && disconnectedId === currentPlayer && !gameIsOver) {
                    settleUnchosenColor(entry);
                    dropPendingEffect();
                    nextTurn();
                }

                returnHandToDiscard(entry);
                players.delete(disconnectedId);
                io.emit('playerLeft', { playerName: disconnectedName, playerId: leavingPlayerId });
                io.emit('newPlayer', { players: playersInLobby, host: hostName });
                logEvent(disconnectedName + ' left the game', 'room', [disconnectedName]);

                // End the hand if too few players remain to continue (as when the host boots someone)
                if (players.size === 1 && !gameIsOver) {
                    gameIsOver = true;
                    io.emit('turnChange', -1);
                    logEvent('Game over — not enough players to continue', 'room', []);
                }

                if (players.size === 0) promoteWaiting(); // no match yet: seat the next person right away
            }
        }, REJOIN_GRACE_MS);
    });

    // Handle a player joining or rejoining the lobby
    socket.on('requestJoin', function(playerName, clientId) {
        if (socket.playerName) return; // one identity per socket; renaming goes through changeName
        if (typeof playerName !== 'string') return;
        if (typeof clientId !== 'string' || clientId.length < 8 || clientId.length > 64) return;
        const requestedName = playerName;
        playerName = cleanName(playerName);
        if (!playerName || RESERVED_NAME.test(playerName)) {
            socket.emit('joinRejected', 'That name is not allowed.');
            return;
        }

        // A name belongs to the browser using it; a different browser can't take it over
        if (nameHeldByOther(playerName, clientId, socket)) {
            socket.emit('joinRejected', '"' + playerName + '" is already in use by someone else.');
            return;
        }
        socket.clientId = clientId;
        socket.playerName = playerName;
        // If cleaning changed the name, tell the client so its own-row highlights still match
        if (playerName !== requestedName) socket.emit('nameAccepted', playerName);

        // The same browser opened the game again (another tab): the newer page takes over
        // and the older one is told to stand down
        Array.from(io.sockets.sockets.values())
            .filter(s => s !== socket && s.clientId === clientId && s.playerName === playerName)
            .forEach(older => {
                if (older.id === playerA) {
                    playerA = socket.id; // the host role goes with the person, not the tab
                    io.to(socket.id).emit('isPlayerA', { gameInProgress: !gameIsOver });
                }
                older.emit('replaced');
                older.disconnect(true);
            });

        // Check if this is a player rejoining with a new socket after disconnecting
        let rejoiningPlayer = null;
        for (let [oldSocketId, player] of players.entries()) {
            if (player.Name === playerName) {
                // Only allow the rejoin if still within the grace window
                const withinGrace = player.disconnectedAt !== undefined &&
                    (Date.now() - player.disconnectedAt) < REJOIN_GRACE_MS;
                // Also allow if disconnectedAt is undefined (they never disconnected —
                // e.g. duplicate tab opened by the same player while still connected)
                const neverDisconnected = player.disconnectedAt === undefined;
                if (!withinGrace && !neverDisconnected) break; // grace expired — fall through to new-player path

                rejoiningPlayer = player;
                // Swap the old socket ID for the new one and clear the disconnect stamp
                players.delete(oldSocketId);
                player.SocketID = socket.id;
                player.disconnectedAt = undefined;
                players.set(socket.id, player);

                if (currentPlayer === oldSocketId) {
                    currentPlayer = socket.id;
                }
                if (oldSocketId === playerA) {
                    playerA = socket.id;
                }
                pendingWinners = pendingWinners.map(id => id === oldSocketId ? socket.id : id);
                if (pendingSkipTarget === oldSocketId) pendingSkipTarget = socket.id;
                break;
            }
        }

        if (rejoiningPlayer) {
            // Send the full game state to the rejoining player, hiding other players' cards
            const currentPlayerObj = players.get(currentPlayer);
            const sanitizedList = Array.from(players.values()).map(p =>
                publicPlayer(p, p.SocketID === socket.id ? p.Hand : p.Hand.map(() => ({}))));

            io.to(socket.id).emit('rejoinState', {
                playerList: sanitizedList,
                mySocketId: socket.id,
                currentPlayerId: currentPlayerObj ? currentPlayerObj.PlayerID : -1,
                currentColor: currentColor,
                topCard: discardPile.length > 0 ? discardPile[discardPile.length - 1] : null,
                gameIsOver: gameIsOver,
                requiredPlay: requiredPlay,
                stackType: stackType,
                cardsToDraw: cardsToDraw,
                playDirection: playDirection,
                deckCount: deck.length,
                discardCount: discardPile.length,
                isHost: socket.id === playerA,
                hostName: hostName,
                playersInLobby: playersInLobby,
                playWildDraw4
            });
            if (gameIsOver) {
                io.to(socket.id).emit('revealHands', revealPayload());
                if (lastHandSummary) io.to(socket.id).emit('handResult', handResultPayload(lastHandSummary));
            }
            io.emit('newPlayer', { players: playersInLobby, host: hostName });
            logEvent(playerName + ' rejoined the game', 'room', [playerName]);
            io.to(socket.id).emit('updateOptions', currentOptions());
            if (socket.id === playerA) {
                io.to(socket.id).emit('isPlayerA', { gameInProgress: !gameIsOver });
                io.emit('setHost', hostName);
            }
            // Everyone dropped and the host role was left empty: the first person back takes it
            if (playerA === null) assignHost(socket);
            // They dropped while picking a wild color: show the picker again
            if (rejoiningPlayer.WaitingForColorChoice && !gameIsOver) io.to(socket.id).emit('chooseColor');
            return;
        }

        // First player to join becomes the host
        let becameHost = false;
        if(playerA == null) {
            playerA = socket.id;
            hostName = playerName;
            becameHost = true;
            io.to(socket.id).emit('isPlayerA');
            io.emit('setHost', hostName);
        }

        io.to(socket.id).emit('updateOptions', currentOptions());

        // Game is full (or others are already queued ahead of this person): wait for a seat
        if (!playersInLobby.includes(playerName) &&
            (playersInLobby.length >= maxPlayers || waitingList.length > 0)) {
            if (!waitingList.includes(socket.id)) waitingList.push(socket.id);
            io.to(socket.id).emit('roomFull', { position: waitingList.indexOf(socket.id) + 1, maxPlayers });
            logEvent(playerName + ' is waiting for a seat (the game is full)', 'room', [playerName]);
            return;
        }

        socket.join();
        if (!playersInLobby.includes(playerName)) {
            playersInLobby.push(playerName);
        }
        io.to(socket.id).emit('responseRoom', [playersInLobby.length, maxPlayers]);
        io.emit('newPlayer', {players: playersInLobby, host: hostName});
        logEvent(playerName + ' joined the game', 'room', [playerName]);
        if (becameHost) {
            logEvent(playerName + ' is now the host', 'room', [playerName]);
        }

        // If a hand is currently in progress or just finished, hold this player in a pending queue
        // rather than adding them to the active game — they'll join at the next hand.
        if (players.size > 0) {
            if (!pendingPlayers.includes(socket.id)) {
                pendingPlayers.push(socket.id);
            }
            io.to(socket.id).emit('pendingJoin');
        }
    });

    // Start a new match (resets scores and seats)
    socket.on('resetGame', () => {
        if (socket.id !== playerA) return; // host only
        startNewMatch();
    });

    // Deal a new hand without resetting scores
    socket.on('newHand', () => {
        if (socket.id !== playerA) return; // host only
        if (players.size < 2) return;      // no match to deal into yet
        dealNewHand();
    });

    socket.on('playCard', async function(card) {
        let player = players.get(socket.id);
        if (!player) return;
        if (!card || typeof card !== 'object') return;
        if (player.WaitingForColorChoice) return; // don't process further input while color picker is open
        if (player.DrawsInFlight > 0) return;     // cards are still being dealt to this player

        // The client only says which card by ID; everything else comes from the server's own copy,
        // and the player has to actually be holding it
        const held = player.Hand.find(c => c.ID === card.ID);
        if (!held) return;
        card = held;

        let playColor = card.Color;
        let playType = card.Type;

        // Only process the play if it's this player's turn
        if(socket.id == currentPlayer) {

            let colorMatch = (playColor == currentColor && playColor != 'black');
            let typeMatch = (playType == currentType && playColor != 'black');
            let wild = (playType == 'wild');
            let draw4wild = false;

            if(playWildDraw4) {
                draw4wild = (playType == 'draw4');
            } else {
                // Wild Draw 4 is only legal if it's the player's only option. During a stack the other
                // options are the card types requiredPlay allows (a matching skip or reverse).
                const otherOptions = requiredPlay.length > 0
                    ? cardList.filter(t => !requiredPlay.includes(t) || t === 'draw4')
                    : ['draw4'];
                draw4wild = (playType == 'draw4' && !canPlay(currentPlayer, otherOptions));
            }

            // Play is legal if it matches color/type/wild, and satisfies any stacking requirement
            if((colorMatch || typeMatch || wild || draw4wild) && (requiredPlay.length == 0 || requiredPlay.includes(playType))) {
                handCardsPlayed++;

                // Track per-player turn stats
                const playingPlayer = players.get(socket.id);
                if (playingPlayer) {
                    playingPlayer.HandCardsPlayed++;
                    playingPlayer.MatchCardsPlayed++;
                    if (turnStartTime !== null) {
                        const elapsed = (Date.now() - turnStartTime) / 1000;
                        playingPlayer.HandTurnTime += elapsed;
                        playingPlayer.MatchTurnTime += elapsed;
                    }
                    turnStartTime = null;
                }
                requiredPlay = [];
                io.to(currentPlayer).emit('requiredPlay', requiredPlay);
                discardCard(card, socket.id);
                io.emit('hideColor');
                logEvent([socket.playerName, ' played a ', cardPart(playColor, playType)], 'play', [socket.playerName]);

                // Defer the win check for draw/skip/reverse cards — the effect still needs to resolve
                const isDeferredWin = (playType === 'draw2' || playType === 'draw4') ||
                    (playType === 'skip' || playType === 'reverse');
                if (!isDeferredWin) {
                    checkForWin(socket.id);
                }

                if(playType == 'wild') {
                    // If this was their last card the hand is already over: no color to choose
                    if (!gameIsOver) {
                        player.WaitingForColorChoice = true;
                        io.to(socket.id).emit('chooseColor');
                    }
                } else if(playType == 'draw4') {
                    cardsToDraw += 4;
                    stackType = 'draw4';
                    stackContributions.set(player.Name, (stackContributions.get(player.Name) || 0) + 4);
                    emitGameStatus();
                    player.WaitingForColorChoice = true;
                    // requiredPlay will be set after color is chosen (in colorChosen handler)
                    io.to(socket.id).emit('chooseColor');

                } else if(playType == 'draw2') {
                    cardsToDraw += 2;
                    stackType = 'draw2';
                    stackContributions.set(player.Name, (stackContributions.get(player.Name) || 0) + 2);
                    emitGameStatus();
                    markPendingWin(socket.id);
                    await nextTurn(true);
                    await offerStack();

                } else if(playType == 'skip' || (playType == 'reverse' && players.size == 2)) {
                    // With 2 players, Reverse always acts as a Skip.
                    // In both cases: the targeted player gets a chance to respond before being skipped.
                    markPendingWin(socket.id);

                    if (cardsToDraw > 0) {
                        // Mid-stack skip: the next player receives the draw queue (they are the one
                        // being skipped onto). One advance puts us on that player.
                        await nextTurn(true);  // move to the player who receives the draws
                        await offerStack();
                    } else {
                        // Plain skip (no draw queue): give the targeted player a chance to respond.
                        await nextTurn(true);          // move turn to the targeted player
                        pendingSkipTarget = currentPlayer;
                        await offerSkipResponse();
                    }

                } else if(playType == 'reverse') {
                    markPendingWin(socket.id);

                    if (cardsToDraw > 0) {
                        playDirection = -playDirection;
                        emitGameStatus();
                        await nextTurn(true);
                        await offerStack();
                    } else {
                        playDirection = -playDirection;
                        emitGameStatus();
                        await nextTurn(true);
                        resolvePendingWin();
                        if (!gameIsOver) {
                            drawIfStuck(currentPlayer);
                            clearRequiredPlay();
                            io.emit('turnChange', players.get(currentPlayer).PlayerID);
                            turnStartTime = Date.now();
                        }
                    }

                } else {
                    // Numbered card — just advance the turn
                    nextTurn();
                }
            }
        }
    });

    // Advance the game after the player picks a color following a wild
    socket.on('colorChosen', async function(color) {
        let player = players.get(socket.id);
        if (!player) return;
        if (!player.WaitingForColorChoice) return;                       // only the player who just played a wild
        if (!['red', 'yellow', 'green', 'blue'].includes(color)) return; // and only a real color

        player.WaitingForColorChoice = false;

        currentColor = color;
        io.emit('colorChosen', color);
        logEvent(['The color was changed to ', colorPart(color)], 'play', [player.Name]);

        if(cardsToDraw > 0) {
            // Wild Draw 4 was just played — advance and offer the stack
            markPendingWin(socket.id);
            await nextTurn(true);
            await offerStack();
        } else {
            // Plain wild — color is set, just move on
            nextTurn();
        }
    });

    // Player called Uno for themselves
    socket.on('unoMe', function() {
        let player = players.get(socket.id);
        if (!player) return;

        if (player.HasCalledUnoMeThisTurn) return; // can't call it twice in one turn

        player.HasCalledUnoMeThisTurn = true;
        io.to(socket.id).emit('calledUnoMe');

        const now = Date.now();
        const GRACE_MS = 1000; // forgiveness window if unoYou fires at the same instant

        player.LastUnoMeTime = Date.now();

        // Someone else already caught this player a moment ago, so their own call is too late
        const recentlyGotUnoYou = player.LastUnoYouTime && (now - player.LastUnoYouTime < GRACE_MS);

        // Valid call: it's their turn with ≤2 cards, or they're down to 1 card on any turn
        if((player.Hand.length <= 2 && socket.id == currentPlayer) || player.Hand.length == 1) {
            if (recentlyGotUnoYou) {
                emitQunoCall(player, 'self', 'late');
            } else if (!player.HasCalledUno) {
                logEvent(socket.playerName + ' called Quno', 'quno', [socket.playerName]);
                player.HasCalledUno = true;
                emitQunoCall(player, 'self', 'ok');
            }
        } else {
            // Invalid call — penalize unless they were just called on (avoid double penalty)
            if (!recentlyGotUnoYou) {
                logEvent(socket.playerName + ' called Quno at the wrong time - oops!', 'quno', [socket.playerName]);
                emitQunoCall(player, 'self', 'invalid');
                drawCards(socket.id, 2, { selfInflicted: true });
                io.to(socket.id).emit('calledUnoMe');
            } else {
                emitQunoCall(player, 'self', 'late');
            }
        }
    });

    // Player called Uno on someone else
    socket.on('unoYou', function() {

        let caller = players.get(socket.id);
        if (!caller) return;

        if (caller.HasCalledUnoYou) return; // can only call once per turn

        caller.HasCalledUnoYou = true;
        io.to(socket.id).emit('calledUnoYou');

        const now = Date.now();
        const GRACE_MS = 1000;

        const caught = [];  // names of players this call caught
        const tooLate = []; // names of players who already called, or were already caught

        players.forEach((player) => {
            if (player.SocketID === socket.id) return; // can't call Quno on yourself
            const recentlyCalledUnoMe = player.LastUnoMeTime && (now - player.LastUnoMeTime < GRACE_MS);
            const recentlyCaught = player.LastUnoYouTime && (now - player.LastUnoYouTime < GRACE_MS);

            // Catch any player who has 1 card and hasn't called Uno (and didn't just call it)
            if(player.Hand.length == 1 && !player.HasCalledUno && !recentlyCalledUnoMe && !recentlyCaught) {
                logEvent(`${caller.Name} caught ${player.Name} without a Quno call`, 'quno', [caller.Name, player.Name]);
                drawCards(player.SocketID, 4, { forcedBy: [[caller.Name, 4]] });
                player.LastUnoYouTime = Date.now();
                caught.push(player.Name);
            } else if (player.Hand.length == 1 || recentlyCaught) {
                tooLate.push(player.Name);
            }
        });

        // Calls where nobody was at 1 card are ignored
        if (caught.length) emitQunoCall(caller, 'other', 'ok', caught);
        else if (tooLate.length) emitQunoCall(caller, 'other', 'late', tooLate);
    });

    // Send the last completed-hand stats snapshot to whoever asks for it
    socket.on('requestStats', function() {
        socket.emit('statsData', lastHandSummary);
    });

    // Save updated game options sent by the host
    socket.on('saveOptions', (data) => {
        if (socket.id !== playerA) return; // host only
        if (!data || !Array.isArray(data.options)) return;
        applyOptions(data.options, socket.playerName);
    });

    // A player renames themselves; their seat, hand and host role carry over
    socket.on('changeName', (requested) => {
        const oldName = socket.playerName;
        if (!oldName || typeof requested !== 'string') return;
        const newName = cleanName(requested);
        if (!newName || newName === oldName) return;
        if (RESERVED_NAME.test(newName)) {
            socket.emit('nameRejected', 'That name is not allowed');
            return;
        }

        // Names identify players (rejoining works by name), so they must be unique
        const taken = Array.from(io.sockets.sockets.values()).some(s => s !== socket && s.playerName === newName) ||
            Array.from(players.values()).some(p => p.Name === newName) ||
            playersInLobby.includes(newName);
        if (taken) {
            socket.emit('nameRejected', newName + ' is already taken');
            return;
        }

        socket.playerName = newName;
        playersInLobby = playersInLobby.map(n => n === oldName ? newName : n);
        const player = players.get(socket.id);
        if (player) player.Name = newName;
        if (socket.id === playerA) hostName = newName;
        if (stackContributions.has(oldName)) {
            stackContributions.set(newName, stackContributions.get(oldName));
            stackContributions.delete(oldName);
        }

        socket.emit('nameAccepted', newName);
        io.emit('nameChanged', { playerId: player ? player.PlayerID : -1, newName });
        io.emit('setHost', hostName);
        io.emit('newPlayer', { players: playersInLobby, host: hostName });
        logEvent(`${oldName} changed their name to ${newName}`, 'room', [newName]);
    });
}

// Apply a list of enabled option names and tell everyone
function applyOptions(selectedOptions, changedBy) {
    if (!Array.isArray(selectedOptions)) return;

    playWildDraw4 = selectedOptions.includes('playWildDraw4');
    stackDraw2 = selectedOptions.includes('stackDraw2');
    skipDraw2 = selectedOptions.includes('skipDraw2');
    reverseDraw2 = selectedOptions.includes('reverseDraw2');
    skipSkip = selectedOptions.includes('skipSkip');
    stackDraw4 = selectedOptions.includes('stackDraw4');
    skipDraw4 = selectedOptions.includes('skipDraw4');
    reverseDraw4 = selectedOptions.includes('reverseDraw4');
    drawUntilPlay = selectedOptions.includes('drawUntilPlay');

    const allOptions = currentOptions();
    io.emit('updateOptions', allOptions);

    const optionLabels = {
        playWildDraw4: 'Play Wild Draw 4 any time',
        stackDraw2: 'Stack Draw 2s', skipDraw2: 'Skip Draw 2s', reverseDraw2: 'Reverse Draw 2s',
        skipSkip: 'Skip a Skip',
        stackDraw4: 'Stack Draw 4s', skipDraw4: 'Skip Draw 4s', reverseDraw4: 'Reverse Draw 4s',
        drawUntilPlay: 'Keep drawing until you can play',
    };
    io.emit('optionsChanged', { changedBy, options: allOptions, labels: optionLabels });

    const on = Object.keys(allOptions).filter(k => allOptions[k]);
    recordEvent(`${changedBy} updated options (on: ${on.length ? on.join(', ') : 'none'})`);
}

function assignHost(targetSocket) {
    if (playerA && playerA !== targetSocket.id) io.to(playerA).emit('demoted');
    playerA = targetSocket.id;
    hostName = targetSocket.playerName;
    io.to(playerA).emit('isPlayerA', { gameInProgress: !gameIsOver });
    io.to(playerA).emit('updateOptions', currentOptions());
    io.emit('setHost', hostName);
    io.emit('newPlayer', { players: playersInLobby, host: hostName });
    logEvent(hostName + ' is now the host', 'room', [hostName]);
}

function promoteNextHost(excludeId) {
    playerA = null;
    hostName = null;
    const next = Array.from(io.sockets.sockets.values())
        .find(s => s.id !== excludeId && s.playerName && !waitingList.includes(s.id));
    if (next) assignHost(next);
}

// True if a different browser (a different secret) already holds this name, either seated
// in the game or connected right now
function nameHeldByOther(name, clientId, socket) {
    const seated = Array.from(players.values()).some(p => p.Name === name && playerTokens.get(p) !== clientId);
    const connected = Array.from(io.sockets.sockets.values())
        .some(s => s !== socket && s.playerName === name && s.clientId !== clientId);
    return seated || connected;
}

// Connected people who hold a seat in the lobby (everyone except those waiting for room)
function lobbySockets() {
    return Array.from(io.sockets.sockets.values())
        .filter(s => s.playerName && !waitingList.includes(s.id));
}

// Give open seats to the people waiting, oldest first
function promoteWaiting() {
    let promoted = false;
    while (waitingList.length > 0 && playersInLobby.length < maxPlayers) {
        const id = waitingList.shift();
        const s = io.sockets.sockets.get(id);
        if (!s || playersInLobby.includes(s.playerName)) continue;
        playersInLobby.push(s.playerName);
        if (players.size > 0) pendingPlayers.push(id); // absorbed by dealNewHand
        io.to(id).emit('roomJoined');
        logEvent(s.playerName + ' joined the game', 'room', [s.playerName]);
        promoted = true;
    }
    if (promoted) io.emit('newPlayer', { players: playersInLobby, host: hostName });
    waitingList.forEach((id, i) => io.to(id).emit('roomFull', { position: i + 1, maxPlayers }));
    if (playerA === null) promoteNextHost(null);
}

function startNewMatch() {
    promoteWaiting();
    if (lobbySockets().length < 2) return false;
    matchStartTime = Date.now();
    handsPlayed = 0;
    matchCardsPlayed = 0;
    pendingPlayers = [];
    lastHandSummary = null;
    logDivider('match', 'New match started');
    createPlayers();
    startGame();
    return true;
}

function dealNewHand() {
    // Absorb any players who joined during the previous hand
    promoteWaiting();

    // Close any gaps left by players who left, so seat IDs run 0..n-1
    Array.from(players.values())
        .sort((a, b) => a.PlayerID - b.PlayerID)
        .forEach((p, i) => { p.PlayerID = i; });

    if (pendingPlayers.length > 0) {
        let nextID = players.size; // start assigning IDs after existing players
        pendingPlayers.forEach((pendingSocketId) => {
            const pendingSocket = io.sockets.sockets.get(pendingSocketId);
            if (!pendingSocket || players.has(pendingSocketId)) return; // gone, or already seated
            const player = {
                Name: pendingSocket.playerName,
                PlayerID: nextID++,
                Points: 0,
                HandsWon: 0,
                Hand: [],
                SocketID: pendingSocketId,
                HasCalledUno: false,
                HasCalledUnoMeThisTurn: false,
                HasCalledUnoYou: false,
                LastUnoMeTime: 0,
                LastUnoYouTime: 0,
                HandCardsPlayed: 0,
                MatchCardsPlayed: 0,
                HandForced: 0,
                MatchForced: 0,
                HandReceived: 0,
                MatchReceived: 0,
                HandSearched: 0,
                MatchSearched: 0,
                HandSelfOwned: 0,
                MatchSelfOwned: 0,
                HandTurnTime: 0,
                MatchTurnTime: 0,
                PointsGivenUp: 0,
                WaitingForColorChoice: false
            };
            players.set(pendingSocketId, player);
            playerTokens.set(player, pendingSocket.clientId);
            logEvent(pendingSocket.playerName + ' joined the game', 'room', [pendingSocket.playerName]);
        });
        pendingPlayers = [];
    }

    logDivider('hand', 'New hand dealt');
    reshuffleSeats();
    startGame();
}

function bootPlayerByName(targetName) {
    // Try to find a live socket first; if the player navigated away their socket
    // is already gone, so fall back to looking them up in the players Map by name.
    const targetSocket = Array.from(io.sockets.sockets.values()).find(s => s.playerName === targetName);
    const targetPlayerEntry = targetSocket
        ? players.get(targetSocket.id)
        : Array.from(players.values()).find(p => p.Name === targetName);

    if (targetPlayerEntry) {
        const targetSocketId = targetPlayerEntry.SocketID;
        const wasCurrentPlayer = (targetSocketId === currentPlayer);

        if (targetSocket) {
            // Player is still connected — tell their browser and disconnect them
            targetSocket.wasBooted = true;
            targetSocket.emit('booted');
            targetSocket.disconnect(true);
        }
        // (If the socket is already gone we just do state cleanup below)

        // If it's the booted player's turn, advance BEFORE removing them
        if (wasCurrentPlayer && players.size > 2) {
            settleUnchosenColor(targetPlayerEntry);
            dropPendingEffect();
            nextTurn();
        }

        // Clean up all server state for this player
        playersInLobby = playersInLobby.filter(p => p !== targetName);
        pendingPlayers = pendingPlayers.filter(id => id !== targetSocketId);
        const leavingPlayerId = targetPlayerEntry.PlayerID;
        returnHandToDiscard(targetPlayerEntry);
        players.delete(targetSocketId);

        io.emit('playerLeft', { playerName: targetName, playerId: leavingPlayerId });
        io.emit('setHost', hostName);
        io.emit('newPlayer', { players: playersInLobby, host: hostName });
        logEvent(targetName + ' was booted by the host', 'room', [targetName]);

        // End the game if too few players remain to continue
        if (players.size <= 1) {
            gameIsOver = true;
            io.emit('turnChange', -1);
            logEvent('Game over — not enough players to continue', 'room', []);
        }
    }

    else if (targetSocket) {
        // In the lobby only (or waiting to join next hand): no seat to clean up
        targetSocket.wasBooted = true;
        targetSocket.emit('booted');
        targetSocket.disconnect(true);
        playersInLobby = playersInLobby.filter(p => p !== targetName);
        pendingPlayers = pendingPlayers.filter(id => id !== targetSocket.id);
        io.emit('newPlayer', { players: playersInLobby, host: hostName });
        waitingList = waitingList.filter(id => id !== targetSocket.id);
        if (players.size === 0) promoteWaiting();
        logEvent(targetName + ' was booted', 'room', [targetName]);
    }
}

// A player leaving for good: their cards go into the discard pile, just under the top card,
// so they stay in the game and get reshuffled into the deck when it runs out
function returnHandToDiscard(player) {
    if (!player || player.Hand.length === 0) return;
    const top = discardPile.pop();
    discardPile.push(...player.Hand);
    if (top) discardPile.push(top);
    player.Hand = [];
    emitPileStatus();
}

// ── Thin wrappers around pure functions ──────────────────────────────────────
// These bridge the pure gameLogic.js API (which takes explicit arguments) and
// the server's module-level state (currentColor, currentType, players Map).

// Returns true if the player with the given socket ID has a legally playable card
function canPlay(socketId, invalidCards) {
    const player = players.get(socketId);
    return canPlayHand(player.Hand, currentColor, currentType, invalidCards);
}

// Randomly reassign seat positions between hands
function reshuffleSeats() {
    reshuffleSeatsMap(players);
}

// Build a new shuffled deck and assign it to the module-level deck variable
function createDeck() {
    deck = buildDeck();
}

// ── Server-side game functions ────────────────────────────────────────────────

// Build the players Map from all currently connected sockets
function createPlayers() {
    players.clear();

    lobbySockets().forEach((socket, i) => {
        const player = {
            Name: socket.playerName,
            PlayerID: i,
            Points: 0,
            HandsWon: 0,
            Hand: [],
            SocketID: socket.id,
            HasCalledUno: false,
            HasCalledUnoMeThisTurn: false,
            HasCalledUnoYou: false,
            LastUnoMeTime: 0,
            LastUnoYouTime: 0,
            HandCardsPlayed: 0,
            MatchCardsPlayed: 0,
            HandForced: 0,
            MatchForced: 0,
            HandReceived: 0,
            MatchReceived: 0,
            HandSearched: 0,
            MatchSearched: 0,
            HandSelfOwned: 0,
            MatchSelfOwned: 0,
            HandTurnTime: 0,
            MatchTurnTime: 0,
            PointsGivenUp: 0,
            WaitingForColorChoice: false
        };
        players.set(socket.id, player);
        playerTokens.set(player, socket.clientId);
    });
}

// Deal 7 cards to each player, then flip the first non-wild card to start the discard pile
function dealHands() {
    for(let i = 0; i < 7; i++) {
        players.forEach((player) => {
            let card = deck.pop();
            player.Hand.push(card);
            io.to(player.SocketID).emit('renderCard', card, publicPlayer(player));
            io.emit('renderOpponentCard', player.PlayerID);
        });
    }

    let card;
    do {
        // Keep flipping until the opening card isn't a wild
        card = deck.pop();
        discardCard(card, -1);
    } while(card.Type === 'wild' || card.Type === 'draw4')
}

// Cards that can still be drawn: the draw pile plus the discard pile, minus the top discard
function cardsAvailable() {
    return deck.length + Math.max(0, discardPile.length - 1);
}

// Draw one card for a player, reshuffling the discard pile into the deck if needed.
// Returns false (and draws nothing) if there are no cards left.
function performDraw(player) {
    if (cardsAvailable() < 1) return false; // nothing left to draw

    if(deck.length < 1) {
        // Keep the top discard card in place; shuffle the rest back into the deck
        const tempCard = discardPile.pop();
        deck = discardPile;
        discardPile = [tempCard];
        shuffle(deck);
    }

    const card = deck.pop();
    player.Hand.push(card);
    io.to(player.SocketID).emit('renderCard', card, publicPlayer(player));
    io.emit('renderOpponentCard', player.PlayerID);

    io.emit('cardDrawn');
    emitPileStatus();
    return true;
}

// ── Stacking helpers ──────────────────────────────────────────────────────────

// Build the list of card types the current player is allowed to play given the
// active stack.  stackType must already be set before calling this.
// For a draw2 stack: more draw2s, and (if enabled) skips and reverses.
// For a draw4 stack: more draw4s, and (if enabled) skips and reverses.
function buildRequiredPlay() {
    return buildRequiredPlayFor(stackType, currentOptions());
}

// After a draw card (or a skip/reverse mid-stack) has been played and the turn
// has already been advanced to the new current player, check if that player can
// respond.  If they can, set requiredPlay so they know what they must play.
// If they can't, immediately deal the accumulated draws and advance the turn.
async function offerStack() {
    if (gameIsOver) return;

    requiredPlay = buildRequiredPlay();

    // If no stacking options are enabled at all, or the active player has none,
    // resolve the stack immediately.
    const hasStackOption = requiredPlay.length > 0;
    const tempExclude = cardList.filter(item => !requiredPlay.includes(item));
    const playerCanStack = hasStackOption && canPlay(currentPlayer, tempExclude);

    if (!playerCanStack) {
        // No stack possible — deal the cards now
        await drawCards(currentPlayer, cardsToDraw, { paysStack: true, forcedBy: Array.from(stackContributions) });
        stackType = null;
        clearRequiredPlay();
        resolvePendingWin();
        nextTurn();
    } else {
        // Give the player the option to respond
        io.to(currentPlayer).emit('requiredPlay', requiredPlay);
        io.emit('turnChange', players.get(currentPlayer).PlayerID);
        turnStartTime = Date.now();
    }
}

// After a plain skip (no draw queue) has been played and the turn has been
// advanced to the targeted player, check if that player has a skip to respond
// with.  If they do, give them their turn normally (with skip as a required
// play).  If they don't, skip them immediately.
async function offerSkipResponse() {
    if (gameIsOver) return;

    // The player can respond with a skip (or reverse in 2-player) to redirect.
    const skipsAvailable = [];
    if (skipSkip) skipsAvailable.push('skip');
    // In 2-player, reverse acts as a skip — allow it as a redirect too
    if (players.size == 2 && skipSkip) skipsAvailable.push('reverse');

    const tempExclude = cardList.filter(item => !skipsAvailable.includes(item));
    const canRespond = skipsAvailable.length > 0 && canPlay(currentPlayer, tempExclude);

    if (!canRespond) {
        // Skipped player has nothing — skip them and move on
        pendingSkipTarget = null;
        clearRequiredPlay();
        resolvePendingWin();
        if (!gameIsOver) {
            await nextTurn(true);
            clearRequiredPlay();
            drawIfStuck(currentPlayer);
            io.emit('turnChange', players.get(currentPlayer).PlayerID);
            turnStartTime = Date.now();
        }
    } else {
        // Give the targeted player a chance to respond
        requiredPlay = skipsAvailable;
        io.to(currentPlayer).emit('requiredPlay', requiredPlay);
        io.emit('turnChange', players.get(currentPlayer).PlayerID);
        turnStartTime = Date.now();
    }
}

// Broadcast current draw queue and play direction to all clients so the
// direction indicator widget stays in sync.
function emitGameStatus() {
    io.emit('gameStatus', { cardsToDraw, playDirection });
}

// Tell all clients to flash a Quno bubble by the caller.
//   kind:    'self' (called for themselves) | 'other' (called on someone else)
//   result:  'ok' | 'invalid' (wrong time, self only) | 'late' (someone else got there first)
//   targets: names of the players a 'other' call was on
function emitQunoCall(caller, kind, result, targets = []) {
    io.emit('qunoCall', { playerId: caller.PlayerID, kind, result, targets });
}

// Tell all clients how tall each pile is so they can draw the right number of layers
function emitPileStatus() {
    io.emit('pileStatus', { deckCount: deck.length, discardCount: discardPile.length });
}

// Everyone's remaining cards, sent at the end of a hand so players can see what was left
function revealPayload() {
    return Array.from(players.values()).map(p => ({ PlayerID: p.PlayerID, Hand: p.Hand }));
}

// The fields clients need about a player. Keeps server-only state (call timers, draw counters,
// disconnect stamps) off the wire, and never includes a hand unless one is passed in.
function publicPlayer(p, hand = []) {
    return {
        Name: p.Name, PlayerID: p.PlayerID, SocketID: p.SocketID,
        Points: p.Points, HandsWon: p.HandsWon, PointsGivenUp: p.PointsGivenUp,
        Hand: Array.isArray(hand) ? hand : [], // not an array (for example a map index): send no hand
    };
}

// Draw a fixed number of cards for a player, with a staggered delay between each
// Options:
//   paysStack:    these cards are the pending draw stack being paid out, so the stack is cleared.
//                 Leave false for Quno penalties, which must not wipe a stack that is still pending.
//   forcedBy:     [[playerName, count], ...] — who gets "forced" credit for these cards
//   selfInflicted: the drawer caused this penalty themselves (counts as a self-own)
function drawCards(SocketID, requested, { paysStack = false, forcedBy = [], selfInflicted = false } = {}) {
    if (requested <= 0) return Promise.resolve();

    const player = players.get(SocketID);
    if (!player) return Promise.resolve();

    // Only cards that exist can be drawn; the rest are simply not drawn
    const num = Math.min(requested, cardsAvailable());
    let left = num;
    forcedBy = forcedBy.map(([name, count]) => {
        const credited = Math.min(count, left);
        left -= credited;
        return [name, credited];
    });

    if (paysStack) {
        cardsToDraw = 0;
        stackType = null;
        stackContributions.clear();
        emitGameStatus();
    }

    if (num <= 0) {
        logEvent(`${player.Name} had no cards left to draw`, 'draw', [player.Name]);
        return Promise.resolve();
    }
    clearQunoCallOnDraw(player);

    const label = num === 1 ? ' card' : ' cards';
    logEvent(`${player.Name} drew ${num}${label}`, 'draw', [player.Name]);

    recordDrawStats(players, player, num, forcedBy, selfInflicted);

    io.to(SocketID).emit('notCalledUnoMe');

    io.to(SocketID).emit('drawStart');
    player.DrawsInFlight = (player.DrawsInFlight || 0) + 1;

    return new Promise((resolve) => {
        for (let i = 0; i < num; i++) {
            setTimeout(() => {
                performDraw(player);
                if (i === num - 1) {
                    player.DrawsInFlight = Math.max(0, player.DrawsInFlight - 1);
                    io.to(SocketID).emit('drawEnd');
                    resolve();
                }
            }, i * CARD_DRAW_DELAY_MS);
        }
    });
}

// Draw for a player who has nothing playable. Uno rules: draw one card. With the
// drawUntilPlay option: keep drawing until something is playable.
// Resolves true if the player can play a card afterwards, false if they're stuck.
function autoDraw(SocketID) {
    if (gameIsOver) return Promise.resolve(true);
    const player = players.get(SocketID);
    if (!player) return Promise.resolve(true);

    // Black cards count as playable here, Draw 4 included: a Draw 4 is legal whenever nothing else is
    // playable (or the option allows it any time), so this agrees with the rules in playCard
    const playableNow = () => canPlayHand(player.Hand, currentColor, currentType, ['none']);

    return new Promise((resolve) => {
        let drawn = 0; // cards drawn in this sequence

        const tryDraw = () => {
            if (!playableNow() && (drawUntilPlay || drawn === 0) && performDraw(player)) {
                drawn++;
                setTimeout(tryDraw, CARD_DRAW_DELAY_MS);
            } else {
                // Log once, after the player has found a playable card
                if (drawn > 0) {
                    player.HandSearched += drawn;
                    player.MatchSearched += drawn;
                    logEvent(`${player.Name} drew ${drawn} ${drawn === 1 ? 'card' : 'cards'}`, 'draw', [player.Name]);
                } else if (!playableNow()) {
                    logEvent(`${player.Name} had no cards left to draw`, 'draw', [player.Name]);
                }

                player.HasCalledUno = false;
                io.to(SocketID).emit('notCalledUnoMe');
                // Charge the draw time to this player's turn
                if (turnStartTime !== null) {
                    const elapsed = (Date.now() - turnStartTime) / 1000;
                    player.HandTurnTime += elapsed;
                    player.MatchTurnTime += elapsed;
                    turnStartTime = null;
                }
                resolve(playableNow());
            }
        };

        tryDraw();
    });
}

// If the player has nothing playable, draw for them. Under Uno rules a drawn card
// that still can't be played ends their turn.
function drawIfStuck(SocketID) {
    if (canPlay(SocketID, ['none'])) return;
    const player = players.get(SocketID);
    autoDraw(SocketID).then(canPlayNow => {
        if (!canPlayNow && !gameIsOver && players.get(currentPlayer) === player) nextTurn();
    });
}

// Everyone's score and points given up, so clients can rank players (ties are broken by net points)
function emitScores() {
    io.emit('scores', Array.from(players.values()).map(p => ({ PlayerID: p.PlayerID, Name: p.Name, Points: p.Points, PointsGivenUp: p.PointsGivenUp })));
}

// What the table needs to highlight the winner and show who gave up how many points
function handResultPayload(summary) {
    return { winner: summary.winner, points: summary.pointsThisHand, breakdown: summary.breakdown };
}

// Check if the given player has won (empty hand), and end the hand/match if so
function checkForWin(SocketID) {
    let player = players.get(SocketID);
    if (!player) return; // they left before a deferred win could be checked

    if(player.Hand.length === 0) {
        let winner = players.get(SocketID);

        const summary = getPoints(players, winner);
        io.emit('updateScore', winner.PlayerID, winner.Points, winner.HandsWon);
        emitScores();

        summary.winner = winner.Name;
        summary.handDuration = (Date.now() - handStartTime) / 1000;
        summary.matchDuration = (Date.now() - matchStartTime) / 1000;
        handsPlayed++;
        matchCardsPlayed += handCardsPlayed;
        summary.handsPlayed = handsPlayed;
        summary.handCardsPlayed = handCardsPlayed;
        summary.matchCardsPlayed = matchCardsPlayed;

        lastHandSummary = summary; // keep for on-demand viewing

        gameIsOver = true;
        io.emit('turnChange', -1);
        io.emit('revealHands', revealPayload());
        io.emit('handSummary', summary);
        io.emit('handResult', handResultPayload(summary));
        io.emit('gameOver', winner.Name);
        logEvent(winner.Name + ' won the game', 'room', [winner.Name]);
    }
}

// Remove a card from a player's hand and push it onto the discard pile
function discardCard(card, SocketID) {
    let player;

    // SocketID of -1 means this is the initial flip at game start, not a player play
    if(SocketID != -1) {
        player = players.get(SocketID);
        let cardIndex = player.Hand.findIndex(item => item.ID == card.ID);
        player.Hand.splice(cardIndex, 1);
    }

    discardPile.push(card);
    if (card.Color !== 'black') currentColor = card.Color;
    currentType = card.Type;
    io.emit('discardCard', card, player && { SocketID: player.SocketID, PlayerID: player.PlayerID });

    if (SocketID !== -1) {
        io.emit('removeOpponentCard', player.PlayerID);
    }
    emitPileStatus();
}

// If the player whose turn it was is removed or skipped while still choosing a wild color,
// the color stays what it was before the wild. Tell everyone so every table agrees and the
// wild is shown with that color over it.
function settleUnchosenColor(player) {
    if (!player || !player.WaitingForColorChoice) return;
    player.WaitingForColorChoice = false;
    io.emit('colorChosen', currentColor);
    logEvent([player.Name, ' never chose a color, so it stays ', colorPart(currentColor)], 'play', [player.Name]);
}

// The player whose turn it was is leaving or removed while an effect was waiting on them (a draw
// stack aimed at them, or a Wild Draw 4 they played but never picked a color for). That effect is
// dropped, because the cards would otherwise land on someone who did nothing to deserve them,
// and any win that was waiting on it is decided now.
function dropPendingEffect() {
    if (cardsToDraw > 0) {
        cardsToDraw = 0;
        emitGameStatus();
    }
    stackContributions.clear();
    pendingSkipTarget = null;
    resolvePendingWin();
}

// Clear the required-play list and stack state, and broadcast the update to all clients
function clearRequiredPlay() {
    requiredPlay = [];
    stackType = null;
    pendingSkipTarget = null;
    io.emit('requiredPlay', requiredPlay);
}

// A player who empties their hand on a draw/skip/reverse card doesn't win until the effect has
// resolved. Players are queued in the order they reached 0 cards.
function markPendingWin(socketId) {
    const player = players.get(socketId);
    if (player && player.Hand.length === 0 && !pendingWinners.includes(socketId)) pendingWinners.push(socketId);
}

// Once the effect has resolved, the first queued player who still has no cards wins.
// Anyone who had to draw (or has left) is passed over; if nobody qualifies the hand goes on.
function resolvePendingWin() {
    const queue = pendingWinners;
    pendingWinners = [];
    for (const id of queue) {
        checkForWin(id); // does nothing unless they still have no cards
        if (gameIsOver) break;
    }
}

// Advance to the next player's turn, optionally skipping the auto-draw check
async function nextTurn(skipAutoDraw = false) {
    if (gameIsOver) return;
    let player = players.get(currentPlayer);

    // Seat IDs can have gaps after someone leaves mid-hand, so step through the seats
    // that actually exist (in ID order) rather than through raw ID numbers
    const seats = Array.from(players.values()).map(p => p.PlayerID).sort((a, b) => a - b);
    const nextID = seats[nextPlayerID(seats.indexOf(player.PlayerID), playDirection, seats.length)];

    players.forEach((nextPlayer) => {
        if(nextPlayer.PlayerID == nextID) {
            currentPlayer = nextPlayer.SocketID;
        }
    });

    // Reset Uno-call state for all players at the start of each turn
    players.forEach((p) => {
        p.HasCalledUnoYou = false;
        p.HasCalledUnoMeThisTurn = false;
    });

    io.emit('notCalledUnoMe');
    io.emit('notCalledUnoYou');

    if(!skipAutoDraw) {
        drawIfStuck(currentPlayer);
        // Only clear the stack state on a normal turn advance; when skipAutoDraw
        // is true the caller (offerStack, offerSkipResponse, etc.) is responsible
        // for managing requiredPlay and stackType.
        clearRequiredPlay();
        io.to(currentPlayer).emit('requiredPlay', requiredPlay);
    }

    io.emit('turnChange', nextID);
    turnStartTime = Date.now();
}

// Reset game state and deal a new hand
async function startGame() {
    gameIsOver = false;
    playDirection = -1;
    cardsToDraw = 0;
    stackType = null;
    stackContributions.clear();
    pendingSkipTarget = null;
    pendingWinners = [];
    handStartTime = Date.now();
    handCardsPlayed = 0;
    discardPile = [];
    clearRequiredPlay();
    emitGameStatus();
    io.emit('notCalledUnoMe');
    io.emit('colorChosen', 'red');
    io.emit('hideColor');
    io.emit('hideDraw');

    // Randomly pick the first player
    let currentPlayerID = crypto.randomInt(players.size);

    players.forEach((player) => {
        player.Hand = [];
        player.HasCalledUno = false;
        player.HasCalledUnoMeThisTurn = false;
        player.HasCalledUnoYou = false;
        player.LastUnoMeTime = 0;
        player.LastUnoYouTime = 0;
        player.WaitingForColorChoice = false;
        player.HandCardsPlayed = 0;
        player.HandForced = 0;
        player.HandReceived = 0;
        player.HandSearched = 0;
        player.HandSelfOwned = 0;
        player.HandTurnTime = 0;
        if(player.PlayerID == currentPlayerID) {
            currentPlayer = player.SocketID;
        }
    });

    io.emit('notCalledUnoMe');
    io.emit('notCalledUnoYou');

    io.emit('gameStarted', Array.from(players.values(), p => publicPlayer(p)));
    createDeck();
    dealHands();

    io.emit('turnChange', currentPlayerID);
    turnStartTime = Date.now();

    // If the first player has nothing to play, draw for them
    drawIfStuck(currentPlayer);
}

// ── Admin tools ───────────────────────────────────────────────────────────────
// A separate Socket.IO namespace (/admin) so the admin page never counts as a player
// and never receives game broadcasts. The /admin page itself is only a login screen;
// the password is checked here, when its socket connects.

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const adminNs = io.of('/admin');
const adminFailures = new Map(); // ip → { count, lockedUntil, last }
const ADMIN_TOKEN_MS = 8 * 60 * 60 * 1000; // a sign-in lasts 8 hours
const adminTokens = new Map();             // session token → expiry time
let adminCardsVisible = false; // players' hands are hidden from the admin page unless the admin turns this on

if (!ADMIN_PASSWORD) console.warn('ADMIN_PASSWORD is not set: the /admin page is disabled');

function passwordMatches(supplied) {
    if (!ADMIN_PASSWORD || typeof supplied !== 'string') return false;
    const hash = s => crypto.createHash('sha256').update(s).digest();
    return crypto.timingSafeEqual(hash(supplied), hash(ADMIN_PASSWORD));
}

const denied = msg => { const e = new Error(msg); e.data = { auth: true }; return e; };

// Azure App Service sets WEBSITE_SITE_NAME. Set TRUST_PROXY=1 to turn this on behind any other proxy.
// Without a proxy, X-Forwarded-For is just a header the client writes, so it is ignored.
const BEHIND_PROXY = Boolean(process.env.WEBSITE_SITE_NAME || process.env.TRUST_PROXY);

// The address the connection really came from. Behind a proxy the LAST X-Forwarded-For entry is
// the one the proxy added; earlier entries can be written by the client. The port some proxies
// append is dropped, since it changes on every connection.
function clientIp(socket) {
    const fwd = socket.handshake.headers['x-forwarded-for'];
    if (!BEHIND_PROXY || !fwd) return socket.handshake.address;
    const last = fwd.split(',').pop().trim();
    return last.replace(/^\[(.*)\](:\d+)?$/, '$1').replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1');
}

function newAdminToken() {
    const token = crypto.randomBytes(32).toString('hex');
    adminTokens.set(token, Date.now() + ADMIN_TOKEN_MS);
    return token;
}

function tokenValid(token) {
    if (typeof token !== 'string') return false;
    const expires = adminTokens.get(token);
    if (!expires) return false;
    if (Date.now() > expires) { adminTokens.delete(token); return false; }
    return true;
}

// Forget old failure records and expired sessions so these maps don't grow forever
setInterval(() => {
    const now = Date.now();
    adminFailures.forEach((rec, ip) => {
        if (now >= rec.lockedUntil && now - rec.last > 10 * 60000) adminFailures.delete(ip);
    });
    adminTokens.forEach((expires, token) => { if (now > expires) adminTokens.delete(token); });
}, 5 * 60000).unref();

adminNs.use((socket, next) => {
    const now = Date.now();
    const ip = clientIp(socket);
    const rec = adminFailures.get(ip) || { count: 0, lockedUntil: 0, last: now };
    const auth = socket.handshake.auth || {};

    if (now < rec.lockedUntil) return next(denied('Too many attempts. Try again in a minute.'));

    if (tokenValid(auth.token)) {
        adminFailures.delete(ip);
        return next();
    }
    if (passwordMatches(auth.password)) {
        adminFailures.delete(ip);
        socket.data.usedPassword = true; // a session token is handed out once this socket connects
        return next();
    }

    rec.last = now;
    if (++rec.count >= 5) { rec.lockedUntil = now + 60000; rec.count = 0; }
    adminFailures.set(ip, rec);
    next(denied(auth.token && !auth.password
        ? 'Session expired. Sign in again.'
        : ADMIN_PASSWORD ? 'Wrong password' : 'Admin is disabled (ADMIN_PASSWORD is not set)'));
});

adminNs.on('connection', (socket) => {
    if (socket.data.usedPassword) socket.emit('sessionToken', newAdminToken());
    socket.emit('catalog', Array.from({ length: 112 }, (_, i) => buildCard(i)));
    socket.emit('eventLog', eventLog);
    socket.emit('state', buildAdminState());

    socket.on('action', (type, payload, ack) => {
        let result;
        try { result = runAdminAction(type, payload || {}); }
        catch (e) { result = { ok: false, msg: 'Error: ' + e.message }; }
        if (result.ok) recordEvent('[admin] ' + result.msg);
        if (typeof ack === 'function') ack(result);
        adminNs.emit('state', buildAdminState());
    });

    // Once the last admin page closes, hide the cards again (and tell the players)
    socket.on('disconnect', () => {
        const othersOpen = Array.from(adminNs.sockets.keys()).some(id => id !== socket.id);
        if (!othersOpen) setAdminCardsVisible(false);
    });
});

// Push a fresh snapshot once a second while an admin page is open
setInterval(() => {
    if (adminNs.sockets.size > 0) adminNs.emit('state', buildAdminState());
}, 1000);

function buildAdminState() {
    const sockets = io.sockets.sockets;
    const nameOf = id => (players.get(id) || {}).Name || null;

    return {
        hostName,
        cardsVisible: adminCardsVisible,
        game: {
            hasMatch: players.size > 0,
            gameIsOver,
            currentPlayer: nameOf(currentPlayer),
            currentColor, currentType, playDirection, cardsToDraw, stackType,
            requiredPlay,
            pendingSkipTarget: nameOf(pendingSkipTarget),
            pendingWinner: pendingWinners.map(nameOf).filter(Boolean).join(', ') || null,
            deckCount: deck.length,
            discardCount: discardPile.length,
            topCard: discardPile.length ? discardPile[discardPile.length - 1] : null,
            handsPlayed,
        },
        options: currentOptions(),
        players: Array.from(players.values())
            .sort((a, b) => a.PlayerID - b.PlayerID)
            .map(p => ({
                name: p.Name, seat: p.PlayerID, points: p.Points, handsWon: p.HandsWon,
                hand: adminCardsVisible ? p.Hand : null, // null = hidden; only the count is sent
                handCount: p.Hand.length,
                connected: sockets.has(p.SocketID),
                isHost: p.SocketID === playerA,
                isCurrent: p.SocketID === currentPlayer,
                calledUno: p.HasCalledUno,
                waitingForColor: p.WaitingForColorChoice,
            })),
        // Connected people who aren't seated in the current hand (lobby / waiting for next deal)
        waiting: Array.from(sockets.values())
            .filter(s => s.playerName && !players.has(s.id))
            .map(s => ({ name: s.playerName, isHost: s.id === playerA })),
    };
}

// Show or hide everyone's cards on the admin page. Every change is announced in the
// players' game log so nobody is surprised. Returns false if nothing changed.
function setAdminCardsVisible(visible) {
    if (visible === adminCardsVisible) return false;
    adminCardsVisible = visible;
    logEvent(visible ? "The admin can now see everyone's cards" : "The admin can no longer see everyone's cards", 'room', []);
    return true;
}

// Deal cards to a player without touching the draw stack (unlike drawCards)
function adminDraw(player, num) {
    logEvent(`${player.Name} drew ${num} ${num === 1 ? 'card' : 'cards'} (admin)`, 'draw', [player.Name]);
    player.HasCalledUno = false;
    io.to(player.SocketID).emit('notCalledUnoMe');
    io.to(player.SocketID).emit('drawStart');
    player.DrawsInFlight = (player.DrawsInFlight || 0) + 1;
    for (let i = 0; i < num; i++) {
        setTimeout(() => {
            performDraw(player);
            if (i === num - 1) {
                player.DrawsInFlight = Math.max(0, player.DrawsInFlight - 1);
                io.to(player.SocketID).emit('drawEnd');
            }
        }, i * CARD_DRAW_DELAY_MS);
    }
}

// ── Event log (also shown on the admin page) ──
const EVENT_LOG_MAX = 300;
const eventLog = []; // { t, type, parts, affects, level? }

// Parts that clients draw as card / color pills instead of plain text
const cardPart  = (color, type) => ({ card: { color, type } });
const colorPart = color => ({ color });

function pushEvent(entry) {
    eventLog.push(entry);
    if (eventLog.length > EVENT_LOG_MAX) eventLog.shift();
    adminNs.emit('logEvent', entry);
}

// Admin-only entry (not shown to players)
function recordEvent(message, type = 'room') {
    pushEvent({ t: Date.now(), type, parts: [message], affects: [] });
}

// Show an entry in every player's log panel and keep a copy for the admin page.
//   message: a string, or an array of parts (strings, cardPart(), colorPart())
//   type:    'play' | 'draw' | 'quno' | 'room' (default)
//   affects: names of the players the entry concerns; their clients highlight the row
function logEvent(message, type = 'room', affects = []) {
    const entry = { t: Date.now(), type, parts: Array.isArray(message) ? message : [message], affects };
    io.emit('logMessage', entry);
    pushEvent(entry);
}

// A full-width separator between hands ('hand') or matches ('match')
function logDivider(level, label) {
    const entry = { t: Date.now(), type: 'divider', level, parts: [label], affects: [] };
    io.emit('logMessage', entry);
    pushEvent(entry);
}

function runAdminAction(type, p) {
    const ok = msg => ({ ok: true, msg });
    const fail = msg => ({ ok: false, msg });
    const findSocket = name => Array.from(io.sockets.sockets.values()).find(s => s.playerName === name);
    const findPlayer = name => Array.from(players.values()).find(pl => pl.Name === name);

    switch (type) {
        case 'setHost': {
            const target = findSocket(p.name);
            if (!target) return fail(p.name + ' is not connected');
            if (target.id === playerA) return fail(p.name + ' is already the host');
            assignHost(target);
            return ok(p.name + ' is now the host');
        }

        case 'draw': {
            const pl = findPlayer(p.name);
            if (!pl) return fail(p.name + ' is not seated in the current hand');
            if (gameIsOver) return fail('The hand is over');
            const available = deck.length + Math.max(0, discardPile.length - 1);
            const n = Math.min(Math.floor(Number(p.count)), 50, available);
            if (!(n >= 1)) return fail('Enter a number of cards (1 or more)');
            adminDraw(pl, n);
            return ok(`${pl.Name} is drawing ${n} card${n === 1 ? '' : 's'}`);
        }

        case 'giveCard': {
            const pl = findPlayer(p.name);
            if (!pl) return fail(p.name + ' is not seated in the current hand');
            const idx = deck.findIndex(c => c.ID === Number(p.cardId));
            if (idx === -1) return fail('That card is not in the draw pile (it is in a hand or the discard pile)');
            const [card] = deck.splice(idx, 1);
            pl.Hand.push(card);
            io.to(pl.SocketID).emit('renderCard', card, publicPlayer(pl));
            io.emit('renderOpponentCard', pl.PlayerID);
            io.emit('cardDrawn');
            emitPileStatus();
            logEvent([pl.Name + ' was dealt a ', cardPart(card.Color, card.Type), ' (admin)'], 'draw', [pl.Name]);
            return ok(`Gave ${pl.Name} a ${card.Color} ${card.Type}`);
        }

        case 'setOptions': {
            if (!Array.isArray(p.options)) return fail('Invalid options');
            applyOptions(p.options, 'Admin');
            return ok('Options updated');
        }

        case 'adjustScore': {
            const pl = findPlayer(p.name);
            if (!pl) return fail(p.name + ' is not seated in the current match');
            const field = p.field === 'handsWon' ? 'HandsWon' : 'Points';
            const label = field === 'HandsWon' ? 'hands won' : 'points';
            const value = p.value === '' ? NaN : Math.round(Number(p.value));
            if (!Number.isFinite(value)) return fail('Enter a number');
            pl[field] = Math.max(0, p.mode === 'add' ? pl[field] + value : value);
            io.emit('updateScore', pl.PlayerID, pl.Points, pl.HandsWon);
            emitScores();
            logEvent(`${pl.Name}'s ${label} changed to ${pl[field]} (admin)`, 'room', [pl.Name]);
            return ok(`${pl.Name} now has ${pl[field]} ${label}`);
        }

        case 'setCardsVisible': {
            const visible = p.visible === true;
            if (!setAdminCardsVisible(visible)) return fail(visible ? "Cards are already shown" : "Cards are already hidden");
            return ok(visible ? "Showing everyone's cards" : "Hiding everyone's cards");
        }

        case 'removeCard': {
            // Removing a card by ID would reveal whether it's in the hand, so it needs cards shown
            if (!adminCardsVisible) return fail('Show the cards first');
            const pl = findPlayer(p.name);
            if (!pl) return fail(p.name + ' is not seated in the current hand');
            if (gameIsOver) return fail('The hand is over');
            const idx = pl.Hand.findIndex(c => c.ID === Number(p.cardId));
            if (idx === -1) return fail('That card is not in their hand');
            if (pl.Hand.length <= 1) return fail("Can't remove a player's last card");
            const [card] = pl.Hand.splice(idx, 1);
            // Back into the draw pile at a random spot so the deck stays at 112 cards
            deck.splice(Math.floor(Math.random() * (deck.length + 1)), 0, card);
            io.to(pl.SocketID).emit('adminRemoveCard', card.ID);
            io.emit('removeOpponentCard', pl.PlayerID);
            emitPileStatus();
            logEvent(`A card was removed from ${pl.Name}'s hand (admin)`, 'room', [pl.Name]);
            return ok(`Removed a ${card.Color} ${card.Type} from ${pl.Name}`);
        }

        case 'refresh': {
            const targets = p.name === '*'
                ? Array.from(io.sockets.sockets.values())
                : [findSocket(p.name)].filter(Boolean);
            if (!targets.length) return fail('No connected players to refresh');
            // adminRefresh stops the disconnect handler from moving the host role on
            targets.forEach(s => { s.adminRefresh = true; s.emit('adminRefresh'); });
            return ok(`Refreshing ${targets.length} page${targets.length === 1 ? '' : 's'}`);
        }

        case 'newMatch':
            return startNewMatch() ? ok('New match started') : fail('Need at least 2 connected players');

        case 'newHand':
            if (players.size < 2) return fail('Start a match first');
            dealNewHand();
            return ok('New hand dealt');

        case 'nextTurn': {
            if (gameIsOver || !players.get(currentPlayer)) return fail('No hand is in progress');
            // If a win was waiting on a draw card's effect, finish it instead of skipping
            resolvePendingWin();
            if (gameIsOver) return ok('A pending win was resolved; the hand is over');
            // Throw away any half-resolved effect, then advance
            cardsToDraw = 0;
            stackContributions.clear();
            pendingSkipTarget = null;
            players.forEach(pl => settleUnchosenColor(pl));
            emitGameStatus();
            nextTurn(); // also clears requiredPlay and stackType
            logEvent('The admin skipped to the next turn', 'room', []);
            return ok('Advanced to the next turn');
        }

        case 'boot': {
            const sock = findSocket(p.name);
            const entry = findPlayer(p.name);
            if (!sock && !entry) return fail(p.name + ' not found');
            const targetId = sock ? sock.id : entry.SocketID;
            if (targetId === playerA) promoteNextHost(targetId);
            bootPlayerByName(p.name);
            return ok(p.name + ' was booted');
        }

        case 'broadcast': {
            const text = String(p.text || '').trim().slice(0, 200);
            if (!text) return fail('Type a message first');
            logEvent('Admin: ' + text, 'room', []);
            return ok('Message sent');
        }

        default:
            return fail('Unknown action: ' + type);
    }
}