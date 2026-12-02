const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const COLORS  = { red: '#e8342a', yellow: '#FFAA01', green: '#3a9e3a', blue: '#4545ff', black: '#222' };
const SYMBOLS = { skip: '⊘', reverse: '⇄', draw2: '+2', wild: 'W', draw4: '+4' };

let socket = null;
let selected = null;   // name of the selected player
let lastState = null;
let lastSig = '';      // skip re-rendering when nothing changed, so clicks aren't lost
let toastTimer;

// ── Login / connection ──

function showLogin(msg) {
    $('app').hidden = true;
    $('login').hidden = false;
    $('loginErr').textContent = msg || '';
    $('pw').focus();
}

function setConn(connected) {
    $('conn').textContent = connected ? 'Connected' : 'Reconnecting…';
    $('conn').classList.toggle('off', !connected);
}

function signIn(auth) {
    if (socket) socket.disconnect();
    lastSig = '';
    socket = io('/admin', { auth });

    socket.on('connect', () => {
        $('pw').value = '';
        $('login').hidden = true;
        $('app').hidden = false;
        setConn(true);
    });
    socket.on('sessionToken', token => {
        try { sessionStorage.setItem('qunoAdminToken', token); } catch (e) {}
    });
    socket.on('connect_error', err => {
        // Only bounce to the login screen for auth failures; network blips just retry
        if (err.data && err.data.auth) {
            try { sessionStorage.removeItem('qunoAdminToken'); } catch (e) {}
            socket.disconnect();
            showLogin(err.message);
        } else {
            setConn(false);
        }
    });
    socket.on('disconnect', () => setConn(false));
    socket.on('catalog', buildCatalog);
    socket.on('state', render);
        socket.on('eventLog', entries => {
        $('eventLog').innerHTML = entries.slice().reverse().map(logRow).join('');
        addLogPlayers(entries.flatMap(e => e.affects || []));
        applyLogFilters();
    });
    socket.on('logEvent', entry => {
        const box = $('eventLog');
        addLogPlayers(entry.affects || []);
        box.insertAdjacentHTML('afterbegin', logRow(entry));
        if (!rowVisible(box.firstElementChild)) box.firstElementChild.classList.add('filtered');
        while (box.children.length > MAX_LOG_ROWS) box.lastChild.remove();
    });
}

$('loginBtn').onclick = () => signIn({ password: $('pw').value });
$('pw').addEventListener('keydown', e => { if (e.key === 'Enter') signIn({ password: $('pw').value }); });

// ── Actions ──

function act(type, payload = {}, confirmMsg) {
    if (confirmMsg && !confirm(confirmMsg)) return;
    socket.emit('action', type, payload, res => toast(res.msg, res.ok));
}

function needSelected() {
    if (!selected) { toast('Click a player first', false); return false; }
    return true;
}

$('newMatchBtn').onclick   = () => act('newMatch', {}, 'Start a new match? This resets all scores.');
$('newHandBtn').onclick    = () => act('newHand', {}, 'Deal a new hand now?');
$('nextTurnBtn').onclick   = () => act('nextTurn', {}, 'Skip to the next turn and clear any draw stack?');
$('refreshAllBtn').onclick = () => act('refresh', { name: '*' }, "Reload every player's page?");
$('msgBtn').onclick        = () => { act('broadcast', { text: $('msgText').value }); $('msgText').value = ''; };

$('hostBtn').onclick    = () => needSelected() && act('setHost', { name: selected });
$('refreshBtn').onclick = () => needSelected() && act('refresh', { name: selected });
$('bootBtn').onclick    = () => needSelected() && act('boot', { name: selected }, `Boot ${selected}?`);
$('drawBtn').onclick    = () => needSelected() && act('draw', { name: selected, count: $('drawCount').value });
$('giveBtn').onclick    = () => needSelected() && act('giveCard', { name: selected, cardId: $('cardSel').value });

$('cardsToggle').onclick = () => {
    const show = !(lastState && lastState.cardsVisible);
    act('setCardsVisible', { visible: show },
        show ? "Show everyone's cards? The players will see a message in the game log." : null);
};

