const socket = io({autoConnect: false});

// Card sprite dimensions at native size (before CSS scale)
const cdWidth = 120;
const cdHeight = 180;
const cards = new Image(); // sprite sheet (all card faces)
const back = new Image();  // card back image
let socketId = -1;
let playerId = -1;
let players = 0;
let playerName;

let isPlayerA = false;       // true if this client is the host
let playerAName = null;
let currentColor = null;
let bootTargetId = null;
let requiredPlay = [];       // card types this player must play on their turn (stacking rules)
let playersInLobby = [];
let gameInProgress = false;
let isDrawing = false;       // true while the server is dealing cards to this player
let matchEverStarted = false;
let isWaitlisted = false;    // true while waiting for a seat because the game is full
let isPendingJoin = false;   // true while waiting to join at the start of the next hand

const sidePanel = document.getElementById('side-panel');
const collapseButton = document.getElementById('collapse-btn');

// ── UI Helpers ──

function show(id, displayType = 'block') {
    document.getElementById(id).style.display = displayType;
}

function hide(id) {
    document.getElementById(id).style.display = 'none';
}

// Escape text before it goes into innerHTML
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Render the lobby player list, with host crown and boot-on-click for the host
function renderPlayerList(lobbyPlayers, hostName) {
    const playerListDiv = document.getElementById('playerList');
    playerListDiv.innerHTML = "<strong>Players:</strong>&nbsp;";

    addLogPlayers(lobbyPlayers);

    lobbyPlayers.forEach(name => {
        const span = document.createElement('span');
        span.style.marginRight = '10px';
        const isHost = (name === hostName);
        if (isHost) {
            const crown = document.createElement('span');
            crown.className = 'crown';
            crown.textContent = '👑';
            span.appendChild(crown);
        }
        span.appendChild(document.createTextNode(name));

        if (isPlayerA) {
            if (name === playerName) {
                span.title = 'You (Host)';
                span.style.cursor = 'default';
            } else {
                span.style.cursor = 'pointer';
                span.title = 'Click to boot player';
                span.addEventListener('click', () => showBootModal(name));
            }
        } else {
            span.title = isHost ? 'Host' : '';
        }

        playerListDiv.appendChild(span);
    });
}

collapseButton.addEventListener('click', () => {
    sidePanel.classList.toggle('collapsed');
    saveSetting('quno-panel-collapsed', sidePanel.classList.contains('collapsed'));
    // the game area changes width as the panel animates; re-fit once it settles
    setTimeout(() => { layoutAllHands(); placeScoreboard(); }, 300);
});

// Restore the side panel's collapsed state without animating it on page load
if (loadSetting('quno-panel-collapsed') === 'true') {
    sidePanel.style.transition = 'none';
    sidePanel.classList.add('collapsed');
    void sidePanel.offsetWidth;
    sidePanel.style.transition = '';
}

// ── Socket event handlers ──

socket.on('connect', function() {
    socketId = socket.id;
    show('btnOptions', 'inline-block');
    socket.emit('requestJoin', playerName, clientId);
});

// Rebuild the full game state when rejoining after a disconnect
socket.on('rejoinState', function(state) {
    socketId = state.mySocketId;
    matchEverStarted = true;
    gameInProgress = !state.gameIsOver;
    isPlayerA = state.isHost;
    setOptionsEditable(isPlayerA);
    currentColor = state.currentColor;
    requiredPlay = state.requiredPlay || [];
    updateDirectionIndicator(state.cardsToDraw || 0, state.playDirection || -1);
    updatePileVisuals({ deckCount: state.deckCount, discardCount: state.discardCount });

    for (let p of state.playerList) {
        if (p.SocketID === socketId) {
            playerId = p.PlayerID;
            break;
        }
    }

    hide('waitingOverlay');
    hide('status');
    show('uno-buttons', 'flex');
    show('btnStats', 'inline-block');
    show('discard', 'inline-block');
    hide('color-buttons');

    if (isPlayerA) {
        show('btnStart', 'inline-block');
        show('btnOptions', 'inline-block');
        if (state.gameIsOver) {
            show('btnDeal', 'inline-block');
        }
    }

    createPlayersUI(state.playerList);
    setScores(state.playerList);

    playersInLobby = state.playersInLobby;
    renderPlayerList(state.playersInLobby, state.hostName);

    // Render each player's hand (own cards face-up, opponents as card-backs)
    for (let player of state.playerList) {
        for (let card of player.Hand) {
            let hand = document.getElementById('hand_' + player.PlayerID);
            if (!hand) continue;
            let cardObj = getCardUI(card, player);
            if (player.SocketID === socketId) cardObj.classList.add('unplayable');
            hand.appendChild(cardObj);
        }
        repositionCards(player);
    }

    // Restore the top discard card
    if (state.topCard) {
        let cardObj = getCardUI(state.topCard);
        cardObj.id = 'discard';
        cardObj.style.rotate = tilt(state.topCard.ID);
        let discard = document.getElementById('discard');
        discard.parentNode.replaceChild(cardObj, discard);
        applyWildOverlay(state.topCard.Color === 'black' ? state.currentColor : null);
    }

    // Highlight the active player and refresh playable cards if it's our turn
    if (state.currentPlayerId >= 0) {
        document.querySelectorAll('.player').forEach(p => p.classList.remove('active'));
        const activeEl = document.getElementById('player_' + state.currentPlayerId);
        if (activeEl) activeEl.classList.add('active');

        if (state.currentPlayerId == playerId) {
            const topCard = getTopCard();
            updatePlayableCards(topCard, state.currentColor);
        }
    }

    window.playWildDraw4Enabled = state.playWildDraw4;
});

socket.on('setHost', function(name) {
    playerAName = name;
    refreshWaitingText();
});

// Show host controls when this player becomes the host
socket.on('isPlayerA', function(data) {
    isPlayerA = true;
    setOptionsEditable(true);
    hide('waitingOverlay');
    show('btnStart', 'inline-block');
    show('btnOptions', 'inline-block');
    // If promoted mid-game after the hand is already over, also show Deal
    if (data && data.gameInProgress === false && gameInProgress === false) {
        show('btnDeal', 'inline-block');
    }
    updateStartButtonState();
});

// Disable the Start button until there are at least 2 players
function updateStartButtonState() {
    const startBtn = document.getElementById('btnStart');
    const lobbyCount = playersInLobby.length;

    if (!isPlayerA) return;

    if (lobbyCount > 1) {
        startBtn.disabled = false;
        startBtn.value = 'Start New Match';
    } else {
        startBtn.disabled = true;
        startBtn.value = 'Waiting for Players';
    }
}

// Sync all option checkboxes to the current server-side state
socket.on('updateOptions', function(options) {
    window.playWildDraw4Enabled = options.playWildDraw4;

    const optionMap = {
        playWildDraw4: 'playWildDraw4',
        stackDraw2:    'stackDraw2',
        skipDraw2:     'skipDraw2',
        reverseDraw2:  'reverseDraw2',
        skipSkip:      'skipSkip',
        stackDraw4:    'stackDraw4',
        skipDraw4:     'skipDraw4',
        reverseDraw4:  'reverseDraw4',
        drawUntilPlay: 'drawUntilPlay',
    };
    for (const [key, name] of Object.entries(optionMap)) {
        const cb = document.querySelector(`input[name="${name}"]`);
        if (cb) cb.checked = !!options[key];
    }
    // Matt Mode master checkbox is checked only if every sub-option is on
    const controlled = document.querySelectorAll('.controlledCheckbox');
    const master = document.getElementById('masterCheckbox');
    if (master && controlled.length) {
        master.checked = Array.from(controlled).every(cb => cb.checked);
    }
});

socket.on('gameStarted', function(playerList) {
    if (isWaitlisted) return;
    isPendingJoin = false;
    players = playerList.length;
    hide('waitingOverlay');
    gameInProgress = true;
    matchEverStarted = true;

    playSound('audio/game-start.wav', 0.2);

    hide('status');
    hide('btnDeal');
    show('uno-buttons', 'flex');
    show('btnStats', 'inline-block');
    show('discard', 'inline-block');
    hide('color-buttons');

    const self = playerList.find(p => p.SocketID === socketId);
    if (self) playerId = self.PlayerID;

    createPlayersUI(playerList);
    setScores(playerList);
});

// Show a holding message when the player joins mid-hand and must wait for the next deal
socket.on('pendingJoin', function() {
    isPendingJoin = true;
    const overlay = document.getElementById('waitingOverlay');
    overlay.textContent = 'You will join at the start of the next hand';
    overlay.style.display = 'flex';
});

// The game is full: show a waiting screen until a seat opens up
socket.on('roomFull', function({ position, maxPlayers }) {
    isWaitlisted = true;
    const overlay = document.getElementById('waitingOverlay');
    overlay.textContent = `The game is full (${maxPlayers} players max). You're #${position} in line and will be seated at the start of the next hand once a spot opens up.`;
    overlay.style.display = 'flex';
});

// A seat opened up for us
socket.on('roomJoined', function() {
    isWaitlisted = false;
    refreshWaitingText();
});

// "Waiting for the host (Name) to start the game" — not shown over the full-room / next-hand messages
function refreshWaitingText() {
    if (isWaitlisted || isPendingJoin) return;
    document.getElementById('waitingOverlay').textContent =
        'Waiting for the host' + (playerAName ? ' (' + playerAName + ')' : '') + ' to start the game';
}

// Show or hide the waiting overlay for non-host players
function updateWaitingOverlay() {
    if (gameInProgress || matchEverStarted) return; // only before the first match; between hands there's nothing to wait for

    const overlay = document.getElementById('waitingOverlay');
    if (!isPlayerA) {
        overlay.style.display = 'flex';
    } else {
        overlay.style.display = 'none';
    }
}

// Remove a player's in-game panel when they leave without rejoining
socket.on('playerLeft', function({ playerId: leftPlayerId }) {
    const panel = document.getElementById('player_' + leftPlayerId);
    if (panel) panel.remove();
    collapseUnusedSeats();
    scores.delete(leftPlayerId);
    renderScoreboard();
});

// The admin removed one of our cards
socket.on('adminRemoveCard', function(cardId) {
    const el = document.getElementById('card_' + cardId);
    if (el) el.remove();
    repositionCards({ SocketID: socketId, PlayerID: playerId });
});

