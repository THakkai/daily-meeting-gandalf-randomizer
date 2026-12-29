// ── State ──────────────────────────────────────────────────────────────────
const STORAGE_KEY_P = 'lotr_daily_participants_v2';
const STORAGE_KEY_L = 'lotr_daily_log';
const MAX_LOG_ENTRIES = 100;
const mySessionId = Math.random().toString(36).substr(2, 9);

const DEFAULT_PARTICIPANTS = [
  {name:'Arthur',  active:true},
  {name:'Nicolas', active:true},
  {name:'Philippe',active:true},
  {name:'Pierre',  active:true},
  {name:'Rachid',  active:true},
  {name:'Valentin',active:true},
];

let participants = JSON.parse(localStorage.getItem(STORAGE_KEY_P) || 'null') || DEFAULT_PARTICIPANTS.map(p=>({...p}));
let log = []; // Will be loaded from Firebase
let pendingConfirmation = null; // Stores the name waiting for confirmation
let firebaseInitialized = false;
let lastDrawTimestamp = null; // Track the timestamp of the last draw we processed
let isUpdatingFromFirebase = false; // Flag to prevent circular updates

// ── Rate Limiting (Anti-bot protection) ────────────────────────────────────
const RATE_LIMITS = {
  Draw: 5000,        // 5 seconds between draws
  Confirm: 2000,     // 2 seconds between confirmations
  ClearLog: 10000,  // 10 seconds between log clears
};

const rateLimitState = {
  lastDrawTime: 0,
  lastConfirmTime: 0,
  lastClearLogTime: 0,
};

function canPerformAction(actionType) {
  const now = Date.now();
  const lastTime = rateLimitState[`last${actionType}Time`] ?? 0;
  const cooldown = RATE_LIMITS[actionType];

  return (now - lastTime) >= cooldown;
}

function updateActionTime(actionType) {
  rateLimitState[`last${actionType}Time`] = Date.now();
}

function getRemainingCooldown(actionType) {
  const now = Date.now();
  const lastTime = rateLimitState[`last${actionType}Time`] ?? 0; // ← 0 par défaut si undefined
  const cooldown = RATE_LIMITS[actionType];
  const remaining = cooldown - (now - lastTime);

  return Math.max(0, Math.ceil(remaining / 1000));
}

// ── Persistence ────────────────────────────────────────────────────────────
function save() {
  // Save participants to localStorage for offline access
  localStorage.setItem(STORAGE_KEY_P, JSON.stringify(participants));

  // Also save to Firebase if initialized
  if (firebaseInitialized && !isUpdatingFromFirebase) {
    saveParticipantsToFirebase(participants);
  }
  // Logs are now saved to Firebase, not localStorage
}

// ── Tabs ───────────────────────────────────────────────────────────────────
function switchTab(name) {
  document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.getElementById('panel-' + name).classList.add('active');
  event.currentTarget.classList.add('active');
}

// ── Date formatting ────────────────────────────────────────────────────────
const DAYS_FR   = ['dimanche','lundi','mardi','mercredi','jeudi','vendredi','samedi'];
const MONTHS_FR = ['janvier','février','mars','avril','mai','juin','juillet','août','septembre','octobre','novembre','décembre'];

function formatDate(d) {
  return `${DAYS_FR[d.getDay()]} ${d.getDate()} ${MONTHS_FR[d.getMonth()]} ${d.getFullYear()}`;
}
function formatTime(d) {
  const h = String(d.getHours()).padStart(2,'0');
  const m = String(d.getMinutes()).padStart(2,'0');
  return `${h}:${m}`;
}

// ── Names ──────────────────────────────────────────────────────────────────
// Deux noms qui ne diffèrent que par la casse désignent la même personne
function normalizeName(name) {
  return String(name ?? '').trim().toLocaleLowerCase('fr');
}
function sameName(a, b) {
  return normalizeName(a) === normalizeName(b);
}

// Les noms viennent de la base partagée : à échapper avant toute insertion en HTML
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
}

// ── Statistics ─────────────────────────────────────────────────────────────
function getDrawPercentage(name) {
  if (log.length === 0) return 0;
  const count = log.filter(entry => sameName(entry.name, name)).length;
  return Math.round((count / log.length) * 100);
}