$('copyState').onclick = () => {
    navigator.clipboard.writeText(JSON.stringify(lastState, null, 2))
        .then(() => toast('State copied to clipboard', true));
};

// Click a player row to select them; click a card in their hand to remove it
document.addEventListener('click', e => {
    const row = e.target.closest('.row');
    if (!row) return;
    selected = row.dataset.name;
    $('selName').textContent = selected;
    document.querySelectorAll('.row').forEach(r => r.classList.toggle('selected', r.dataset.name === selected));

    const cardEl = e.target.closest('.chip[data-card]');
    if (cardEl) {
        act('removeCard', { name: selected, cardId: cardEl.dataset.card },
            `Remove this card from ${selected}'s hand? It goes back into the draw pile.`);
    }
});

function toast(msg, good) {
    const t = $('toast');
    t.textContent = msg;
    t.className = (good ? 'good' : 'bad') + ' show';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 3500);
}

// ── Rendering ──

// Fill the "give card" dropdown from the server's card list so the logic isn't duplicated here
function buildCatalog(cards) {
    const sel = $('cardSel');
    sel.innerHTML = '';
    const names = ['Red', 'Yellow', 'Green', 'Blue'];
    for (let row = 0; row < 8; row++) {
        const group = document.createElement('optgroup');
        group.label = `${names[row % 4]} · ${row < 4 ? 'set 1 (+ wild)' : 'set 2 (+ draw 4)'}`;
        cards.slice(row * 14, row * 14 + 14).forEach(c => {
            const opt = document.createElement('option');
            opt.value = c.ID;
            opt.textContent = c.Color === 'black'
                ? (c.Type === 'draw4' ? 'Wild Draw 4' : 'Wild') + ` (#${c.ID})`
                : `${c.Color} ${c.Type} (#${c.ID})`;
            group.appendChild(opt);
        });
        sel.appendChild(group);
    }
}

function chip(c, removable) {
    const label = SYMBOLS[c.Type] ?? c.Type;
    const fg = c.Color === 'yellow' ? '#000' : '#fff';
    const tip = `${c.Color} ${c.Type} (#${c.ID})${removable ? ' (click to remove)' : ''}`;
    return `<span class="chip${removable ? ' removable' : ''}"${removable ? ` data-card="${c.ID}"` : ''} style="background:${COLORS[c.Color]};color:${fg}" title="${esc(tip)}">${esc(label)}</span>`;
}

function render(state) {
    lastState = state;
    const sig = JSON.stringify(state);
    if (sig === lastSig) return;
    lastSig = sig;
    syncOptions(state.options);
    $('cardsToggle').textContent = state.cardsVisible ? 'Hide all cards' : 'Show all cards';
    $('handsHint').textContent = state.cardsVisible ? '(click a card to remove it)' : '';
    $('cardsNote').textContent = state.cardsVisible
        ? 'Everyone can see in the game log that the admin is viewing cards.'
        : 'Cards are hidden so you can play fairly. Showing them is announced in the game log.';
    addLogPlayers([...state.players.map(p => p.name), ...state.waiting.map(w => w.name)]);
    renderGame(state);
    renderPlayers(state);
}

function renderGame(s) {
    const g = s.game;
    const enabled = Object.keys(s.options).filter(k => s.options[k]);
    const rows = [
        ['Host', esc(s.hostName || '—')],
        ['Turn', esc(g.currentPlayer || '—')],
        ['Top card', g.topCard ? chip(g.topCard) : '—'],
        ['Active color / type', `${esc(g.currentColor || '—')} / ${esc(g.currentType ?? '—')}`],
        ['Direction', g.playDirection === 1 ? 'clockwise (+1)' : 'counter-clockwise (−1)'],
        ['Draw queue', g.cardsToDraw ? `+${g.cardsToDraw} (${esc(g.stackType)})` : 'none'],
        ['Required play', g.requiredPlay.length ? esc(g.requiredPlay.join(', ')) : 'none'],
        ['Draw / discard pile', `${g.deckCount} / ${g.discardCount}`],
        ['Hands played', g.handsPlayed],
        ['Hand status', g.gameIsOver ? 'over' : (g.hasMatch ? 'in progress' : 'not started')],
        ['Pending skip target', esc(g.pendingSkipTarget || '—')],
        ['Pending win', esc(g.pendingWinner || '—')],
        ['Options on', enabled.length ? esc(enabled.join(', ')) : 'none'],
    ];
    $('game').innerHTML = rows.map(([k, v]) => `<div><span class="muted">${k}</span><br>${v}</div>`).join('');
}