// Update the lobby player list when anyone joins or leaves
socket.on('newPlayer', function(data) {
    const {players: lobbyPlayers, host: hostName} = data;

    playersInLobby = lobbyPlayers;
    playerAName = hostName;
    renderPlayerList(lobbyPlayers, hostName);
    refreshWaitingText();

    if (isPlayerA) {
        updateStartButtonState();
    } else {
        updateWaitingOverlay();
    }
});

// Show the color picker after this player plays a wild
socket.on('chooseColor', function() {
    show('color-buttons', 'flex');

    const hand = document.getElementById('hand_' + playerId);
    if (hand) {
        hand.querySelectorAll('.card').forEach(c => c.classList.add('unplayable'));
    }
});

socket.on('colorChosen', function(color) {
    currentColor = color;
    applyWildOverlay(color);
    hide('color-buttons');
});

socket.on('hideColor', function() {
    applyWildOverlay(null);
});

// Update which cards are playable when the server changes the required-play list
socket.on('requiredPlay', list => {
    if (playerId === -1) return; // not yet in a game, nothing to update
    const playerEl = document.getElementById('player_' + playerId);
    if (!playerEl) return;
    const myTurn = playerEl.classList.contains('active');
    if (!myTurn) return;

    requiredPlay = list;

    const topCard = getTopCard();
    updatePlayableCards(topCard, currentColor);
});

// ── Direction / draw indicator ─────────────────────────────────────────────

let lastDrawCount = 0;

function updateDirectionIndicator(cardsToDraw, playDirection) {
    const indicator = document.getElementById('direction-indicator');
    const arrow     = document.getElementById('direction-arrow');
    const countEl   = document.getElementById('direction-count');
    if (!indicator || !arrow || !countEl) return;

    arrow.src = playDirection >= 1 ? 'images/rotate-ccw.svg' : 'images/rotate-cw.svg';

    if (cardsToDraw > 0) {
        indicator.classList.add('draws-queued');
        const newText = '+' + cardsToDraw;
        if (cardsToDraw !== lastDrawCount) {
            countEl.classList.remove('pulse');
            void countEl.offsetWidth; // force reflow to restart animation
            countEl.textContent = newText;
            countEl.classList.add('pulse');
        }
    } else {
        indicator.classList.remove('draws-queued');
        countEl.textContent = '';
        countEl.classList.remove('pulse');
    }
    lastDrawCount = cardsToDraw;
}

socket.on('gameStatus', function({ cardsToDraw, playDirection }) {
    updateDirectionIndicator(cardsToDraw, playDirection);
});

// ── Score summary ──
// A small card beside the table: everyone's name and points, highest first.
const scores = new Map(); // PlayerID -> { name, points }

// Clicking the scores opens the stats window
document.getElementById('scoreboard').addEventListener('click', () => requestStats());
document.getElementById('scoreboard').addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); requestStats(); }
});

function setScores(playerList) {
    scores.clear();
    // net (points scored minus points given up) isn't shown, but breaks ties in points
    playerList.forEach(p => scores.set(p.PlayerID, { name: p.Name, points: p.Points, net: p.Points - (p.PointsGivenUp || 0) }));
    renderScoreboard();
}

// Players are ranked by points, then by net points (scored minus given up).
// Only players equal on both are really tied.
const byPointsThenNet = (a, b) => (b.points - a.points) || (b.net - a.net);

// Medal for whoever is first, poop for whoever is last. Tied players share it,
// and nobody gets one when everyone is tied.
function scoreBadge(me, all) {
    const sorted = all.slice().sort(byPointsThenNet);
    const best = sorted[0], worst = sorted[sorted.length - 1];
    if (byPointsThenNet(best, worst) === 0) return '';
    if (byPointsThenNet(me, best) === 0) return '🥇';
    if (byPointsThenNet(me, worst) === 0) return '💩';
    return '';
}

function renderScoreboard() {
    const box = document.getElementById('scoreboard');
    const rows = document.getElementById('scoreboard-rows');
    const list = Array.from(scores.values())
        .sort((a, b) => byPointsThenNet(a, b) || a.name.localeCompare(b.name));

    box.classList.toggle('has-scores', list.length > 0);
    rows.textContent = '';

    list.forEach(p => {
        const rank = list.findIndex(q => byPointsThenNet(q, p) === 0) + 1; // only players tied on points and net share a rank
        const row = document.createElement('div');
        row.className = 'score-row' + (p.name === playerName ? ' own' : '') + (rank === 1 && p.points > 0 ? ' leader' : '');

        // Names go in via textContent, so they are never parsed as HTML
        const rankEl = document.createElement('span');
        rankEl.className = 'score-rank';
        rankEl.textContent = rank;
        const nameEl = document.createElement('span');
        nameEl.className = 'score-name';
        nameEl.textContent = p.name;
        nameEl.title = p.name;
        const pointsEl = document.createElement('span');
        pointsEl.className = 'score-points';
        pointsEl.textContent = p.points;

        const badge = scoreBadge(p, list);
        if (badge) {
            const badgeEl = document.createElement('span');
            badgeEl.className = 'score-badge';
            badgeEl.textContent = badge;
            row.append(rankEl, nameEl, badgeEl, pointsEl);
        } else {
            row.append(rankEl, nameEl, pointsEl);
        }
        rows.appendChild(row);
    });

    placeScoreboard();
}

// Put the card beside the table (top right) when there's room, otherwise in a row under the header.
// Beside means flush right, or just right of any player it would otherwise overlap.
function placeScoreboard() {
    const box = document.getElementById('scoreboard');
    if (!box || !box.classList.contains('has-scores')) return;
    const grid = document.getElementById('players');
    const main = grid.parentElement;
    const area = main.closest('.game-content') || document.body;

    // Try beside the table first (that's where it lives, outside the grid)
    if (box.nextElementSibling !== grid) main.insertBefore(box, grid);
    box.classList.add('beside');
    box.style.left = '';

    const mainRect = main.getBoundingClientRect();
    const boxRect = box.getBoundingClientRect();
    const areaRight = area.getBoundingClientRect().left + area.clientWidth - 12;
    const preferredRight = mainRect.right - parseFloat(getComputedStyle(main).paddingRight || 0);

    // Everything the card must stay clear of: the player panels, both piles, the direction
    // arrow and the cards themselves (a hand can spill out of its panel)
    const things = [
        ...Array.from(document.querySelectorAll('.playerOpponent, .playerSelf')).filter(el => el.querySelector('.player')),
        ...document.querySelectorAll('.playArea1, .playArea2, .direction-indicator, .hand .card'),
    ];
    const inTheWay = things
        .map(el => el.getBoundingClientRect())
        .filter(r => r.width && r.bottom > boxRect.top && r.top < boxRect.bottom);
    const clearOfPlayers = Math.max(0, ...inTheWay.map(r => r.right)) + 12;
    const left = Math.max(clearOfPlayers, preferredRight - boxRect.width);

    if (left + boxRect.width > areaRight) {
        // No room beside the table: show the scores as a row right under the header
        box.classList.remove('beside');
        box.style.left = '';
        main.insertBefore(box, main.firstElementChild);
        return;
    }
    box.style.left = (left - mainRect.left) + 'px';
}

// Re-place the score card whenever anything it depends on changes size: the table's panels
// (hands growing, names, fonts loading), the window, or the card itself
let placeQueued = false;
function schedulePlaceScoreboard() {
    if (placeQueued) return;
    placeQueued = true;
    requestAnimationFrame(() => { placeQueued = false; placeScoreboard(); });
}

if (window.ResizeObserver) {
    const watcher = new ResizeObserver(schedulePlaceScoreboard);
    document.querySelectorAll('main, #scoreboard, .grid-item').forEach(el => watcher.observe(el));
}
if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedulePlaceScoreboard);

// ── Pile heights ──
// Draw pile shows up to 4 layers, discard pile up to 3 (top card + 2 beneath)
// Draw pile thickness: two 1px edge layers per card, up to 7 cards' worth, so a small pile
// is thin and a full one looks tall
function pileShadow(cardCount) {
    const layers = 2 * Math.min(cardCount, 7) - 1;
    if (layers < 1) return '';
    const edges = [];
    for (let i = 1; i <= layers; i++) {
        edges.push(`${i}px ${i}px 0 var(${i % 2 ? '--stack-edge-a' : '--stack-edge-b'})`);
    }
    edges.push(`${layers + 1}px ${layers + 2}px ${layers + 4}px rgba(0, 0, 0, 0.3)`);
    return edges.join(', ');
}

// Discard pile: cards loosely scattered under the top one, one per card actually in the pile
// (up to the number of entries here). Deeper cards are messier.
const DISCARD_SCATTER = [
    { x: -3, y: 2, r: -6 }, { x: 3, y: -1, r: 5 }, { x: -5, y: -3, r: -10 },
    { x: 5, y: 3, r: 9 }, { x: -1, y: 5, r: -3 }, { x: 2, y: -5, r: 12 },
];

function updateDiscardUnderlay(discardArea, discardCount) {
    const under = Math.min(Math.max(discardCount - 1, 0), DISCARD_SCATTER.length);
    if (discardArea.dataset.under === String(under)) return;
    discardArea.dataset.under = under;
    discardArea.querySelectorAll('.discard-under').forEach(el => el.remove());
    for (let i = under - 1; i >= 0; i--) { // deepest first
        const s = DISCARD_SCATTER[i];
        const el = document.createElement('div');
        el.className = 'discard-under';
        el.style.transform = `translate(-50%, -50%) translate(${s.x}px, ${s.y}px) rotate(${s.r}deg)`;
        discardArea.appendChild(el);
    }
}

// A small fixed tilt per card so the top of the discard pile doesn't look perfectly squared
function tilt(cardId) {
    return ((cardId * 37) % 9 - 4) + 'deg';
}

function updatePileVisuals({ deckCount, discardCount }) {
    const pile = document.querySelector('.playArea1 .pile');
    const discardArea = document.querySelector('.playArea2');
    if (pile) {
        pile.dataset.count = Math.min(deckCount, 7);
        pile.style.boxShadow = pileShadow(deckCount);
        pile.title = `${deckCount} ${deckCount === 1 ? 'card' : 'cards'} left in draw pile`;
    }
    if (discardArea) {
        discardArea.dataset.count = Math.min(discardCount, DISCARD_SCATTER.length + 1);
        updateDiscardUnderlay(discardArea, discardCount);
        discardArea.title = `${discardCount} ${discardCount === 1 ? 'card' : 'cards'} in discard pile`;
    }
}

socket.on('pileStatus', updatePileVisuals);