// ── Result display reset ───────────────────────────────────────────────────
function resetResultDisplay() {
  const nameEl = document.getElementById('resultName');
  const subEl = document.getElementById('resultSub');
  const confirmBtn = document.getElementById('btnConfirm');

  nameEl.classList.remove('revealed', 'flash');
  subEl.classList.remove('revealed');
  nameEl.textContent = '???';
  subEl.textContent = 'Que Gandalf guide votre chemin';
  if (confirmBtn) confirmBtn.style.display = 'none';
  pendingConfirmation = null;
  lastDrawTimestamp = null;
  if (currentDraw) {
    currentDraw.cancelled = true; // l'animation se termine, sans proposer de confirmation
    if (document.hidden) currentDraw.controller.abort(); // onglet en arrière-plan : ne pas la rejouer au retour
  }
}

// ── Draw ───────────────────────────────────────────────────────────────────
const QUOTES = [
  'Portez ce fardeau avec honneur.',
  'Vous avez été choisi par le destin.',
  'Même les plus petits peuvent changer le cours des choses.',
  'Tous nous devons choisir : le bien ou le mal.',
  'Le courage n\'est pas l\'absence de peur.',
  'L\'heure n\'est pas au doute — parlez !',
  'Que votre présentation soit digne de la Communauté.'
];

// Fait passer son tour à un membre : il est désactivé dans l'onglet Membres, où l'on
// peut le réactiver à la main. `resting` le distingue d'un membre désactivé à la main,
// qui, lui, ne revient jamais tout seul.
function letRest(name) {
  const others = participants.filter(p => !sameName(p.name, name));
  if (!others.some(p => p.active)) wakeUp(others); // plus personne à tirer : nouveau tour
  if (!others.some(p => p.active)) return;         // seul membre disponible : il reste
  participants.filter(p => sameName(p.name, name)).forEach(p => {
    p.active = false;
    p.resting = true;
  });
}

function wakeUp(members) {
  members.filter(p => p.resting).forEach(p => {
    p.active = true;
    delete p.resting;
  });
}

function drawParticipant() {
  if (!canPerformAction('Draw')) {
    const remaining = getRemainingCooldown('Draw');
    alert(`Veuillez patienter ${remaining} seconde${remaining > 1 ? 's' : ''} avant de relancer le tirage.\n\nCette limite protège contre les abus.`);
    return;
  }

  const pool = participants.filter(p => p.active);
  if (pool.length === 0) {
    document.getElementById('warningText').style.display = 'block';
    return;
  }
  document.getElementById('warningText').style.display = 'none';
  updateActionTime('Draw');

  const chosen = pool[Math.floor(Math.random() * pool.length)].name;
  const quote  = QUOTES[Math.floor(Math.random() * QUOTES.length)];

  if (firebaseInitialized) {
    saveCurrentDraw(chosen, quote, mySessionId);
  }

  const btn = document.getElementById('btnDraw');
  btn.disabled = true;
  playDraw(chosen, quote, true).then(shown => {
    if (!shown) return;
    letRest(chosen); // après l'animation, pour ne pas dévoiler le résultat
    save();
    renderParticipants();
  }).finally(() => { btn.disabled = false; });
}

// Affichage de l'animation, propre à chaque navigateur : 'plein' (écran) ou 'cadre'
const STORAGE_KEY_VIEW = 'lotr_daily_vue_animation';
let drawView = localStorage.getItem(STORAGE_KEY_VIEW) === 'plein' ? 'plein' : 'cadre';

function renderDrawView() {
  document.getElementById('btnView').textContent =
    drawView === 'cadre' ? '▣ Animation dans le cadre' : '⛶ Animation en plein écran';
}

function toggleDrawView() {
  drawView = drawView === 'cadre' ? 'plein' : 'cadre';
  localStorage.setItem(STORAGE_KEY_VIEW, drawView);
  renderDrawView();
}

// Joue l'animation de l'Oracle, puis affiche le résultat.
// Un nouveau tirage ferme l'animation en cours. Si le tirage a été confirmé ou
// annulé pendant l'animation, son résultat n'est plus proposé à la confirmation.
let currentDraw = null;

async function playDraw(chosen, quote, sound) {
  if (currentDraw) currentDraw.controller.abort();
  const draw = currentDraw = { controller: new AbortController(), cancelled: false };

  const nameEl = document.getElementById('resultName');
  const subEl = document.getElementById('resultSub');
  nameEl.classList.remove('revealed','flash');
  subEl.classList.remove('revealed');
  nameEl.textContent = '';
  subEl.textContent = '';
  document.getElementById('btnConfirm').style.display = 'none';
  pendingConfirmation = null;

  const names = participants.filter(p => p.active).map(p => p.name);
  if (!names.includes(chosen)) names.push(chosen); // liste pas encore synchronisée

  const area = document.getElementById('resultArea');
  const target = drawView === 'cadre' ? area : null;
  area.classList.toggle('playing', target !== null);

  try {
    await OracleTirage.play({ names, winner: chosen, sound, target, signal: draw.controller.signal });
  } catch (error) {
    console.error('Animation du tirage impossible :', error);
  }

  if (currentDraw !== draw) return false;
  area.classList.remove('playing');
  currentDraw = null;
  if (draw.cancelled) return false;
  displayDrawResult(chosen, quote);
  return true;
}