function renderPlayers(s) {
    const byColorThenType = (a, b) => a.Color.localeCompare(b.Color) || String(a.Type).localeCompare(String(b.Type));

    $('players').innerHTML = s.players.length ? s.players.map(p => `
        <div class="row${p.name === selected ? ' selected' : ''}" data-name="${esc(p.name)}">
            <div class="head">
                <b>${esc(p.name)}</b>
                ${p.isHost ? '<span class="tag">👑 host</span>' : ''}
                ${p.isCurrent ? '<span class="tag turn">▶ turn</span>' : ''}
                ${p.connected ? '' : '<span class="tag off">offline</span>'}
                ${p.calledUno ? '<span class="tag">Quno called</span>' : ''}
                ${p.waitingForColor ? '<span class="tag">choosing color</span>' : ''}
                <span class="muted">seat ${p.seat} · ${p.points} pts · ${p.handsWon} hands won · ${p.handCount} cards</span>
            </div>
            <div class="hand">${(p.hand ? p.hand.slice().sort(byColorThenType).map(c => chip(c, true)) : Array(p.handCount).fill('<span class="chip back" title="Hidden">?</span>')).join('') || '<span class="muted">empty hand</span>'}</div>
        </div>`).join('')
        : '<p class="muted">No match in progress.</p>';

    $('waiting').innerHTML = s.waiting.length ? s.waiting.map(w => `
        <div class="row${w.name === selected ? ' selected' : ''}" data-name="${esc(w.name)}">
            <b>${esc(w.name)}</b> ${w.isHost ? '<span class="tag">👑 host</span>' : ''}
        </div>`).join('')
        : '<p class="muted">Nobody.</p>';
}

// ── Game options ──

const OPTION_LABELS = {
    playWildDraw4: 'Play Wild Draw 4 any time',
    stackDraw2: 'Stack Draw 2s', skipDraw2: 'Skip Draw 2s', reverseDraw2: 'Reverse Draw 2s',
    skipSkip: 'Skip a Skip',
    stackDraw4: 'Stack Draw 4s', skipDraw4: 'Skip Draw 4s', reverseDraw4: 'Reverse Draw 4s',
    drawUntilPlay: 'Keep drawing until you can play',
};

$('opts').innerHTML = Object.entries(OPTION_LABELS).map(([key, label]) =>
    `<label><input type="checkbox" value="${key}">${label}</label>`).join('');

let lastOptionsSig = '';
// Only overwrite the checkboxes when the server's options actually changed, so
// edits you're in the middle of making aren't wiped by the refresh
function syncOptions(options) {
    const sig = JSON.stringify(options);
    if (sig === lastOptionsSig) return;
    lastOptionsSig = sig;
    document.querySelectorAll('#opts input').forEach(cb => { cb.checked = !!options[cb.value]; });
}

$('optsBtn').onclick = () => act('setOptions', {
    options: Array.from(document.querySelectorAll('#opts input:checked')).map(cb => cb.value),
});

// ── Scores ──

const scorePayload = mode => ({ name: selected, field: $('scoreField').value, mode, value: $('scoreVal').value });
$('scoreSetBtn').onclick = () => needSelected() && act('adjustScore', scorePayload('set'));
$('scoreAddBtn').onclick = () => needSelected() && act('adjustScore', scorePayload('add'));

// ── Event log (newest first) ──

const MAX_LOG_ROWS = 300;