socket.on('turnChange', function(PlayerID) {
    document.querySelectorAll('.player').forEach(p => p.classList.remove('active'));
    const activeEl = document.getElementById('player_' + PlayerID); // none when the hand is over (-1)
    if (activeEl) activeEl.classList.add('active');

    if(PlayerID >= 0 && PlayerID == playerId) {
        playSound('audio/turn-change.wav');

        const topCard = getTopCard();
        updatePlayableCards(topCard, currentColor);
    } else {
        // It's not our turn — mark all our cards as unplayable
        const hand = document.getElementById('hand_' + playerId);
        if (hand) {
            hand.querySelectorAll('.card').forEach(c => c.classList.add('unplayable'));
        }
    }
});

// Grey out / restore an Uno button to show it's been called or reset
function setUnoButtonState(btnId, called) {
    const btn = document.getElementById(btnId);
    if (btn) {
        btn.disabled = called;
        btn.style.background = called ? 'gray' : '';
        btn.style.color = called ? 'white' : '';
    }
}

socket.on('calledUnoMe',    () => setUnoButtonState('btnUnoMe', true));
socket.on('notCalledUnoMe', () => setUnoButtonState('btnUnoMe', false));
socket.on('calledUnoYou',   () => setUnoButtonState('btnUnoYou', true));
socket.on('notCalledUnoYou',() => setUnoButtonState('btnUnoYou', false));

// ── Quno call bubble ──
// Briefly shows a speech bubble over the caller's panel (visible to everyone):
//   ✓ Quno!          called for themselves, valid
//   ✕ Quno?          called for themselves at the wrong time
//   ✕ Quno!  (struck) called for themselves, but someone else got there first
//   ✓ Quno on Sam!   caught Sam
//   ✕ Quno on Sam (struck) Sam had already called or been caught
socket.on('qunoCall', function({ playerId: callerId, kind, result, targets }) {
    const panel = document.getElementById('player_' + callerId);
    if (!panel) return;
    panel.querySelectorAll('.quno-bubble').forEach(b => b.remove());

    const word = kind === 'other' ? 'Quno on ' + targets.join(' & ') : 'Quno';
    const mark = result === 'invalid' ? '?' : (kind === 'other' && result === 'late' ? '' : '!');

    const bubble = document.createElement('div');
    bubble.className = 'quno-bubble qb-' + result;
    bubble.setAttribute('role', 'status');

    // Names go in via textContent, so they are never parsed as HTML
    const icon = document.createElement('span');
    icon.textContent = result === 'ok' ? '✓' : '✕';
    const label = document.createElement('span');
    label.textContent = word + mark;
    if (result === 'late') label.classList.add('qb-struck');

    bubble.append(icon, label);
    panel.appendChild(bubble);
    bubble.addEventListener('animationend', () => bubble.remove());
});

// Everyone's score and points given up (sent whenever scores change), so the ranking can use net points
socket.on('scores', setScores);

socket.on('updateScore', function(player, points, handsWon) {
    document.getElementById('points_' + player).innerHTML = 'Points: ' + points;
    document.getElementById('handsWon_' + player).innerHTML = 'Hands Won: ' + handsWon;

    const entry = scores.get(player);
    if (entry) {
        entry.points = points;
        renderScoreboard();
    }
});

// After a hand: ring and crown on the winner, the points they won in their empty hand area,
// and a red chip on everyone else showing the points they gave up
socket.on('handResult', function({ winner, points, breakdown }) {
    document.querySelectorAll('.player').forEach(panel => {
        const nameEl = panel.querySelector('.name');
        if (!nameEl) return;
        const name = nameEl.textContent;

        if (name === winner) {
            panel.classList.add('winner');
            const note = document.createElement('div');
            note.className = 'winner-note';
            const label = document.createElement('span');
            label.className = 'winner-label';
            label.textContent = 'Winner';
            const pts = document.createElement('span');
            pts.className = 'winner-points';
            pts.textContent = '+' + points;
            const sub = document.createElement('span');
            sub.className = 'winner-sub';
            sub.textContent = points === 1 ? 'point this hand' : 'points this hand';
            note.append(label, pts, sub);
            panel.appendChild(note);
        } else {
            const lost = breakdown.find(b => b.name === name);
            if (lost && lost.points > 0) {
                const chip = document.createElement('span');
                chip.className = 'lost-chip';
                chip.textContent = '\u2212' + lost.points;
                chip.title = 'Points given up this hand';
                panel.appendChild(chip);
            }
        }
    });
});

socket.on('gameOver', function(playerName) {
    playSound('audio/game-over.wav');
    gameInProgress = false;

    if(isPlayerA) {
        show('btnDeal', 'inline-block');
    }
});

// Add a drawn card to this player's hand with a fade-in animation
socket.on('renderCard', function(card, player) {
    let hand = document.getElementById('hand_' + player.PlayerID);

    animateCardDraw(hand, true, () => {
        let cardObj = getCardUI(card, player);
        if (player.SocketID === socketId) cardObj.classList.add('unplayable');
        cardObj.style.opacity = '0';
        cardObj.style.transition = 'opacity 0.15s ease';
        hand.appendChild(cardObj);
        repositionCards(player);
        requestAnimationFrame(() => requestAnimationFrame(() => { cardObj.style.opacity = '1'; }));

        // If cards finished drawing and it's still our turn, refresh playable highlights
        if(!isDrawing && player.SocketID == socketId) {
            const myTurn = document.getElementById('player_' + playerId).classList.contains('active');
            if (myTurn) {
                const topCard = getTopCard();
                const activeColor = currentColor || topCard.Color;
                updatePlayableCards(topCard, activeColor);
            }
        }
    });
});

// Add a face-down card to an opponent's hand
socket.on('renderOpponentCard', function(playerID) {
    if (playerID == playerId) return; // our own card is handled by renderCard

    const hand = document.getElementById('hand_' + playerID);
    if (!hand) return;

    animateCardDraw(hand, false, () => {
        if (hand.dataset.revealed) return; // hand was already revealed; the real cards are on screen
        const cardObj = getCardUI({}, { SocketID: null });
        cardObj.style.opacity = '0';
        cardObj.style.transition = 'opacity 0.15s ease';
        hand.appendChild(cardObj);
        repositionCards({ SocketID: null, PlayerID: playerID });
        requestAnimationFrame(() => requestAnimationFrame(() => { cardObj.style.opacity = '1'; }));
    });
});

// Remove one face-down card from an opponent's hand when they play a card
socket.on('removeOpponentCard', function(playerID) {
    if (playerID == playerId) return;

    const hand = document.getElementById('hand_' + playerID);
    if (!hand) return;

    const lastCard = hand.lastElementChild;
    if (lastCard) lastCard.remove();

    repositionCards({ SocketID: null, PlayerID: playerID });
});

// At the end of a hand, show opponents' remaining cards face-up
socket.on('revealHands', function(hands) {
    hands.forEach(({ PlayerID, Hand }) => {
        if (PlayerID == playerId) return; // our own hand is already face-up
        const hand = document.getElementById('hand_' + PlayerID);
        if (!hand) return;

        hand.innerHTML = '';
        hand.dataset.revealed = 'true';

        Hand.slice()
            .sort((a, b) => (a.Color.localeCompare(b.Color)) || String(a.Type).localeCompare(String(b.Type)))
            .forEach(card => hand.appendChild(getCardUI(card)));

        repositionCards({ SocketID: null, PlayerID });
    });
});

// Lock all cards while the server is dealing this player their draw
socket.on('drawStart', function() {
    isDrawing = true;
    const hand = document.getElementById('hand_' + playerId);
    if (hand) hand.querySelectorAll('.card').forEach(c => c.classList.add('unplayable'));
});

// Unlock cards when the draw sequence finishes
socket.on('drawEnd', function() {
    isDrawing = false;
    const myTurn = document.getElementById('player_' + playerId).classList.contains('active');
    if (myTurn) {
        const topCard = getTopCard();
        updatePlayableCards(topCard, currentColor);
    }
});

// ── Game log ──
const LOG_TYPES = {
    play: { icon: '🃏' },
    draw: { icon: '📥' },
    quno: { icon: '📣' },
    room: { icon: '🎲' },
};
const PILL_COLORS = ['red', 'yellow', 'green', 'blue', 'black'];

function cardLabel(color, type) {
    const t = { draw2: 'draw 2', draw4: 'draw 4' }[type] ?? type;
    return color === 'black' ? String(t) : color + ' ' + t;
}

// Parts are plain strings or { card } / { color }. Everything goes in via textContent,
// so player names are never parsed as HTML and never colored.
function buildLogPart(part) {
    if (typeof part === 'string') return document.createTextNode(part);
    const color = part.card ? part.card.color : part.color;
    const label = part.card ? cardLabel(part.card.color, part.card.type) : part.color;
    const span = document.createElement('span');
    span.textContent = label;
    if (PILL_COLORS.includes(color)) span.className = 'log-pill log-pill-' + color;
    return span;
}

socket.on('logMessage', function(entry) {
    const container = document.getElementById('message-container');
    const el = document.createElement('div');
    el.title = new Date(entry.t).toLocaleTimeString();

    if (entry.type === 'divider') {
        el.className = 'log-divider log-divider-' + (entry.level === 'match' ? 'match' : 'hand');
        el.textContent = entry.parts.join('');
        container.insertBefore(el, container.firstChild);
        return;
    }

    const type = LOG_TYPES[entry.type] ? entry.type : 'room';
    el.className = 'message log-entry log-' + type;
    el.dataset.cat = type;

    const icon = document.createElement('span');
    icon.className = 'log-icon';
    icon.textContent = LOG_TYPES[type].icon;

    const text = document.createElement('span');
    text.className = 'log-text';
    entry.parts.forEach(p => text.appendChild(buildLogPart(p)));

    el.append(icon, text);

    el._affects = entry.affects || [];
    addLogPlayers(el._affects);

    if ((entry.affects || []).includes(playerName)) {
        el.classList.add('affects-you');
        const tag = document.createElement('span');
        tag.className = 'log-you-tag';
        tag.textContent = 'you';
        el.appendChild(tag);
    }

    if (!entryVisible(el)) el.classList.add('log-filtered');
    container.insertBefore(el, container.firstChild);
});