// Helper function to display draw result
function displayDrawResult(chosen, quote) {
  const nameEl = document.getElementById('resultName');
  const subEl = document.getElementById('resultSub');
  const confirmBtn = document.getElementById('btnConfirm');

  nameEl.textContent = chosen;
  nameEl.classList.add('revealed','flash');
  subEl.textContent = quote;
  subEl.classList.add('revealed');

  pendingConfirmation = chosen;
  confirmBtn.style.display = 'block';
}

// ── Confirmation ───────────────────────────────────────────────────────────
async function confirmSpeech() {
  if (!pendingConfirmation) return;

  // Rate limiting check
  if (!canPerformAction('Confirm')) {
    const remaining = getRemainingCooldown('Confirm');
    alert(`Veuillez patienter ${remaining} seconde${remaining > 1 ? 's' : ''} avant de confirmer à nouveau.\n\nCette limite protège contre les abus.`);
    return;
  }

  // Update rate limit timestamp
  updateActionTime('Confirm');

  const now = new Date();
  const newEntry = { name: pendingConfirmation, date: formatDate(now), time: formatTime(now) };

  // Add to local log array first for immediate UI update
  log.unshift(newEntry);

  // Ceux qui passaient leur tour reviennent, la personne confirmée passe le sien
  wakeUp(participants);
  letRest(pendingConfirmation);

  // Limit log to 10 entries
  //if (log.length > MAX_LOG_ENTRIES) {
  //  log = log.slice(0, MAX_LOG_ENTRIES);
  //}

  save();
  renderLog();
  renderParticipants();

  // Les deux écritures partent tout de suite, avant celles d'un éventuel tirage suivant,
  // et l'affichage est remis à zéro sans les attendre : pas de double confirmation
  const writes = firebaseInitialized ? [saveLogToFirebase(newEntry), clearCurrentDraw()] : [];
  resetResultDisplay();
  await Promise.all(writes);
}

// ── Participants ───────────────────────────────────────────────────────────
function renderParticipants() {
  const grid = document.getElementById('participantsGrid');
  const activeCount = participants.filter(p => p.active).length;
  const restingNames = participants.filter(p => p.resting && !p.active).map(p => p.name);
  const resting = restingNames.length ? ` · au repos : ${restingNames.join(', ')}` : '';

  document.getElementById('countLabel').textContent = participants.length;
  document.getElementById('activeCountLabel').textContent =
    participants.length ? `— ${activeCount} dans le tirage${resting}` : '';

  grid.innerHTML = participants.map((p, i) => {
    const percentage = getDrawPercentage(p.name);
    const statsText = log.length > 0 ? ` (${percentage}%)` : '';

    return `
      <div class="participant-chip ${p.active ? 'is-active' : 'is-inactive'}"
           onclick="toggleParticipant(${i})" title="${p.active ? 'Exclure du tirage' : p.resting ? 'Passe son tour — cliquer pour le remettre dans le tirage' : 'Inclure dans le tirage'}">
        <span class="chip-name">${escapeHtml(p.name)}${statsText}</span>
        <button class="chip-toggle" onclick="event.stopPropagation(); toggleParticipant(${i})"
                title="${p.active ? 'Désactiver' : 'Activer'}">
          ${p.active ? '🕯' : p.resting ? '💤' : '💀'}
        </button>
        <button class="chip-delete" onclick="event.stopPropagation(); removeParticipant(${i})"
                title="Retirer définitivement ${escapeHtml(p.name)}">×</button>
      </div>
    `;
  }).join('');
}

function toggleParticipant(i) {
  participants[i].active = !participants[i].active;
  delete participants[i].resting; // choix manuel
  save();
  renderParticipants();
}

function addParticipant() {
  const input = document.getElementById('newNameInput');
  const name  = input.value.trim();
  if (!name) return;
  const existing = participants.find(p => sameName(p.name, name));
  if (existing) {
    alert(`${existing.name} fait déjà partie de la Communauté.`);
    input.value = '';
    return;
  }
  participants.push({ name, active: true });
  input.value = '';
  save();
  renderParticipants();
}