const LOG_TYPES = ['play', 'draw', 'quno', 'room'];
const PILL = { red: '#e8342a', yellow: '#FFAA01', green: '#3a9e3a', blue: '#4545ff', black: '#8a8780' };

function cardLabel(color, type) {
    const t = { draw2: 'draw 2', draw4: 'draw 4' }[type] ?? type;
    return color === 'black' ? String(t) : color + ' ' + t;
}
const partText = p => typeof p === 'string' ? p : (p.card ? cardLabel(p.card.color, p.card.type) : String(p.color));
function partHtml(p) {
    if (typeof p === 'string') return esc(p);
    const color = p.card ? p.card.color : p.color;
    return PILL[color] ? `<span class="a-pill" style="--pill:${PILL[color]}">${esc(partText(p))}</span>` : esc(partText(p));
}

function logRow(entry) {
    const d = new Date(entry.t);
    const time = d.toLocaleTimeString([], { hour12: false });
    const tip = esc(d.toLocaleString());
    if (entry.type === 'divider') {
        return `<div class="ev-div ${entry.level === 'match' ? 'match' : 'hand'}" title="${tip}">${esc(entry.parts.join(''))}</div>`;
    }
    const cat = LOG_TYPES.includes(entry.type) ? entry.type : 'room';
    const isAdmin = entry.parts.map(partText).join('').startsWith('[admin]');
    return `<div class="ev ${cat}${isAdmin ? ' admin' : ''}" data-cat="${cat}" data-affects="${esc(JSON.stringify(entry.affects || []))}" title="${tip}"><span class="time">${time}</span><span class="tx">${entry.parts.map(partHtml).join('')}</span></div>`;
}

// ── Log filters ──
// A dropdown of checkboxes with a "Select all" row. Anything not unchecked counts as selected,
// so new items (such as a player who joins later) start out selected.
function createMultiSelect(root, label, onChange) {
    const deselected = new Set();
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
            d.className = 'ms-dot';
            d.style.setProperty('--dot', dot);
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
            sync();
            onChange();
        });

        itemCbs = items.map(item => {
            const cb = makeRow(item.text, '', item.dot);
            cb.checked = !deselected.has(item.value);
            cb.addEventListener('change', () => {
                if (cb.checked) deselected.delete(item.value); else deselected.add(item.value);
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

// A row shows if its type is selected and, unless everything in the Players list is selected,
// it concerns a selected player (or concerns no one in particular and "No specific player"
// is selected). Dividers between hands are always shown.
function rowVisible(el) {
    if (el.classList.contains('ev-div')) return true;
    if (!typeFilter.isSelected(el.dataset.cat)) return false;
    if (playerFilter.allSelected()) return true;
    const affects = JSON.parse(el.dataset.affects || '[]');
    if (affects.length === 0) return playerFilter.isSelected(NO_PLAYER);
    return affects.some(name => playerFilter.isSelected(name));
}

function applyLogFilters() {
    Array.from($('eventLog').children).forEach(el => el.classList.toggle('filtered', !rowVisible(el)));
}

const typeFilter = createMultiSelect($('filterTypes'), 'Types', applyLogFilters);
typeFilter.setItems(LOG_TYPES.map(t => ({
    value: t,
    text: t === 'room' ? 'Table & room' : t[0].toUpperCase() + t.slice(1),
    dot: { play: '#1D9E75', draw: '#BA7517', quno: '#7F77DD', room: '#888780' }[t],
})));

// The player list grows as names show up in the game state or the log; "No specific player"
// covers entries that aren't about anyone (a Symbol, so it can't clash with a name)
const NO_PLAYER = Symbol('no specific player');
const playerFilter = createMultiSelect($('filterPlayers'), 'Players', applyLogFilters);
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

// ── Start: reuse the session token for this browser tab so a reload doesn't ask again ──

try {
    sessionStorage.removeItem('qunoAdminPw'); // clear the old plaintext password if this tab has one
    const saved = sessionStorage.getItem('qunoAdminToken');
    if (saved) signIn({ token: saved });
} catch (e) {}