// ── Log filters ──
// A dropdown of checkboxes with a "Select all" row. Anything not unchecked counts as selected,
// so new items (such as a player who joins later) start out selected.
function createMultiSelect(root, label, onChange, storageKey) {
    const deselected = new Set();
    // With a storageKey, the unchecked items are remembered between visits
    if (storageKey) {
        try { JSON.parse(loadSetting(storageKey) || '[]').forEach(v => deselected.add(v)); } catch (e) {}
    }
    const saveSelection = () => {
        if (storageKey) saveSetting(storageKey, JSON.stringify(Array.from(deselected)));
    };
    let items = [];   // [{ value, text, dot? }]
    let allCb = null;
    let itemCbs = [];

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ms-btn';
    btn.setAttribute('aria-haspopup', 'true');
    btn.setAttribute('aria-expanded', 'false');
    const btnText = document.createElement('span');
    const caret = document.createElement('span');
    caret.textContent = '▾';
    btn.append(btnText, caret);

    const menu = document.createElement('div');
    menu.className = 'ms-menu';
    menu.hidden = true;
    root.append(btn, menu);

    const selectedCount = () => items.filter(i => !deselected.has(i.value)).length;

    // Refresh the button text and the Select all checkbox to match the current selection
    function sync() {
        const n = selectedCount();
        btnText.textContent = label + ': ' + (n === items.length ? 'All' : n === 0 ? 'None' : n + ' of ' + items.length);
        if (allCb) {
            allCb.checked = n === items.length;
            allCb.indeterminate = n > 0 && n < items.length;
        }
    }

    function makeRow(text, cls, dot) {
        const row = document.createElement('label');
        row.className = 'ms-item ' + cls;
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        row.appendChild(cb);
        if (dot) {
            const d = document.createElement('span');
            d.className = 'ms-dot ms-dot-' + dot;
            row.appendChild(d);
        }
        const t = document.createElement('span');
        t.textContent = text;   // names go in via textContent, so they are never parsed as HTML
        row.appendChild(t);
        menu.appendChild(row);
        return cb;
    }

    function render() {
        menu.textContent = '';

        allCb = makeRow('Select all', 'ms-all');
        allCb.addEventListener('change', () => {
            // Everything selected → clear it all; otherwise select everything
            const selectAll = selectedCount() !== items.length;
            deselected.clear();
            if (!selectAll) items.forEach(i => deselected.add(i.value));
            itemCbs.forEach(cb => { cb.checked = selectAll; });
            saveSelection();
            sync();
            onChange();
        });

        itemCbs = items.map(item => {
            const cb = makeRow(item.text, '', item.dot);
            cb.checked = !deselected.has(item.value);
            cb.addEventListener('change', () => {
                if (cb.checked) deselected.delete(item.value); else deselected.add(item.value);
                saveSelection();
                sync();
                onChange();
            });
            return cb;
        });
        sync();
    }

    function setOpen(open) {
        menu.hidden = !open;
        btn.setAttribute('aria-expanded', String(open));
    }

    btn.addEventListener('click', () => setOpen(menu.hidden));
    document.addEventListener('click', e => { if (!root.contains(e.target)) setOpen(false); });
    root.addEventListener('keydown', e => {
        if (e.key === 'Escape' && !menu.hidden) { setOpen(false); btn.focus(); }
    });

    render();

    return {
        setItems(newItems) { items = newItems; render(); },
        isSelected: value => !deselected.has(value),
        allSelected: () => selectedCount() === items.length,
    };
}

// An entry shows if its type is selected and, unless everything in the Players list is selected,
// it concerns a selected player (or concerns no one in particular and "No specific player"
// is selected). Dividers between hands are always shown.
function entryVisible(el) {
    if (el.classList.contains('log-divider')) return true;
    if (!typeFilter.isSelected(el.dataset.cat)) return false;
    if (playerFilter.allSelected()) return true;
    const affects = el._affects || [];
    if (affects.length === 0) return playerFilter.isSelected(NO_PLAYER);
    return affects.some(name => playerFilter.isSelected(name));
}

function applyLogFilters() {
    document.querySelectorAll('#message-container > div').forEach(el => {
        el.classList.toggle('log-filtered', !entryVisible(el));
    });
}

const typeFilter = createMultiSelect(document.getElementById('filter-types'), 'Types', applyLogFilters, 'quno-log-types');
typeFilter.setItems([
    { value: 'play', text: 'Play', dot: 'play' },
    { value: 'draw', text: 'Draw', dot: 'draw' },
    { value: 'quno', text: 'Quno', dot: 'quno' },
    { value: 'room', text: 'Table & room', dot: 'room' },
]);

// The player list grows as names show up in the lobby or the log. It also has a
// "No specific player" item for entries that aren't about anyone (a Symbol, so it can't clash with a name).
const NO_PLAYER = Symbol('no specific player');
const playerFilter = createMultiSelect(document.getElementById('filter-players'), 'Players', applyLogFilters);
const logPlayers = [];
function refreshPlayerItems() {
    playerFilter.setItems([
        { value: NO_PLAYER, text: 'No specific player' },
        ...logPlayers.map(name => ({ value: name, text: name })),
    ]);
}
refreshPlayerItems();
function addLogPlayers(names) {
    let added = false;
    names.forEach(name => {
        if (name && !logPlayers.includes(name)) { logPlayers.push(name); added = true; }
    });
    if (!added) return;
    logPlayers.sort((a, b) => a.localeCompare(b));
    refreshPlayerItems();
}

// Display a rich log entry when the host changes game options
socket.on('optionsChanged', function({ changedBy, options, labels }) {
    const messageContainer = document.getElementById('message-container');
    const el = document.createElement('div');
    el.classList.add('message', 'log-room');
    el.dataset.cat = 'room';
    el.title = new Date().toLocaleTimeString();
    el._affects = [changedBy];
    addLogPlayers(el._affects);

    const rows = Object.entries(labels).map(([key, label]) => {
        const on = !!options[key];
        const dot   = on ? '●' : '○';
        const color = on ? '#3db87a' : '#c94f5f';
        const style = `color:${color};font-weight:700;margin-right:5px;`;
        return `<div style="display:flex;align-items:center;padding:1px 0;">
            <span style="${style}">${dot}</span>
            <span class="log-option-label" style="font-size:11.5px;${on ? '' : 'opacity:0.55;'}">${label}</span>
        </div>`;
    }).join('');

    el.innerHTML = `
        <div style="font-size:11.5px;margin-bottom:5px;" class="log-meta">
            <strong class="log-name">${esc(changedBy)}</strong> updated options
        </div>
        ${rows}
    `;
    if (!entryVisible(el)) el.classList.add('log-filtered');
    messageContainer.insertBefore(el, messageContainer.firstChild);
});

// ── Card rendering helpers ──

// Build an SVG pattern overlay element used for colorblind accessibility.
// Each color gets a distinct pattern: red = horizontal stripes, green = dots, blue = diagonal lines.
function getColorPatternSVG(color) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    svg.setAttribute("width", "100%");
    svg.setAttribute("height", "100%");
    svg.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none;border-radius:13px;overflow:hidden;';

    const defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
    const patternEl = document.createElementNS("http://www.w3.org/2000/svg", "pattern");
    const patternId = 'cbp_' + color + '_' + Math.random().toString(36).substr(2, 7);
    patternEl.setAttribute("id", patternId);
    patternEl.setAttribute("patternUnits", "userSpaceOnUse");

    const patternColor = 'rgba(255,255,255,0.45)';

    if (color === 'red') {
        patternEl.setAttribute("width", "9");
        patternEl.setAttribute("height", "9");
        const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
        line.setAttribute("x1", "0"); line.setAttribute("y1", "5");
        line.setAttribute("x2", "9"); line.setAttribute("y2", "5");
        line.setAttribute("stroke", patternColor); line.setAttribute("stroke-width", "5");
        patternEl.appendChild(line);
    } else if (color === 'green') {
        patternEl.setAttribute("width", "9");
        patternEl.setAttribute("height", "9");
        const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        circle.setAttribute("cx", "6"); circle.setAttribute("cy", "6"); circle.setAttribute("r", "4");
        circle.setAttribute("fill", patternColor);
        patternEl.appendChild(circle);
    } else if (color === 'blue') {
        patternEl.setAttribute("width", "12");
        patternEl.setAttribute("height", "12");
        const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
        line.setAttribute("x1", "0"); line.setAttribute("y1", "12");
        line.setAttribute("x2", "12"); line.setAttribute("y2", "0");
        line.setAttribute("stroke", patternColor); line.setAttribute("stroke-width", "3");
        patternEl.appendChild(line);
    } else {
        return null; // no pattern for black (wild) cards
    }

    defs.appendChild(patternEl);
    svg.appendChild(defs);

    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("width", "100%");
    rect.setAttribute("height", "100%");
    rect.setAttribute("fill", `url(#${patternId})`);
    svg.appendChild(rect);

    return svg;
}

// Apply (or remove) a colored, patterned overlay on the discard card to show
// the chosen wild color. No text label — color is communicated by hue + pattern.
function applyWildOverlay(color) {
    const discard = document.getElementById('discard');
    if (!discard) return;

    const existing = discard.querySelector('.wild-color-overlay');
    if (existing) existing.remove();

    if (!color || color === 'rgb(184, 184, 184)') return;

    const colorHex = { red: '#e8342a', green: '#3a9e3a', blue: '#4545ff', yellow: '#FFAA01' };
    const bg = colorHex[color] || color;

    const overlay = document.createElement('div');
    overlay.className = 'wild-color-overlay';
    overlay.style.cssText = `
        position: absolute;
        inset: 0;
        border-radius: 13px;
        background: ${bg};
        opacity: 0.72;
        pointer-events: none;
        z-index: 3;
        overflow: hidden;
    `;

    const patternSVG = getColorPatternSVG(color);
    if (patternSVG) {
        patternSVG.style.borderRadius = '13px';
        overlay.appendChild(patternSVG);
    }

    discard.appendChild(overlay);
}

// ── Animations ──