function removeParticipant(i) {
  participants.splice(i, 1);
  save();
  renderParticipants();
}

// ── Log ────────────────────────────────────────────────────────────────────
function renderLog() {
  const list = document.getElementById('logList');
  if (log.length === 0) {
    list.innerHTML = '<div class="empty-log">Aucun tirage n\'a encore eu lieu.<br><em>Que l\'aventure commence…</em></div>';
    return;
  }


  list.innerHTML = log.map((entry, i) => {
    const percentage = getDrawPercentage(entry.name);
    return `
      <div class="log-entry">
        <span class="log-index">${log.length - i}</span>
        <span class="log-name">⚔ ${escapeHtml(entry.name)} <span class="log-stats">${percentage}%</span></span>
        <span class="log-datetime">
          <span class="log-date">${escapeHtml(entry.date)}</span>
          <span class="log-time">${escapeHtml(entry.time)}</span>
        </span>
      </div>
    `;
  }).join('');
}

function clearLog() {
  // Rate limiting check
  if (!canPerformAction('ClearLog')) {
    const remaining = getRemainingCooldown('ClearLog');
    alert(`Veuillez patienter ${remaining} seconde${remaining > 1 ? 's' : ''} avant d'effacer à nouveau le parchemin.\n\nCette limite protège contre les abus.`);
    return;
  }

  if (!confirm('Effacer tout le parchemin des désignés ?')) return;

  // Update rate limit timestamp
  updateActionTime('ClearLog');

  log = [];
  save();
  renderLog();
  renderParticipants(); // Update percentages

  // Clear from Firebase
  if (firebaseInitialized) {
    clearLogsFromFirebase();
  }
}

// ── Init ─────────────────────────────────────────────────────────────────
let drawExpiryTimeout = null;
const DRAW_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes

async function initApp() {
  firebaseInitialized = initFirebase();

  if (firebaseInitialized) {
    const firebaseParticipants = await loadParticipantsFromFirebase();
    if (firebaseParticipants.length > 0) {
      participants = firebaseParticipants;
    } else {
      await saveParticipantsToFirebase(participants);
    }

    subscribeToParticipants((updatedParticipants) => {
      if (JSON.stringify(updatedParticipants) !== JSON.stringify(participants)) {
        isUpdatingFromFirebase = true;
        participants = updatedParticipants;
        localStorage.setItem(STORAGE_KEY_P, JSON.stringify(participants));
        renderParticipants();
        isUpdatingFromFirebase = false;
      }
    });

    log = await loadLogsFromFirebase();

    subscribeToLogs((updatedLogs) => {
      log = updatedLogs;
      renderLog();
      renderParticipants();
    });

    // ✅ UN SEUL subscribeToCurrentDraw, avec la logique de timeout intégrée
    let isFirstDrawState = true;
    subscribeToCurrentDraw((drawState) => {
      if (drawExpiryTimeout) {
        clearTimeout(drawExpiryTimeout);
        drawExpiryTimeout = null;
      }

      if (drawState && drawState.timestamp) {
        const drawTimestamp = drawState.timestamp?.toMillis
          ? drawState.timestamp.toMillis()
          : drawState.timestamp;

        if (lastDrawTimestamp === null || drawTimestamp !== lastDrawTimestamp) {
          lastDrawTimestamp = drawTimestamp;
          if (drawState.sessionId !== mySessionId) {
            if (isFirstDrawState) {
              // Tirage antérieur à l'ouverture de la page : résultat sans animation
              displayDrawResult(drawState.name, drawState.quote);
            } else {
              // Sans son : le navigateur le bloque sans clic de l'utilisateur
              playDraw(drawState.name, drawState.quote, false);
            }
          }
        }

        const elapsed = Date.now() - drawTimestamp;
        const remaining = DRAW_EXPIRY_MS - elapsed;

        if (remaining <= 0) {
          clearCurrentDraw();
        } else {
          drawExpiryTimeout = setTimeout(async () => {
            console.log('Draw expired after 10 minutes — auto-clearing');
            await clearCurrentDraw();
          }, remaining);
        }

      } else if (drawState === null) {
        resetResultDisplay();
      }
      isFirstDrawState = false;
    });

  } else {
    console.warn('Firebase not initialized. Using empty log.');
  }

  // Render initial UI
  renderDrawView();
  renderParticipants();
  renderLog();
}

// Start the application
initApp();