// Animate a card flying from a player's hand to the discard pile.
// Fire-and-forget: all game state changes happen synchronously before this is called;
// the animation is purely cosmetic and nothing waits on it.
// srcRect must be captured BEFORE the source element is removed from the DOM.
function animateCardPlay(sourceEl, srcRect) {
    const discard = document.getElementById('discard');
    if (!sourceEl || !srcRect || !discard) return;

    const dstRect = discard.getBoundingClientRect();

    // Clone at full logical size (cdWidth x cdHeight) and use transform: scale()
    // to match the visual size. This keeps background-position identical to the
    // original element throughout the flight — no sprite drift possible.
    // The source card has backgroundSize/position scaled for 107px cells;
    // rescale back to native cdWidth cells for this 120x180 flying div.
    const flying = document.createElement('div');
    flying.className = 'card';
    flying.style.backgroundImage = sourceEl.style.backgroundImage;
    flying.style.backgroundPosition = sourceEl.style.backgroundPosition;
    flying.style.backgroundSize = sourceEl.style.backgroundSize;
    flying.style.backgroundRepeat = 'no-repeat';
    flying.style.position = 'fixed';
    flying.style.width = cdWidth + 'px';
    flying.style.height = cdHeight + 'px';
    flying.style.borderRadius = '15px';
    flying.style.pointerEvents = 'none';
    flying.style.zIndex = '9999';
    flying.style.margin = '0';
    flying.style.boxShadow = '2px 6px 16px rgba(0,0,0,0.45)';
    flying.style.transformOrigin = 'top left';
    flying.style.transition = 'none';

    const srcScale = srcRect.width / cdWidth;
    const dstScale = dstRect.width / cdWidth;

    // Center-align the flying card over both its start and end positions
    const startX = srcRect.left + srcRect.width / 2 - (cdWidth * srcScale) / 2;
    const startY = srcRect.top + srcRect.height / 2 - (cdHeight * srcScale) / 2;
    const endX   = dstRect.left + dstRect.width / 2 - (cdWidth * dstScale) / 2;
    const endY   = dstRect.top + dstRect.height / 2 - (cdHeight * dstScale) / 2;

    flying.style.left = startX + 'px';
    flying.style.top  = startY + 'px';
    flying.style.transform = `scale(${srcScale})`;
    document.body.appendChild(flying);

    // Double rAF ensures the browser has painted the start position before transitioning
    requestAnimationFrame(() => {
        requestAnimationFrame(() => {
            flying.style.transition = 'left 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94), ' +
                                      'top 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94), ' +
                                      'transform 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94)';
            flying.style.left = endX + 'px';
            flying.style.top  = endY + 'px';
            flying.style.transform = `scale(${dstScale})`;
        });
    });

    flying.addEventListener('transitionend', function handler(e) {
        if (e.propertyName !== 'top') return;
        flying.removeEventListener('transitionend', handler);
        flying.remove();
    });
}

// Animate a card flying from the draw pile to a target hand, then call onComplete
function animateCardDraw(targetHandEl, isOwn, onComplete) {
    const pile = document.querySelector('.playArea1 .pile');
    if (!pile) { onComplete(); return; }

    const pileRect = pile.getBoundingClientRect();
    const handRect = targetHandEl.getBoundingClientRect();

    const flying = document.createElement('div');
    flying.style.cssText = `
        position: fixed;
        width: ${cdWidth * 0.6}px;
        height: ${cdHeight * 0.6}px;
        border-radius: 9px;
        background-image: url(${back.src});
        background-size: 100%;
        pointer-events: none;
        z-index: 9999;
        left: ${pileRect.left + pileRect.width / 2 - (cdWidth * 0.6) / 2}px;
        top: ${pileRect.top + pileRect.height / 2 - (cdHeight * 0.6) / 2}px;
        transition: left 0.28s cubic-bezier(0.25, 0.46, 0.45, 0.94),
                    top 0.28s cubic-bezier(0.25, 0.46, 0.45, 0.94),
                    opacity 0.1s ease 0.22s;
        box-shadow: 2px 4px 12px rgba(0,0,0,0.4);
    `;
    document.body.appendChild(flying);

    const destX = handRect.left + handRect.width / 2 - (cdWidth * 0.6) / 2;
    const destY = handRect.top + handRect.height / 2 - (cdHeight * 0.6) / 2;

    requestAnimationFrame(() => {
        requestAnimationFrame(() => {
            flying.style.left = destX + 'px';
            flying.style.top = destY + 'px';
            flying.style.opacity = '0';
        });
    });

    flying.addEventListener('transitionend', function handler(e) {
        if (e.propertyName !== 'top') return;
        flying.removeEventListener('transitionend', handler);
        flying.remove();
        onComplete();
    });
}

// ── Card UI ──

// Create a card div element. Own cards and the discard pile show the face;
// opponents' cards show the back image and have no click handler.
function getCardUI(card, player) {
    let cardObj = document.createElement('div');
    cardObj.className = 'card';

    const isMyCard = (player == null || player.SocketID == socketId);

    if(isMyCard) {
        cardObj.id = 'card_' + card.ID;
        cardObj.setAttribute('dataCardColor', card.Color);
        cardObj.setAttribute('dataCardType', card.Type);

        // Position the correct sprite from the sheet. The sheet is 14 columns x 8 rows,
        // so sizing it to 1400% x 800% makes each cell exactly one card, and percentage
        // positions land on cell boundaries at any card size.
        const col = card.ID % 14;
        const row = Math.floor(card.ID / 14);
        cardObj.style.backgroundImage = 'url(' + cards.src + ')';
        cardObj.style.backgroundSize = '1400% 800%';
        cardObj.style.backgroundPosition = `${col * 100 / 13}% ${row * 100 / 7}%`;
        cardObj.style.backgroundRepeat = 'no-repeat';

        // Colorblind accessibility pattern overlay
        const patternOverlay = getColorPatternSVG(card.Color);
        if (patternOverlay) cardObj.appendChild(patternOverlay);

        if(player != null) {
            cardObj.addEventListener('click', () => playCard(card, player));
        }
    } else {
        cardObj.style.backgroundImage = 'url(' + back.src + ')';
        cardObj.style.backgroundSize = '100%';
    }

    return cardObj;
}

// ── Hand layout ──
// Every seat is a fixed size, so a hand never resizes its panel. Cards are positioned inside
// the hand: a fan that tightens as it fills, and wraps onto more rows once it can't tighten
// any further (your own hand, and every hand once it is revealed at the end).
const HAND_CARD_W = 107 * 0.6;   // drawn width of a card
const HAND_CARD_H = 160 * 0.6;   // drawn height of a card
const HAND_ROW_STEP = 36;        // each extra row sits this far below the one above it
const HAND_LEFT_PAD = 10;
const HAND_RIGHT_RESERVE = 54;   // room kept on the right for the card-count circle
const OPPONENT_VISIBLE_CAP = 10; // face-down opponent hands show at most this many card backs

// maxAdvance: the furthest apart neighbouring cards ever sit (so they always overlap a little).
// minAdvance: the tightest a row gets before the hand wraps onto another row.
// visible: how many of the hand's cards are shown (the rest stay hidden).
function placeHand(hand, { maxAdvance, minAdvance, visible }) {
    const cards = Array.from(hand.children);
    cards.forEach((card, i) => { card.style.display = i < visible ? '' : 'none'; });
    const shown = cards.slice(0, visible);

    const panel = hand.closest('.player');
    const usableW = (panel ? panel.clientWidth : hand.clientWidth) - HAND_LEFT_PAD - HAND_RIGHT_RESERVE;
    const perRowMax = Math.max(1, Math.floor((usableW - HAND_CARD_W) / minAdvance) + 1);
    const rows = Math.max(1, Math.ceil(shown.length / perRowMax));
    const perRow = Math.max(1, Math.ceil(shown.length / rows)); // spread evenly over the rows
    const advance = perRow > 1 ? Math.min(maxAdvance, (usableW - HAND_CARD_W) / (perRow - 1)) : 0;

    shown.forEach((card, i) => {
        card.style.left = (HAND_LEFT_PAD + (i % perRow) * advance) + 'px';
        card.style.top = (Math.floor(i / perRow) * HAND_ROW_STEP) + 'px';
    });
    hand.style.height = (HAND_CARD_H + (rows - 1) * HAND_ROW_STEP + 8) + 'px';
}

function layoutHandEl(hand) {
    const cards = Array.from(hand.children);

    if (hand.closest('.playerSelf')) {
        // Own hand: sorted by color then type so the fan is organised
        cards.sort((a, b) => {
            const colorDiff = a.getAttribute('dataCardColor').localeCompare(b.getAttribute('dataCardColor'));
            if (colorDiff !== 0) return colorDiff;
            return a.getAttribute('dataCardType').localeCompare(b.getAttribute('dataCardType'));
        });
        cards.forEach(card => hand.appendChild(card));
        placeHand(hand, { maxAdvance: 46, minAdvance: 32, visible: cards.length });
    } else if (hand.dataset.revealed) {
        // Revealed at the end of a hand: show every card, wrapping so the faces stay readable
        placeHand(hand, { maxAdvance: 46, minAdvance: 26, visible: cards.length });
    } else {
        // Face-down opponent: a capped fan of card backs (the circle gives the real count)
        placeHand(hand, { maxAdvance: 30, minAdvance: 10, visible: Math.min(cards.length, OPPONENT_VISIBLE_CAP) });
    }
}

function layoutHand(player) {
    const hand = document.getElementById('hand_' + player.PlayerID);
    if (hand) layoutHandEl(hand);
}

function layoutAllHands() {
    document.querySelectorAll('.player .hand').forEach(layoutHandEl);
}

function repositionCards(player) {
    layoutHand(player);
    updateCardCounts();
    schedulePlaceScoreboard();
}

// The number in each player's circle, taken from the cards actually in their hand
function updateCardCounts() {
    document.querySelectorAll('.card-count').forEach(el => {
        const hand = document.getElementById('hand_' + el.id.replace('cards_', ''));
        const n = hand ? hand.children.length : 0;
        el.textContent = n;
        el.title = n + (n === 1 ? ' card' : ' cards');
        el.setAttribute('aria-label', el.title);
        el.classList.toggle('one', n === 1);
    });
}

window.addEventListener('resize', layoutAllHands);
window.addEventListener('resize', placeScoreboard);

// Seats are fixed, but their width follows the window (and the side panel opening/closing)
if (window.ResizeObserver) {
    new ResizeObserver(layoutAllHands).observe(document.getElementById('players'));
}

// Highlight playable cards and dim unplayable ones based on the current game state
function updatePlayableCards(topCard, currentColor) {
    const hand = document.getElementById('hand_' + playerId);
    if (!hand) return;

    const cards = hand.querySelectorAll('.card');
    const playWildDraw4Enabled = window.playWildDraw4Enabled || false;
    const mustPlaySpecific = requiredPlay.length > 0;

    let hasOtherPlayable = false;

    // First pass: check if there are any playable cards other than Wild Draw 4
    // (Wild Draw 4 is only legal if the player has no other playable card)
    cards.forEach(card => {
        const cardColor = card.getAttribute('dataCardColor');
        const cardType = card.getAttribute('dataCardType');

        if (cardType !== 'draw4') {
            if (mustPlaySpecific) {
                // During a stack the only other options are the required types (a skip or reverse)
                if (requiredPlay.includes(cardType) && (cardColor === currentColor || cardType === topCard.Type)) {
                    hasOtherPlayable = true;
                }
            } else if (cardColor === currentColor || cardType === topCard.Type || cardColor === 'black') {
                hasOtherPlayable = true;
            }
        }
    });

    // Second pass: mark cards as playable or unplayable
    cards.forEach(card => {
        const cardColor = card.getAttribute('dataCardColor');
        const cardType = card.getAttribute('dataCardType');

        let playable = false;

        if (mustPlaySpecific) {
            // The card must be one of the required types AND match color or type.
            // Skips/reverses responding to a plain skip still need a color or type match.
            if (requiredPlay.includes(cardType)) {
                if (cardColor === currentColor || cardColor === 'black' || cardType === topCard.Type) {
                    playable = true;
                }
            }
            if (cardType === 'draw4' && !playWildDraw4Enabled && hasOtherPlayable) playable = false;
        } else {
            if (cardColor === currentColor) playable = true;
            if (cardType === topCard.Type) playable = true;

            if (cardColor === 'black') {
                if (cardType === 'wild') playable = true;
                if (cardType === 'draw4') {
                    playable = playWildDraw4Enabled || !hasOtherPlayable;
                }
            }
        }

        if (playable) {
            card.classList.remove('unplayable');
        } else {
            card.classList.add('unplayable');
        }
    });
}

function playCard(card, player) {
    if (isDrawing) return; // don't allow plays while a draw sequence is in progress

    socket.emit('playCard', card);
    repositionCards(player);
}

// Update the discard pile when a card is played, with a flying animation
socket.on('discardCard', function(card, player) {
    currentColor = card.Color;

    let cardObj = getCardUI(card);
    cardObj.id = 'discard';
    cardObj.style.rotate = tilt(card.ID);

    // Initial deal — no animation, just swap the placeholder immediately
    if (player == null) {
        let discard = document.getElementById('discard');
        discard.parentNode.replaceChild(cardObj, discard);
        return;
    }

    const isMyCard = player.SocketID === socketId;

    if (isMyCard) {
        // Snapshot the source rect while the element is still in the DOM, then
        // do all state changes synchronously so turnChange/updatePlayableCards
        // see the correct state before the animation starts.
        const sourceEl = document.getElementById('card_' + card.ID);
        const srcRect = sourceEl ? sourceEl.getBoundingClientRect() : null;
        if (sourceEl) sourceEl.remove();
        repositionCards(player);

        let discard = document.getElementById('discard');
        discard.parentNode.replaceChild(cardObj, discard);

        animateCardPlay(sourceEl, srcRect);
    } else {
        // For opponents, removeOpponentCard handles DOM removal and repositionCards.
        // Snapshot for animation before it's removed.
        const hand = document.getElementById('hand_' + player.PlayerID);
        const sourceEl = hand ? Array.from(hand.children).filter(c => c.style.display !== 'none').pop() : null;
        const srcRect = sourceEl ? sourceEl.getBoundingClientRect() : null;

        let discard = document.getElementById('discard');
        discard.parentNode.replaceChild(cardObj, discard);

        animateCardPlay(sourceEl, srcRect);
    }
});

socket.on('cardDrawn', function() {
    let f = document.getElementById("draw-sound")?.value ?? "audio/draw-card.wav";
    playSound(f);
});

// ── Admin actions ──

// The admin asked the client to reload
socket.on('adminRefresh', () => location.reload());

// The admin gave the host role to someone else
socket.on('demoted', function() {
    isPlayerA = false;
    setOptionsEditable(false);
    hide('options');
    hide('btnStart');
    hide('btnDeal');
});

// ── Persistence ──

// Small localStorage wrappers; storage can be unavailable (e.g. private browsing), so failures are ignored
function loadSetting(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
}

function saveSetting(key, value) {
    try { localStorage.setItem(key, value); } catch (e) {}
}

// A secret that identifies this browser, so nobody else can take our seat by typing your name
const clientId = (function() {
    let id = loadSetting('quno-client-id');
    if (!id) {
        id = (window.crypto && crypto.randomUUID)
            ? crypto.randomUUID()
            : Array.from({ length: 4 }, () => Math.random().toString(36).slice(2)).join('');
        saveSetting('quno-client-id', id);
    }
    return id;
})();

// Renaming: the server checks the name is free, then tells us (and everyone else)
function changeName() {
    const requested = document.getElementById('player-name').value.trim();
    document.getElementById('name-msg').textContent = '';
    if (!requested || requested === playerName) return;
    socket.emit('changeName', requested);
}

socket.on('nameAccepted', function(newName) {
    playerName = newName;
    savePlayerName(newName);
    document.getElementById('player-name').value = newName;
    document.getElementById('header-name').textContent = newName;
    document.getElementById('name-msg').textContent = '';
    closePopover('name-popover', 'nameToggle');
});

socket.on('nameRejected', function(message) {
    document.getElementById('name-msg').textContent = message;
});

// Someone else is using your name: pick another and try again
socket.on('joinRejected', function(message) {
    const fallback = 'Player' + Math.floor(1000 + Math.random() * 9000);
    const entered = prompt(message + '\nEnter a different name:', fallback);
    playerName = ((entered || '').trim() || fallback).substring(0, 29);
    savePlayerName(playerName);
    document.getElementById('player-name').value = playerName;
    document.getElementById('header-name').textContent = playerName;
    socket.emit('requestJoin', playerName, clientId);
});

// Someone (maybe us) renamed: update their name on the table
socket.on('nameChanged', function({ playerId: renamedId, newName }) {
    const panel = document.getElementById('player_' + renamedId);
    const nameEl = panel && panel.querySelector('.name');
    if (nameEl) nameEl.textContent = newName;

    const entry = scores.get(renamedId);
    if (entry) {
        entry.name = newName;
        renderScoreboard();
    }
});

document.getElementById('btn-rename').addEventListener('click', changeName);
document.getElementById('player-name').addEventListener('keydown', e => {
    if (e.key === 'Enter') changeName();
});

function savePlayerName(name) {
    saveSetting('playerName', name);
}

function getSavedPlayerName() {
    return loadSetting('playerName');
}

// ── Game action buttons ──

function resetGame() {
    socket.emit('resetGame');
}

function newHand() {
    socket.emit('newHand');
}

// Send the chosen color to the server after a wild is played
function setColor(color) {
    hide('color-buttons');
    socket.emit('colorChosen', color);
}

// Build player panels around the table. The local player goes in the bottom slot;
// opponents are placed in the surrounding grid positions relative to seat order.
// Hide the seats of any row nobody is sitting in, so empty rows take no space.
// (The middle rows share the piles, which keep their own minimum height.)
function collapseUnusedSeats() {
    [[0, 1, 2], [3, 4], [5, 6]].forEach(ids => {
        const seats = ids.map(i => document.getElementById('player' + i));
        const used = seats.some(el => el.querySelector('.player'));
        seats.forEach(el => el.classList.toggle('seat-collapsed', !used));
    });
}

function createPlayersUI(players) {
    for (let i = 0; i < 7;  i++) {
        document.getElementById('player' + i).innerHTML = '';
    }
    document.getElementById('playerSelf').innerHTML = '';

    for(let i = 0; i < players.length; i++) {
        let div_player = document.createElement('div');
        let div_player_name = document.createElement('div');
        let div_hand = document.createElement('div');
        let div_points = document.createElement('div');
        let div_hands_won = document.createElement('div');

        // Clicking an opponent's name offers to boot them, but only while this client is the host.
        // Checked at click time so it stays correct when the host changes mid-game.
        div_player_name.addEventListener('click', () => {
            if (!isPlayerA || players[i].SocketID === socketId) return;
            showBootModal(players[i].Name);
        });

        div_player_name.className = 'name';
        div_points.className = 'points';
        div_points.id = 'points_' + players[i].PlayerID;
        div_hands_won.className = 'hands-won';
        div_hands_won.id = 'handsWon_' + players[i].PlayerID;
        div_player.className = 'player';
        div_player.id = 'player_' + players[i].PlayerID;
        div_hand.className = 'hand';
        div_hand.id = 'hand_' + players[i].PlayerID;

        div_player_name.textContent = players[i].Name;
        div_points.innerHTML = 'Points: ' + players[i].Points;
        div_hands_won.innerHTML = 'Hands Won: ' + players[i].HandsWon;
        div_player.appendChild(div_player_name);
        div_player.appendChild(div_hand);

        // Footer row: points and hands won
        const div_footer = document.createElement('div');
        div_footer.className = 'player-footer';
        const div_cards = document.createElement('div');
        div_cards.className = 'card-count';
        div_cards.id = 'cards_' + players[i].PlayerID;
        div_cards.textContent = '0';
        div_footer.append(div_points, div_hands_won);
        div_player.appendChild(div_footer);
        div_player.appendChild(div_cards);   // the count sits in a circle at the right of the hand
        if(players[i].SocketID == socketId) {
            document.getElementById('playerSelf').appendChild(div_player);
        } else {
            // Place the opponent in a grid slot based on how far ahead of us they sit
            let player_location = playerId - players[i].PlayerID;

            if(player_location < 0) {
                player_location += 8;
            }

            const locationMap = [null, 5, 3, 0, 1, 2, 4, 6]; // maps seat distance to grid slot id
            player_location = locationMap[player_location];

            document.getElementById('player' + player_location).appendChild(div_player);
        }
    }

    collapseUnusedSeats();
}

function unoCall(type) {
    setUnoButtonState('btnUno' + type, true);
    socket.emit('uno' + type);
}

function unoMe() { unoCall('Me'); }
function unoYou() { unoCall('You'); }

function showOptions() {
    const options = document.getElementById('options');
    if (options.style.display === 'flex') {
        hide('options');
    } else {
        show('options', 'flex');
    }
}

// Enable or disable the options panel; non-hosts get a read-only view
function setOptionsEditable(editable) {
    document.querySelectorAll('#options input[type="checkbox"]').forEach(cb => {
        cb.disabled = !editable;
    });
    document.getElementById('options').classList.toggle('readonly', !editable);
    document.getElementById('btnSaveOptions').style.display = editable ? '' : 'none';
    document.getElementById('optionsReadOnlyNote').style.display = editable ? 'none' : 'block';

    // Host-only styling hook (clickable opponent names for booting)
    document.body.classList.toggle('is-host', editable);
}

function saveOptions() {
    hide('options');
    let checkboxes = document.querySelectorAll('#options input[type="checkbox"]:checked');
    let selectedValues = Array.from(checkboxes).map(checkbox => checkbox.value);

    socket.emit('saveOptions', {options: selectedValues});
}

// ── Initialization ──

function init() {
    cards.src = 'images/deck_full.png';
    back.src = 'images/quno.png';

    playerName = getSavedPlayerName();
    if(playerName == null) {
        let defaultName = 'Player' + Math.floor(1000 + Math.random() * 9000);

        // Cancelling or leaving it blank keeps the suggested name, and either way the name is saved
        playerName = (prompt('Enter your name: ', defaultName) || '').trim() || defaultName;
        savePlayerName(playerName.substring(0, 29));
    }

    playerName = playerName.substring(0, 29);
    document.getElementById('player-name').value = playerName;
    document.getElementById('header-name').textContent = playerName;

    socket.connect();
}

// Show the boot confirmation modal before sending the boot request to the server
function showBootModal(playerName) {
    const modal = document.getElementById('bootModal');
    const msg = document.getElementById('bootMessage');
    const confirmBtn = document.getElementById('confirmBoot');
    const cancelBtn = document.getElementById('cancelBoot');

    msg.textContent = `Are you sure you want to boot ${playerName}?`;
    modal.style.display = 'flex';

    confirmBtn.onclick = () => {
        socket.emit('bootPlayer', playerName);
        modal.style.display = 'none';
    };

    cancelBtn.onclick = () => {
        modal.style.display = 'none';
    };
}

// Show the reset confirmation modal before sending the reset request to the server
function showResetConfirm() {
    if (!matchEverStarted) {
        resetGame();
        return;
    }

    const modal = document.getElementById('resetConfirmModal');
    modal.style.display = 'flex';

    document.getElementById('confirmReset').onclick = () => {
        modal.style.display = 'none';
        resetGame();
    };
}

// Master sound settings (volume slider and mute in the side panel), remembered between visits
let soundVolume = 1;   // 0 to 1
let soundMuted = false;

(function initSoundSettings() {
    const slider = document.getElementById('sound-volume');
    const label = document.getElementById('sound-volume-label');
    const mute = document.getElementById('sound-mute');

    try {
        const saved = parseFloat(localStorage.getItem('quno-volume'));
        if (!isNaN(saved)) soundVolume = Math.min(1, Math.max(0, saved));
        soundMuted = localStorage.getItem('quno-muted') === 'true';
    } catch (e) {}

    // Waves become a slash on the header icon when sound is muted or at zero
    function updateIcon() {
        document.getElementById('soundToggle').classList.toggle('is-muted', soundMuted || soundVolume === 0);
    }

    function showSettings() {
        slider.value = Math.round(soundVolume * 100);
        label.textContent = Math.round(soundVolume * 100) + '%';
        mute.checked = soundMuted;
        updateIcon();
    }

    slider.addEventListener('input', () => {
        soundVolume = slider.value / 100;
        label.textContent = slider.value + '%';
        try { localStorage.setItem('quno-volume', soundVolume); } catch (e) {}
        updateIcon();
    });

    mute.addEventListener('change', () => {
        soundMuted = mute.checked;
        try { localStorage.setItem('quno-muted', soundMuted); } catch (e) {}
        updateIcon();
    });

    showSettings();

    // The chosen draw sound is remembered too
    const drawSound = document.getElementById('draw-sound');
    const savedSound = loadSetting('quno-draw-sound');
    if (savedSound && Array.from(drawSound.options).some(o => o.value === savedSound)) {
        drawSound.value = savedSound;
    }
    drawSound.addEventListener('change', () => saveSetting('quno-draw-sound', drawSound.value));
})();

function playSound(src, volume=1.0) {
    if (soundMuted || soundVolume === 0) return;
    const audio = new Audio(src);
    audio.volume = Math.min(1, volume * soundVolume);
    const playing = audio.play();
    if (playing && playing.catch) playing.catch(() => {}); // blocked by autoplay rules or a missing file: just stay silent
}

// Read the top card's color and type from the discard pile DOM element
function getTopCard() {
    const discard = document.getElementById('discard');
    return {
        Color: discard.getAttribute('dataCardColor'),
        Type: discard.getAttribute('dataCardType')
    };
}

// Replace the page with a boot message and prevent reconnection
socket.on('booted', () => {
    socket.io.opts.reconnection = false;
    socket.disconnect();

    document.body.innerHTML = `
        <div style="text-align:center; margin-top:100px;">
            <h1>You have been booted from the game.</h1>
            <p>Refresh to return to the lobby.</p>
        </div>
    `;
});

// The same browser opened the game in another tab: that tab is the live one now
socket.on('replaced', () => {
    socket.io.opts.reconnection = false;
    socket.disconnect();

    document.body.innerHTML = `
        <div style="text-align:center; margin-top:100px; width:100%;">
            <h1>Quno is open in another tab or window.</h1>
            <p>That page has taken over your seat. Refresh this page to take it back here.</p>
        </div>
    `;
});

// ── End-of-hand summary modal ──

// Sort helpers for the summary tables. Kept as plain functions so the tests can mirror them.
// Time spent: longest average time per card first (players with no cards played last), then most total time
const byAvgTimeThenTotal = (cardsKey, timeKey) => {
    const avg = p => p[cardsKey] > 0 ? p[timeKey] / p[cardsKey] : -1;
    return (a, b) => (avg(b) - avg(a)) || (b[timeKey] - a[timeKey]);
};
// Cards drawn: most drawn in total (received + searched + self-owned) first, then fewest forced on
// others, then most received, then most searched
const byCardsDrawn = (forcedKey, receivedKey, searchedKey, selfKey) => {
    const total = p => p[receivedKey] + p[searchedKey] + p[selfKey];
    return (a, b) => (total(b) - total(a)) || (a[forcedKey] - b[forcedKey]) || (b[receivedKey] - a[receivedKey]) || (b[searchedKey] - a[searchedKey]);
};

function renderHandSummary(summary, isReview) {
    const handLabel = isReview ? 'Last hand' : 'This hand';
    const modal = document.getElementById('handSummaryModal');
    const content = document.getElementById('handSummaryContent');

    const ps = summary.playerStats || [];

    // Tint the viewer's own row in every table
    const rowClass = name => name === playerName ? ' class="own-row"' : '';

    // Truncate long player names so they don't break table layout
    const MAX_NAME = 12;
    function truncate(name) {
        return esc(name.length > MAX_NAME ? name.slice(0, MAX_NAME - 1) + '...' : name);
    }

    const thBase  = 'padding:7px 10px;font-size:11px;color:#6b8a7a;font-weight:700;text-transform:uppercase;letter-spacing:.07em;border-bottom:1px solid rgba(0,232,154,0.3);';
    const thStyle = 'text-align:left;' + thBase;
    const thRight = 'text-align:right;' + thBase;
    const tdStyle = 'padding:6px 8px;font-size:14px;';
    const tdRight = 'text-align:right;padding:6px 8px;font-size:14px;';

    // Build one table row per player showing cards played and time spent.
    // The fastest / slowest players (lowest / highest average time per card) get a badge.
    function buildTurnRows(cardsKey, timeKey) {
        const avg = p => p[cardsKey] > 0 ? p[timeKey] / p[cardsKey] : null;
        const avgs = ps.map(avg).filter(a => a !== null);
        const fastest = Math.min(...avgs);
        const slowest = Math.max(...avgs);
        const ranked = avgs.length >= 2 && fastest !== slowest;

        return ps.slice().sort(byAvgTimeThenTotal(cardsKey, timeKey)).map(p => {
            const a = avg(p);
            let badge = '';
            if (ranked && a !== null) {
                if (a === fastest) badge = ' <span title="Fastest: lowest average time per card">🐇</span>';
                else if (a === slowest) badge = ' <span title="Slowest: highest average time per card">🐢</span>';
            }
            return `<tr${rowClass(p.name)}>
                <td style="${tdStyle}">${truncate(p.name)}${badge}</td>
                <td style="${tdRight}">${p[cardsKey]}</td>
                <td style="${tdRight}">${formatDuration(p[timeKey])}</td>
            </tr>`;
        }).join('');
    }

    const handTurnRows = buildTurnRows('handCardsPlayed', 'handTurnTime');
    const matchTurnRows = buildTurnRows('matchCardsPlayed', 'matchTurnTime');

    const standings = ps.map(p => ({ points: p.pointsScored, net: p.netPoints }));
    const standingRows = ps
        .slice()
        .sort((a, b) => (b.pointsScored - a.pointsScored) || (b.netPoints - a.netPoints))
        .map(p => {
            const netColor = p.netPoints >= 0 ? 'color:#3db87a;font-weight:600;' : 'color:#c94f5f;font-weight:600;';
            const netStr = (p.netPoints >= 0 ? '+' : '') + p.netPoints;
            return `<tr${rowClass(p.name)}>
                <td style="${tdStyle}font-weight:600;">${truncate(p.name)} ${scoreBadge({ points: p.pointsScored, net: p.netPoints }, standings)}</td>
                <td style="${tdRight}">${p.pointsScored}</td>
                <td style="${tdRight}">${p.pointsGivenUp}</td>
                <td style="${tdRight}${netColor}">${netStr}</td>
            </tr>`;
        }).join('');

    // Cards drawn: most cards drawn (received + searched + self-owned) first, then most forced on others
    function buildDrawRows(forcedKey, receivedKey, searchedKey, selfKey) {
        return ps.slice().sort(byCardsDrawn(forcedKey, receivedKey, searchedKey, selfKey)).map(p => `<tr${rowClass(p.name)}>
                <td style="${tdStyle}">${truncate(p.name)}</td>
                <td style="${tdRight}">${p[forcedKey]}</td>
                <td style="${tdRight}">${p[receivedKey]}</td>
                <td style="${tdRight}">${p[searchedKey]}</td>
                <td style="${tdRight}">${p[selfKey]}</td>
            </tr>`).join('');
    }
    const handDrawRows = buildDrawRows('handForced', 'handReceived', 'handSearched', 'handSelfOwned');
    const matchDrawRows = buildDrawRows('matchForced', 'matchReceived', 'matchSearched', 'matchSelfOwned');

    // Column headers for the cards-drawn tables (hover text explains each column)
    const drawHeader = `<thead><tr>
                        <th style="${thStyle}">Player</th>
                        <th style="${thRight}" title="Cards others drew because of your plays or Quno calls">Forced</th>
                        <th style="${thRight}" title="Cards you drew because of other players">Received</th>
                        <th style="${thRight}" title="Cards you drew to find a playable card">Searched</th>
                        <th style="${thRight}" title="Cards you drew because of yourself: your own Quno penalties and stacked cards you ended up drawing">Self-owned</th>
                    </tr></thead>`;

    const sc = 'padding:10px 0 10px;border-bottom:1px solid rgba(0,232,154,0.15);';
    const slabel = 'font-size:11px;color:#6b8a7a;text-transform:uppercase;letter-spacing:.06em;margin-bottom:4px;';
    const sval = 'font-size:1.15rem;font-weight:700';

    // Pad the points-given-up table with blank rows (same styling as real rows) so it
    // matches the standings row count and the tables below line up
    const paddingRows = Math.max(0, ps.length - summary.breakdown.length);
    const breakdownpadding = `<tr><td style="${tdStyle}">&nbsp;</td><td style="${tdRight}">&nbsp;</td></tr>`.repeat(paddingRows);

    const html = `
        <h2 style="margin:0 0 20px;text-align:center;">Hand Summary</h2>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:24px;">

            <!-- LEFT: HAND STATS -->
            <div>
                <p style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.08em;color:#6b8a7a;margin:0 0 12px;">${handLabel}</p>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:0;margin-bottom:20px;">
                    <div style="${sc}padding-right:12px;"><div style="${slabel}">Winner</div><div style="${sval}color:#3db87a;">${truncate(summary.winner)}</div></div>
                    <div style="${sc}padding-left:12px;"><div style="${slabel}">Points scored</div><div style="${sval}">${summary.pointsThisHand}</div></div>
                    <div style="${sc}padding-right:12px;border-bottom:none;"><div style="${slabel}">Duration</div><div style="${sval}">${formatDuration(summary.handDuration)}</div></div>
                    <div style="${sc}padding-left:12px;border-bottom:none;"><div style="${slabel}">Cards played</div><div style="${sval}">${summary.handCardsPlayed}</div></div>
                </div>

                <p style="${slabel}margin:0 0 8px;">Points given up</p>
                <table style="width:100%;border-collapse:collapse;margin-bottom:18px;">
                    <thead><tr>
                        <th style="${thStyle}">Player</th>
                        <th style="${thRight}">Points</th>
                    </tr></thead>
                    <tbody>
                        ${summary.breakdown.slice().sort((a, b) => b.points - a.points).map(b => `<tr${rowClass(b.name)}><td style="${tdStyle}">${truncate(b.name)}</td><td style="${tdRight}">${b.points}</td></tr>`).join('')}
                        ${breakdownpadding}
                    </tbody>
                </table>

                <p style="${slabel}margin:0 0 8px;">Time spent (${handLabel.toLowerCase()})</p>
                <table style="width:100%;border-collapse:collapse;">
                    <thead><tr>
                        <th style="${thStyle}">Player</th>
                        <th style="${thRight}">Cards</th>
                        <th style="${thRight}">Time</th>
                    </tr></thead>
                    <tbody>${handTurnRows}</tbody>
                </table>

                <p style="${slabel}margin:18px 0 8px;">Cards drawn (${handLabel.toLowerCase()})</p>
                <table style="width:100%;border-collapse:collapse;">
                    ${drawHeader}
                    <tbody>${handDrawRows}</tbody>
                </table>
            </div>

            <!-- RIGHT: MATCH STATS -->
            <div style="border-left:1px solid rgba(0,232,154,0.15);padding-left:24px;">
                <p style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.08em;color:#6b8a7a;margin:0 0 12px;">Match so far</p>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:0;margin-bottom:20px;">
                    <div style="${sc}padding-right:12px;"><div style="${slabel}">Duration</div><div style="${sval}">${formatDuration(summary.matchDuration)}</div></div>
                    <div style="${sc}padding-left:12px;"><div style="${slabel}">Hands played</div><div style="${sval}">${summary.handsPlayed}</div></div>
                    <div style="${sc}padding-right:12px;border-bottom:none;grid-column:1/-1;"><div style="${slabel}">Cards played</div><div style="${sval}">${summary.matchCardsPlayed.toLocaleString()}</div></div>
                </div>

                <p style="${slabel}margin:0 0 8px;">Standings</p>
                <table style="width:100%;border-collapse:collapse;margin-bottom:18px;">
                    <thead><tr>
                        <th style="${thStyle}">Player</th>
                        <th style="${thRight}">Scored</th>
                        <th style="${thRight}">Given up</th>
                        <th style="${thRight}">Net</th>
                    </tr></thead>
                    <tbody>${standingRows}</tbody>
                </table>

                <p style="${slabel}margin:0 0 8px;">Time spent (match total)</p>
                <table style="width:100%;border-collapse:collapse;">
                    <thead><tr>
                        <th style="${thStyle}">Player</th>
                        <th style="${thRight}">Cards</th>
                        <th style="${thRight}">Time</th>
                    </tr></thead>
                    <tbody>${matchTurnRows}</tbody>
                </table>

                <p style="${slabel}margin:18px 0 8px;">Cards drawn (match total)</p>
                <table style="width:100%;border-collapse:collapse;">
                    ${drawHeader}
                    <tbody>${matchDrawRows}</tbody>
                </table>
            </div>
        </div>
    `;

    content.innerHTML = html;
    modal.style.display = 'flex';
}

socket.on('handSummary', summary => renderHandSummary(summary, false));

function requestStats() {
    socket.emit('requestStats');
}

socket.on('statsData', function(summary) {
    if (summary) {
        renderHandSummary(summary, true);
    } else {
        document.getElementById('handSummaryContent').innerHTML =
            '<h2 style="margin:0 0 12px;text-align:center;">Stats</h2>' +
            '<p style="text-align:center;">No hands have been completed yet.</p>';
        document.getElementById('handSummaryModal').style.display = 'flex';
    }
});

// Format a duration in seconds as "Xh Ym Zs", omitting leading zeroes
function formatDuration(totalSeconds) {
    const seconds = Number(totalSeconds);

    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = Math.round(seconds % 60);

    return [
        hours ? `${hours}h` : null,
        minutes ? `${minutes}m` : null,
        secs || (!hours && !minutes) ? `${secs}s` : null
    ]
        .filter(Boolean)
        .join(' ');
}

function closeHandSummary() {
    document.getElementById('handSummaryModal').style.display = 'none';
}

// Wire up the "Matt Mode" master checkbox to toggle all sub-options at once
const masterCheckbox = document.getElementById('masterCheckbox');
const controlledCheckboxes = document.querySelectorAll('.controlledCheckbox');
masterCheckbox.addEventListener('change', () => {
    controlledCheckboxes.forEach(checkbox => { checkbox.checked = masterCheckbox.checked; });
});
// ...and keep the master in step when individual options are toggled
controlledCheckboxes.forEach(checkbox => {
    checkbox.addEventListener('change', () => {
        masterCheckbox.checked = Array.from(controlledCheckboxes).every(cb => cb.checked);
    });
});

// ── Header popovers (name, sound) ──
function closePopover(popoverId, buttonId) {
    document.getElementById(popoverId).hidden = true;
    document.getElementById(buttonId).setAttribute('aria-expanded', 'false');
}

function setupPopover(popoverId, buttonId, focusId) {
    const pop = document.getElementById(popoverId);
    const btn = document.getElementById(buttonId);

    btn.addEventListener('click', () => {
        const open = pop.hidden;
        pop.hidden = !open;
        btn.setAttribute('aria-expanded', String(open));
        if (open && focusId) {
            const field = document.getElementById(focusId);
            field.focus();
            if (field.select) field.select();
        }
    });

    // Click elsewhere, or press Escape, to close
    document.addEventListener('click', e => {
        if (!pop.hidden && !pop.contains(e.target) && !btn.contains(e.target)) closePopover(popoverId, buttonId);
    });
    pop.addEventListener('keydown', e => {
        if (e.key === 'Escape') { closePopover(popoverId, buttonId); btn.focus(); }
    });
}

setupPopover('name-popover', 'nameToggle', 'player-name');
setupPopover('sound-popover', 'soundToggle', 'sound-volume');

setOptionsEditable(false);

// ── Theme ──
// Apply the saved theme. A dark-mode visitor may see a brief flash of the light theme while the page loads.
if (loadSetting('quno-theme') === 'dark') document.documentElement.setAttribute('data-theme', 'dark');

// Keep the theme button's label in step with the current theme
function updateThemeButton(theme) {
    const btn = document.getElementById('themeToggle');
    const label = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
    btn.setAttribute('aria-label', label);
    btn.title = label;
}

// Toggle between light and dark mode and persist the choice
function toggleTheme() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const newTheme = isDark ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', newTheme);
    updateThemeButton(newTheme);
    saveSetting('quno-theme', newTheme);
}

updateThemeButton(document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light');

// ── Button wiring ──
function onClick(id, handler) {
    const el = document.getElementById(id);
    if (!el) { console.warn('onClick: no element with id "' + id + '"'); return; }
    el.addEventListener('click', handler);
}

onClick('btnOptions', showOptions);
onClick('btnStart', showResetConfirm);
onClick('btnDeal', newHand);
onClick('btnStats', requestStats);
onClick('btnSaveOptions', saveOptions);
onClick('btnYellow', () => setColor('yellow'));
onClick('btnRed', () => setColor('red'));
onClick('btnBlue', () => setColor('blue'));
onClick('btnGreen', () => setColor('green'));
onClick('btnUnoMe', unoMe);
onClick('btnUnoYou', unoYou);
onClick('cancelReset', () => { document.getElementById('resetConfirmModal').style.display = 'none'; });
onClick('themeToggle', toggleTheme);
onClick('btnModalClose', closeHandSummary);
onClick('btnCloseSummary', closeHandSummary);

// Chrome can load a page in the background while someone is still typing its address
// (prerendering), running its scripts. Wait until the page is actually opened before joining.
if (document.prerendering) {
    document.addEventListener('prerenderingchange', init, { once: true });
} else {
    init();
}