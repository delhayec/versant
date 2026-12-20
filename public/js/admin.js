const API_BASE = '/api';
// Authentification (L43, L51) : session d'un compte super-admin ou admin de
// ligue (jeton Bearer), ou mot de passe admin de secours, gardé pour la seule
// session du navigateur (droits de super-admin).
let adminAuth = null; // { token, me } ou { password }
const RESCUE_KEY = 'versant_admin_password'; // sessionStorage, base64
// Édition gérée (L51) : ?ligue=…&edition=… dans l'adresse, sinon l'édition en
// cours de la ligue du compte ; accès de secours sans paramètre : versant/2026.
let managed = { leagueId: null, editionId: null };
let allActivities = [];
let athletesCache = {}; // id -> athlète, pour résoudre les noms

// ============================================
// UTILITAIRES
// ============================================
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

/**
 * Confirmation en clair avant une modification importante : une fiche posée
 * au-dessus de la page (css/da/admin.css), plus lisible qu'une fenêtre du
 * navigateur pour un admin de ligue qui découvre le site.
 * { title, body: [phrases], warn, ok, danger } → Promise<boolean>.
 * Échap, clic à côté ou « Annuler » : false.
 */
function askConfirm({ title, body = [], warn = '', ok = 'Confirmer', danger = false }) {
  return new Promise(resolve => {
    const prev = document.activeElement;
    const wrap = document.createElement('div');
    wrap.className = 'da-confirm';
    wrap.innerHTML = `
      <div class="da-confirm__card${danger ? ' is-danger' : ''}" role="alertdialog" aria-modal="true" aria-labelledby="daConfirmTitle">
        <h2 class="da-confirm__title" id="daConfirmTitle">${escapeHtml(title)}</h2>
        <div class="da-confirm__body">${body.filter(Boolean).map(t => `<p>${escapeHtml(t)}</p>`).join('')}</div>
        ${warn ? `<p class="da-confirm__warn">${escapeHtml(warn)}</p>` : ''}
        <div class="da-confirm__actions">
          <button type="button" class="is-cancel">Annuler</button>
          <button type="button" class="is-ok">${escapeHtml(ok)}</button>
        </div>
      </div>`;
    const done = (value) => {
      document.removeEventListener('keydown', onKey, true);
      wrap.remove();
      if (prev && prev.focus) prev.focus();
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); done(false); }
      if (e.key === 'Tab') {   // le focus reste dans la fiche
        const btns = [...wrap.querySelectorAll('button')];
        const i = btns.indexOf(document.activeElement);
        e.preventDefault();
        btns[(i + (e.shiftKey ? btns.length - 1 : 1)) % btns.length].focus();
      }
    };
    wrap.querySelector('.is-cancel').addEventListener('click', () => done(false));
    wrap.querySelector('.is-ok').addEventListener('click', () => done(true));
    wrap.addEventListener('click', (e) => { if (e.target === wrap) done(false); });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(wrap);
    wrap.querySelector('.is-cancel').focus();
  });
}

function formatDate(value) {
  return value ? new Date(value).toLocaleDateString('fr-FR') : '-';
}

/** Super-admin (compte listé dans SUPER_ADMIN_EMAILS) ou accès de secours. */
function isSuperAdmin() {
  return !!adminAuth?.password || adminAuth?.me?.roles?.superAdmin === true;
}

/** Chemin d'une route de l'édition gérée (/api/leagues/:ligue/editions/:édition/…). */
function ed(path) {
  return `/leagues/${encodeURIComponent(managed.leagueId)}/editions/${encodeURIComponent(managed.editionId)}${path}`;
}

/**
 * fetch vers l'API avec la session super-admin (ou le mot de passe de
 * secours). Un 401 signifie que l'accès n'est plus valide : on renvoie vers
 * l'écran de connexion.
 */
async function adminFetch(path, options = {}) {
  const auth = adminAuth?.token
    ? { Authorization: `Bearer ${adminAuth.token}` }
    : { 'X-Admin-Password': adminAuth?.password ?? '' };
  const headers = { ...auth, ...(options.headers || {}) };
  if (options.body && typeof options.body !== 'string') {
    headers['Content-Type'] = 'application/json';
    options = { ...options, body: JSON.stringify(options.body) };
  }
  const response = await fetch(`${API_BASE}${path}`, { ...options, headers });
  if (response.status === 401) {
    logout();
    throw new Error('Session admin expirée, reconnectez-vous');
  }
  return response;
}

/** Comme adminFetch, mais renvoie le JSON et lève l'erreur renvoyée par le serveur. */
async function adminJson(path, options) {
  const response = await adminFetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Erreur ${response.status}`);
  return data;
}

async function downloadFrom(path, filename) {
  const response = await adminFetch(path);
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || 'Erreur téléchargement');
  }
  const blob = await response.blob();
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  window.URL.revokeObjectURL(url);
}

function addLog(message) {
  const container = document.getElementById('logsContainer');
  if (container.dataset.empty !== 'false') {
    container.innerHTML = '';
    container.dataset.empty = 'false';
  }
  const time = new Date().toLocaleTimeString('fr-FR');
  const entry = document.createElement('div');
  entry.innerHTML = `<span class="muted">[${time}]</span> ${escapeHtml(message)}`;
  container.insertBefore(entry, container.firstChild);
}

// ============================================
// AUTHENTIFICATION
// ============================================
/** Compte connecté et ses rôles (/api/me, L43) ; null si la session n'est pas valide. */
async function fetchMe(token) {
  try {
    const response = await fetch(`${API_BASE}/me`, { headers: { Authorization: `Bearer ${token}` } });
    return response.ok ? await response.json() : null;
  } catch (e) {
    return null;
  }
}

const hasAdminRole = me => me?.roles?.superAdmin === true || me?.roles?.leagueAdmin === true;

/**
 * Édition gérée : celle de l'adresse, sinon celle du compte. Un admin de ligue
 * ne gère que la sienne. Renvoie un message d'erreur, ou null.
 */
function chooseManagedEdition() {
  const params = new URLSearchParams(window.location.search);
  const league = params.get('ligue');
  const edition = params.get('edition');
  const me = adminAuth.me;
  // Ligues administrées (L59) : la sienne, ou une autre reçue par un lien admin
  const administered = me?.adminLeagues || [];
  const adminOf = id => administered.find(l => l.id === id);
  if (league && !isSuperAdmin() && !adminOf(league)) return "Tu n'administres pas cette ligue";
  if (league) {
    // Sans édition dans l'adresse : celle du compte s'il s'agit de sa ligue,
    // sinon aucune (ligue sans édition : seule « Ma ligue » est utilisable)
    managed = { leagueId: league, editionId: edition || (league === me?.league?.id ? me.edition?.editionId : adminOf(league)?.editionId) || null };
  } else if (!isSuperAdmin() && administered.length && !adminOf(me?.league?.id)) {
    managed = { leagueId: administered[0].id, editionId: administered[0].editionId || null };
  } else if (me?.league) {
    // Ligue sans édition : seule la rubrique « Ma ligue » est utilisable
    managed = { leagueId: me.league.id, editionId: me.edition?.editionId || null };
  } else {
    managed = { leagueId: 'versant', editionId: '2026' };
  }
  return null;
}

async function checkAuth() {
  // L'ancienne version gardait le mot de passe admin dans le localStorage : on l'efface
  localStorage.removeItem('versant_admin_password');

  const token = localStorage.getItem('versant_token');
  const me = token ? await fetchMe(token) : null;
  if (hasAdminRole(me)) {
    adminAuth = { token, me };
    return showDashboard();
  }
  const rescue = sessionStorage.getItem(RESCUE_KEY);
  if (rescue) {
    try {
      adminAuth = { password: atob(rescue) };
      return showDashboard();
    } catch (e) {
      sessionStorage.removeItem(RESCUE_KEY);
    }
  }
  showLogin();
}

function showLogin() {
  document.getElementById('loginSection').style.display = 'block';
  document.getElementById('adminDashboard').style.display = 'none';
}

function showDashboard() {
  const refused = chooseManagedEdition();
  if (refused) {
    adminAuth = null;
    showLogin();
    showLoginError(refused);
    return;
  }
  document.getElementById('loginSection').style.display = 'none';
  document.getElementById('adminDashboard').style.display = 'block';

  // Rubriques du super-admin (décision du 21/10) : masquées pour un admin de ligue
  const superAdmin = isSuperAdmin();
  document.querySelectorAll('[data-super-only]').forEach(el => { el.hidden = !superAdmin; });
  const role = superAdmin ? (adminAuth.password ? 'accès de secours' : 'super-admin') : 'admin de la ligue';
  document.getElementById('adminScope').textContent = managed.editionId
    ? `Ligue ${managed.leagueId} · édition ${managed.editionId} · ${role}`
    : `Ligue ${managed.leagueId} · ${role}`;
  document.getElementById('editionSections').hidden = !managed.editionId;
  document.getElementById('editionMissing').hidden = !!managed.editionId;
  document.getElementById('maintenanceEdition').hidden = !managed.editionId;

  const today = new Date();
  const weekAgo = new Date(today - 7 * 24 * 60 * 60 * 1000);
  document.getElementById('syncEndDate').value = today.toISOString().split('T')[0];
  document.getElementById('syncStartDate').value = weekAgo.toISOString().split('T')[0];

  loadLeague();
  if (superAdmin) loadLeagues();
  if (managed.editionId) loadDashboardData();
}

/** Quitte l'administration ; la session de joueur éventuelle est conservée. */
function logout() {
  sessionStorage.removeItem(RESCUE_KEY);
  adminAuth = null;
  showLogin();
}

function showLoginError(message) {
  const errorBox = document.getElementById('loginError');
  errorBox.textContent = message;
  errorBox.style.display = 'block';
}

// Connexion avec un compte : super-admin (SUPER_ADMIN_EMAILS) ou admin de sa ligue
document.getElementById('adminLoginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = document.getElementById('adminEmail').value.trim();
  const password = document.getElementById('adminAccountPassword').value;
  try {
    const response = await fetch(`${API_BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Identifiants incorrects');
    // Même session que la connexion joueur (login.html)
    localStorage.setItem('versant_token', data.token);
    localStorage.setItem('versant_athlete_id', data.athlete.id);
    const me = await fetchMe(data.token);
    if (!hasAdminRole(me)) {
      throw new Error("Ce compte n'a pas les droits d'administration");
    }
    adminAuth = { token: data.token, me };
    document.getElementById('loginError').style.display = 'none';
    showDashboard();
    addLog('Connexion admin réussie');
  } catch (error) {
    showLoginError(error.message);
  }
});

// Accès de secours : mot de passe admin, gardé pour la seule session du navigateur
document.getElementById('adminRescueForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const password = document.getElementById('adminPassword').value;
  try {
    const response = await fetch(`${API_BASE}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    if (!response.ok) throw new Error('Mot de passe incorrect');
    adminAuth = { password };
    // base64 : simple masquage, pas une protection ; effacé à la fermeture du navigateur
    sessionStorage.setItem(RESCUE_KEY, btoa(password));
    document.getElementById('loginError').style.display = 'none';
    showDashboard();
    addLog('Connexion admin (accès de secours)');
  } catch (error) {
    showLoginError(error.message);
  }
});

document.getElementById('logoutBtn').addEventListener('click', (e) => {
  e.preventDefault();
  logout();
});

// ============================================
// CHARGEMENT GLOBAL
// ============================================
async function loadDashboardData() {
  try {
    const [athletesRes, activitiesRes] = await Promise.all([
      // Route admin : elle seule fournit les e-mails
      adminFetch(ed('/admin/athletes')),
      adminFetch(ed('/activities'))
    ]);
    const athletes = await athletesRes.json();
    allActivities = await activitiesRes.json();

    athletesCache = {};
    athletes.forEach(a => { athletesCache[String(a.id)] = a; });

    document.getElementById('statAthletes').textContent = athletes.length;
    document.getElementById('statActivities').textContent = allActivities.length;
    updateExcludedCount();

    renderAthletesList(athletes);
    renderActivitiesList();

    addLog(`${athletes.length} athlètes, ${allActivities.length} activités`);
  } catch (error) {
    console.error('Erreur chargement:', error);
    addLog(`Erreur chargement: ${error.message}`);
  }

  loadSeasonVisualizer();
  loadSeasonPlanning();
  loadFrozenStatus();
  loadJokersData();
  loadBonusesAdmin();
}

function updateExcludedCount() {
  document.getElementById('statExcluded').textContent = allActivities.filter(a => a.excluded).length;
}

// ============================================
// SAISON EN COURS
// ============================================
const RULE_LABELS = {
  standard: 'Standard',
  handicap: 'Handicap',
  no_bonus: 'Sans bonus (D+ pur)',
  pluie_qui_mouille: 'La pluie qui mouille (D+ ×1,5 sous la pluie)'
};

const ROUND_TYPE_LABELS = {
  standard: 'Standard',
  finale: 'Finale',
  no_eliminations: 'Sans élimination'
};

const SEASON_TYPE_TAGS = {
  team: 'équipes',
  double_points: 'points ×2',
  deadline: 'deadline'
};

const STATUS_LABELS = {
  frozen: '<span class="ok">Figé</span>',
  pending_freeze: '<span class="err">Terminé, à figer</span>',
  ongoing: '<span class="warn">En cours</span>',
  upcoming: '<span class="muted">À venir</span>'
};

const ELIM_SOURCE_LABELS = {
  default: 'défaut',
  rule: 'règle spéciale',
  admin: 'config admin',
  finale: 'finale',
  team: 'équipe',
  frozen: ''
};

function renderOptions(labels, current) {
  const entries = Object.entries(labels);
  // Valeur héritée inconnue de la liste (ex: ancien type bonus_round) : on la montre
  if (current && !labels[current]) entries.push([current, current]);
  return entries.map(([value, label]) =>
    `<option value="${value}" ${current === value ? 'selected' : ''}>${escapeHtml(label)}</option>`
  ).join('');
}

function renderWeatherCoverage(coverage) {
  if (!coverage) return '<div class="hint">aucune activité</div>';
  const unusable = coverage.total - coverage.ok;
  const title = `${coverage.noGeo} sans GPS, ${coverage.missing} météo non calculée, ${coverage.error} en erreur`;
  return `<div class="hint ${unusable > 0 ? 'warn' : 'ok'}" title="${title}">
    ${coverage.rainy}/${coverage.ok} sous la pluie${unusable > 0 ? ` · ${unusable} sans météo` : ''}
  </div>`;
}

async function loadSeasonVisualizer() {
  const container = document.getElementById('seasonVisualizerContent');
  container.innerHTML = '<p class="muted">Chargement...</p>';

  try {
    const plan = await adminJson(ed('/admin/season-plan'));

    // Couverture météo : best-effort, sert à vérifier la règle « pluie qui mouille »
    // avant que le round ne soit figé.
    let weatherCoverage = {};
    try {
      const covRes = await adminFetch(ed('/weather-coverage'));
      if (covRes.ok) weatherCoverage = await covRes.json();
    } catch (e) {
      console.warn('Couverture météo indisponible:', e.message);
    }

    container.innerHTML = renderSeasonPlan(plan, weatherCoverage);
  } catch (error) {
    console.error('Erreur visualisateur saison:', error);
    container.innerHTML = `<p class="err">${escapeHtml(error.message)}</p>`;
    addLog(`Erreur visualisateur: ${error.message}`);
  }
}

function renderSeasonPlan(plan, weatherCoverage) {
  const finale = plan.rounds.find(r => r.isFinale);
  const pending = plan.rounds.filter(r => r.status === 'pending_freeze');
  const isTeam = plan.seasonType === 'team';

  let alerts = '';
  if (pending.length) {
    alerts += `<div class="alert">${pending.map(r => 'R' + r.roundNumber).join(', ')} terminé(s) mais pas encore figé(s) — gel auto à 00h15, ou bouton « Figer les rounds terminés ».</div>`;
  }
  if (!isTeam && finale && finale.status !== 'frozen' && finale.activeAtStart !== plan.finalistsCount) {
    alerts += `<div class="alert">Avec la config actuelle, la finale R${finale.roundNumber} se jouerait à ${finale.activeAtStart} au lieu de ${plan.finalistsCount}.</div>`;
  }
  if (!finale) {
    const last = plan.rounds[plan.rounds.length - 1];
    alerts += `<div class="alert">La saison se termine en R${last.roundNumber} faute de joueurs, sans round de finale.</div>`;
  }

  const rows = plan.rounds.map(r => {
    const editable = r.status !== 'frozen';
    const cfg = r.config || {};
    const duration = Math.round((new Date(r.end) - new Date(r.start)) / 86400000);
    const dates = `${formatDate(r.start)} → ${formatDate(r.end)} <span class="hint">(${duration} j)</span>`;
    const rowClass = r.status === 'frozen' ? 'is-frozen' : (r.status === 'ongoing' ? 'is-current' : '');

    const planned = cfg.source === 'deadline';
    let elimCell;
    if (!editable || planned) {
      elimCell = `<span>${r.eliminations}</span>`;
    } else if (isTeam) {
      elimCell = `<span title="Une équipe éliminée par round">${r.eliminations}</span>`;
    } else {
      const placeholder = `${r.eliminations}`;
      elimCell = `<input type="number" id="config-nbElim-${r.roundNumber}" min="0" max="30"
          value="${cfg.nbEliminations ?? ''}" placeholder="${placeholder}" style="width: 64px; text-align: center;"
          title="Vide = ${ELIM_SOURCE_LABELS[r.eliminationSource] || 'défaut'} (${placeholder})">
        <div class="hint">${escapeHtml(ELIM_SOURCE_LABELS[r.eliminationSource] || '')}</div>`;
    }

    const currentType = cfg.type || 'standard';
    const typeCell = planned
      ? `${r.isFinale ? 'Finale' : 'Standard'}<div class="hint">planifié (deadline)</div>`
      : editable
      ? `<select id="config-type-${r.roundNumber}">${renderOptions(ROUND_TYPE_LABELS, currentType)}</select>
         ${r.isFinale && currentType !== 'finale' ? '<div class="hint info">finale (calculée)</div>' : ''}`
      : (r.isFinale ? 'Finale' : 'Standard');

    const currentRule = cfg.specialRule || 'standard';
    const ruleCell = editable
      ? `<select id="config-rule-${r.roundNumber}">${renderOptions(RULE_LABELS, currentRule)}</select>`
      : escapeHtml(RULE_LABELS[r.specialRule] || r.specialRule || '—');
    const weather = currentRule === 'pluie_qui_mouille' || r.specialRule === 'pluie_qui_mouille'
      ? renderWeatherCoverage(weatherCoverage[String(r.roundNumber)])
      : '';

    const actions = editable
      ? `<button class="btn btn-primary btn-sm" onclick="saveRoundConfigFromUI(${r.roundNumber})" title="Enregistrer">Enregistrer</button>
         ${r.config ? `<button class="btn btn-danger btn-sm" onclick="deleteRoundConfigFromUI(${r.roundNumber})" title="Revenir au comportement par défaut">✕</button>` : ''}`
      : '<span class="hint">verrouillé</span>';

    return `
      <tr class="${rowClass}">
        <td><strong>R${r.roundNumber}</strong> <span class="hint">(${r.roundInSeason})</span></td>
        <td style="font-size: 12px;">${dates}</td>
        <td class="center">${STATUS_LABELS[r.status] || '—'}</td>
        <td class="center num">${r.activeAtStart}</td>
        <td class="center">${elimCell}</td>
        <td>${typeCell}</td>
        <td>${ruleCell}${weather}</td>
        <td class="center" style="white-space: nowrap;">${actions}</td>
      </tr>`;
  }).join('');

  return `
    <div class="season-summary">
      <div>Saison <strong>${plan.seasonNumber}</strong>${plan.seasonType !== 'standard' ? ` <span class="tag">${escapeHtml(SEASON_TYPE_TAGS[plan.seasonType] || plan.seasonType)}</span>` : ''}</div>
      <div>Rounds <strong>R${plan.startRound} → R${plan.endRound}</strong></div>
      <div>Joueurs au départ <strong>${plan.totalParticipants}</strong></div>
      ${isTeam ? '' : `<div>Finalistes visés <strong>${plan.finalistsCount}</strong></div>`}
      <div>Élim. par défaut <strong>${plan.eliminationsPerRound}</strong></div>
      ${plan.deadline ? `<div>Deadline <strong>${formatDate(plan.deadline + 'T12:00:00')}</strong></div>` : ''}
    </div>
    ${alerts}
    <table class="admin-table">
      <thead>
        <tr>
          <th>Round</th><th>Dates</th><th class="center">Statut</th><th class="center">Actifs<br>début</th>
          <th class="center">Nb élim</th><th>Type</th><th>Règle spéciale</th><th class="center">Actions</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="hint">Projection minimale : au-delà du R7, si ≥2 joueurs finissent à 0 D+, ils sont tous éliminés.</p>`;
}

async function saveRoundConfigFromUI(roundNumber) {
  const rawElim = document.getElementById(`config-nbElim-${roundNumber}`)?.value ?? '';
  const type = document.getElementById(`config-type-${roundNumber}`)?.value || 'standard';
  const specialRule = document.getElementById(`config-rule-${roundNumber}`)?.value || 'standard';

  const body = { type, specialRule };
  // Round planifié (saison Deadline) : seule la règle spéciale est modifiable
  if (!document.getElementById(`config-type-${roundNumber}`)) delete body.type;
  if (rawElim !== '') {
    const nbElim = parseInt(rawElim, 10);
    if (isNaN(nbElim) || nbElim < 0) {
      alert('Nombre d\'éliminations invalide');
      return;
    }
    body.nbEliminations = nbElim;
  }

  if (!await askConfirm({
    title: `Changer le réglage du round ${roundNumber} ?`,
    body: [`Éliminés : ${body.nbEliminations ?? 'valeur par défaut'}.`, "Les joueurs verront le changement dès l'enregistrement."],
    warn: 'Un round déjà figé ne change pas.',
    ok: 'Enregistrer',
  })) return;
  try {
    await adminJson(ed(`/admin/round-configs/${roundNumber}`), { method: 'POST', body });
    addLog(`Config R${roundNumber} : type=${type}, règle=${specialRule}, élim=${body.nbEliminations ?? 'défaut'}`);
    loadSeasonVisualizer();
  } catch (error) {
    addLog(`Erreur sauvegarde config: ${error.message}`);
    alert('Erreur: ' + error.message);
  }
}

async function deleteRoundConfigFromUI(roundNumber) {
  if (!await askConfirm({
    title: `Revenir au réglage par défaut du round ${roundNumber} ?`,
    body: ["Le type de round, la règle spéciale et le nombre d'éliminés reprennent leurs valeurs par défaut."],
    ok: 'Revenir au défaut',
  })) return;
  try {
    await adminJson(ed(`/admin/round-configs/${roundNumber}`), { method: 'DELETE' });
    addLog(`Config R${roundNumber} supprimée`);
    loadSeasonVisualizer();
  } catch (error) {
    addLog(`Erreur suppression config: ${error.message}`);
  }
}

window.saveRoundConfigFromUI = saveRoundConfigFromUI;
window.deleteRoundConfigFromUI = deleteRoundConfigFromUI;
document.getElementById('refreshSeasonVisualizerBtn').addEventListener('click', loadSeasonVisualizer);

// ============================================
// PLANNING DES SAISONS
// ============================================
const SEASON_STATUS_LABELS = {
  closed: '<span class="muted">Terminée</span>',
  current: '<span class="warn">En cours</span>',
  upcoming: '<span class="info">À venir</span>'
};

function renderDeadlinePlan(rounds) {
  return rounds.map(r => r.isFinale
    ? `<span class="tag">${r.durationDays} j · finale</span>`
    : `<span class="tag">${r.durationDays} j · ${r.nbEliminations} élim</span>`).join(' ');
}

async function loadSeasonPlanning() {
  const container = document.getElementById('seasonPlanningContent');
  try {
    const { seasons, types } = await adminJson(ed('/admin/season-planning'));
    const typeLabel = id => types.find(t => t.id === id)?.name || id;
    const deadlineTypes = new Set(types.filter(t => t.hasDeadline).map(t => t.id));

    container.innerHTML = `
      <table class="admin-table">
        <thead><tr><th>Saison</th><th>Statut</th><th>Type</th><th>Détail</th></tr></thead>
        <tbody>${seasons.map(s => {
          const editable = !s.hasFrozenRounds && s.status !== 'closed';
          // La deadline d'une saison Deadline en cours reste ajustable
          const deadlineEditable = editable || (s.status === 'current' && deadlineTypes.has(s.type));
          const typeCell = editable
            ? `<select id="season-type-${s.seasonNumber}" onchange="onSeasonTypeChange(${s.seasonNumber})">
                 ${types.map(t => `<option value="${t.id}" ${t.id === s.type ? 'selected' : ''}>${escapeHtml(t.name)}</option>`).join('')}
               </select>`
            : `${escapeHtml(typeLabel(s.type))}`;

          const showDeadline = deadlineTypes.has(s.type);
          const deadlineInput = deadlineEditable
            ? `<span id="season-deadline-wrap-${s.seasonNumber}" style="${showDeadline ? '' : 'display: none;'}">
                 Fin le <input type="date" id="season-deadline-${s.seasonNumber}" value="${s.deadline || ''}">
               </span>`
            : (s.deadline ? `Fin le ${formatDate(s.deadline + 'T12:00:00')}` : '');
          const saveBtn = editable || deadlineEditable
            ? ` <button class="btn btn-primary btn-sm" onclick="saveSeasonType(${s.seasonNumber})">Enregistrer</button>`
            : '';

          let detail = deadlineInput;
          if (s.preview) {
            detail += `<div class="hint">Aperçu (${seasons.length && s.startRound ? `dès R${s.startRound}, ` : ''}estimé avec tous les joueurs actifs) :<br>${renderDeadlinePlan(s.preview.rounds)}</div>`;
            if (s.preview.warning) detail += `<div class="hint warn">${escapeHtml(s.preview.warning)}</div>`;
          }
          if (s.type === 'double_points') detail += '<span class="hint">Points du challenge principal ×2</span>';

          return `
            <tr class="${s.status === 'closed' ? 'is-frozen' : (s.status === 'current' ? 'is-current' : '')}">
              <td><strong>Saison ${s.seasonNumber}</strong>${s.startRound ? ` <span class="hint">(R${s.startRound})</span>` : ''}</td>
              <td>${SEASON_STATUS_LABELS[s.status] || ''}</td>
              <td>${typeCell}${saveBtn}</td>
              <td>${detail}</td>
            </tr>`;
        }).join('')}</tbody>
      </table>
      <p class="hint">Saison Deadline : rounds de 3 à 7 jours et 1 à 4 éliminations, recalculés après chaque gel pour finir le jour choisi.</p>`;
    container.dataset.deadlineTypes = [...deadlineTypes].join(',');
  } catch (error) {
    container.innerHTML = `<p class="err">${escapeHtml(error.message)}</p>`;
    addLog(`Erreur planning saisons: ${error.message}`);
  }
}

function onSeasonTypeChange(seasonNumber) {
  const type = document.getElementById(`season-type-${seasonNumber}`).value;
  const deadlineTypes = (document.getElementById('seasonPlanningContent').dataset.deadlineTypes || '').split(',');
  const wrap = document.getElementById(`season-deadline-wrap-${seasonNumber}`);
  if (wrap) wrap.style.display = deadlineTypes.includes(type) ? '' : 'none';
}

async function saveSeasonType(seasonNumber) {
  const select = document.getElementById(`season-type-${seasonNumber}`);
  const deadlineInput = document.getElementById(`season-deadline-${seasonNumber}`);
  const deadlineTypes = (document.getElementById('seasonPlanningContent').dataset.deadlineTypes || '').split(',');
  // Saison en cours non modifiable : seul le champ deadline est présent
  const type = select ? select.value : 'deadline';
  const label = select ? select.selectedOptions[0].textContent : 'Deadline';
  const body = { type };
  if (deadlineTypes.includes(type)) {
    if (!deadlineInput?.value) {
      alert('Choisis la date de fin de la saison');
      return;
    }
    body.deadline = deadlineInput.value;
  }

  const summary = body.deadline ? ` avec fin le ${formatDate(body.deadline + 'T12:00:00')}` : '';
  if (!await askConfirm({
    title: `Saison ${seasonNumber} en mode « ${label} » ?`,
    body: [body.deadline ? `Fin de la saison le ${formatDate(body.deadline + 'T12:00:00')}.` : '', "Le changement s'applique dès l'enregistrement, pour tous les joueurs."],
    warn: 'Une saison dont un round est déjà figé ne peut plus changer de mode.',
    ok: 'Enregistrer',
  })) {
    loadSeasonPlanning();
    return;
  }
  try {
    const result = await adminJson(ed(`/admin/season-planning/${seasonNumber}`), { method: 'POST', body });
    addLog(`Saison ${seasonNumber} → ${label}${summary}`);
    if (result.replan?.planned && result.replan.seasonNumber === seasonNumber) {
      addLog(`Rounds replanifiés R${result.replan.fromRound}→R${result.replan.toRound}${result.replan.warning ? ` (${result.replan.warning})` : ''}`);
    }
    loadSeasonPlanning();
    loadSeasonVisualizer();
  } catch (error) {
    addLog(`Erreur planning saison ${seasonNumber}: ${error.message}`);
    alert('Erreur: ' + error.message);
    loadSeasonPlanning();
  }
}

window.onSeasonTypeChange = onSeasonTypeChange;
window.saveSeasonType = saveSeasonType;

// ============================================
// SYNCHRONISATION
// ============================================
document.getElementById('syncBtn').addEventListener('click', async () => {
  const btn = document.getElementById('syncBtn');
  const result = document.getElementById('syncResult');
  const startDate = document.getElementById('syncStartDate').value;
  const endDate = document.getElementById('syncEndDate').value;
  if (!await askConfirm({
    title: 'Lancer une synchronisation Strava ?',
    body: ['Normalement inutile : les activités arrivent en direct, et une synchro a lieu avant chaque gel.',
      'Chaque athlète synchronisé consomme un appel au quota Strava du site.'],
    ok: 'Synchroniser',
  })) return;

  btn.disabled = true;
  btn.textContent = 'Synchronisation...';
  result.innerHTML = '<span class="warn">En cours...</span>';

  try {
    const data = await adminJson(ed('/admin/sync'), { method: 'POST', body: { startDate, endDate } });
    const newCount = data.totalNew || 0;
    const updatedCount = data.totalUpdated || 0;
    const errorCount = data.errors?.length || 0;

    let message = newCount || updatedCount
      ? `${newCount} nouvelle(s), ${updatedCount} mise(s) à jour`
      : '✓ Aucune modification';
    if (errorCount) message += ` · ${errorCount} erreur(s)`;

    result.innerHTML = `<span class="${errorCount ? 'warn' : 'ok'}">${message}</span>`;
    addLog(`Sync: ${newCount} nouvelles, ${updatedCount} MAJ, ${errorCount} erreurs`);
    loadDashboardData();
  } catch (error) {
    result.innerHTML = `<span class="err">${escapeHtml(error.message)}</span>`;
    addLog(`Sync erreur: ${error.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Lancer la synchronisation';
  }
});

// ============================================
// RÉSULTATS FIGÉS
// ============================================
async function loadFrozenStatus() {
  const statusDiv = document.getElementById('frozenStatus');
  try {
    const response = await adminFetch(ed('/frozen-results'));
    const data = await response.json();
    const rounds = Object.keys(data.rounds || {})
      .filter(k => data.rounds[k]?.frozen)
      .map(Number)
      .sort((a, b) => a - b);

    document.getElementById('statFrozen').textContent = rounds.length;
    statusDiv.innerHTML = rounds.length
      ? `<div class="info">${rounds.length} round(s) figé(s), dernier : R${rounds[rounds.length - 1]}</div>
         ${data.lastUpdated ? `<div class="hint">Mis à jour le ${new Date(data.lastUpdated).toLocaleString('fr-FR')}</div>` : ''}`
      : '<span class="warn">Aucun round figé</span>';
  } catch (error) {
    statusDiv.innerHTML = '<span class="err">Erreur chargement</span>';
  }
}

function refreshAfterFreezeChange() {
  loadFrozenStatus();
  loadSeasonVisualizer();
  loadJokersData();
  loadBonusesAdmin();
}

function getRoundInput() {
  const roundNumber = parseInt(document.getElementById('freezeRoundNumber').value, 10);
  if (!roundNumber || roundNumber < 1) {
    alert('Veuillez entrer un numéro de round valide');
    return null;
  }
  return roundNumber;
}

document.getElementById('autoFreezeBtn').addEventListener('click', async () => {
  const btn = document.getElementById('autoFreezeBtn');
  const label = btn.textContent;
  if (!await askConfirm({
    title: 'Figer les rounds terminés ?',
    body: ['Chaque round terminé et pas encore figé est calculé avec les activités reçues, puis gravé.',
      'Normalement inutile : le gel est automatique chaque nuit à 00h15.'],
    ok: 'Figer',
  })) return;
  btn.disabled = true;
  btn.textContent = 'Figement en cours...';

  try {
    const data = await adminJson(ed('/admin/auto-freeze'), { method: 'POST', body: {} });
    const count = data.frozenCount || 0;
    addLog(`Auto-freeze: ${count} round(s) figé(s)`);
    alert(count ? `${count} round(s) figé(s)` : 'Aucun round terminé à figer.');
    refreshAfterFreezeChange();
  } catch (error) {
    addLog(`Erreur auto-freeze: ${error.message}`);
    alert('Erreur: ' + error.message);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
});

document.getElementById('freezeRoundBtn').addEventListener('click', async () => {
  const roundNumber = getRoundInput();
  if (!roundNumber) return;
  if (!await askConfirm({
    title: `Figer le round ${roundNumber} ?`,
    body: ['Le classement du round est calculé avec les activités reçues à cet instant, puis gravé : éliminations et points en découlent.',
      'Normalement inutile : chaque round terminé est figé automatiquement à 00h15.'],
    warn: 'Une activité qui arriverait ensuite ne comptera pas pour ce round (sauf à le défiger).',
    ok: 'Figer le round',
  })) return;

  try {
    const data = await adminJson(ed(`/admin/freeze-round/${roundNumber}`), { method: 'POST', body: {} });
    addLog(`Round ${roundNumber} figé: ${data.round?.eliminations?.length || 0} éliminé(s)`);
    alert(`Round ${roundNumber} figé`);
    refreshAfterFreezeChange();
  } catch (error) {
    addLog(`Erreur: ${error.message}`);
    alert('Erreur: ' + error.message);
  }
});

document.getElementById('unfreezeRoundBtn').addEventListener('click', async () => {
  const roundNumber = getRoundInput();
  if (!roundNumber) return;
  if (!await askConfirm({
    title: `Défiger le round ${roundNumber} ?`,
    body: ['Le résultat gravé est effacé. Le round sera recalculé au prochain gel (automatique à 00h15, ou bouton « Figer »).'],
    warn: "D'ici là, les éliminations et les points de ce round peuvent changer sur le site.",
    ok: 'Défiger',
    danger: true,
  })) return;

  try {
    const data = await adminJson(ed(`/admin/unfreeze-round/${roundNumber}`), { method: 'POST' });
    if (!data.success) throw new Error(`Le round ${roundNumber} n'était pas figé`);
    addLog(`Round ${roundNumber} défigé`);
    alert(`Round ${roundNumber} défigé`);
    refreshAfterFreezeChange();
  } catch (error) {
    addLog(`Erreur: ${error.message}`);
    alert('Erreur: ' + error.message);
  }
});

// ============================================
// TÉLÉCHARGEMENTS
// ============================================
const editionSlug = () => `${managed.leagueId}-${managed.editionId}`;
const DOWNLOADS = {
  ranking: () => [ed('/admin/ranking/export'), `classement-${editionSlug()}-${new Date().toISOString().split('T')[0]}.json`],
  activities: () => [ed('/admin/activities/download'), `${editionSlug()}_activities.json`],
  // Fichiers bruts (super-admin)
  athletes: () => ['/admin/athletes/download', 'athletes.json'],
  jokers: () => [ed('/admin/jokers/download'), `${editionSlug()}_jokers_usage.json`],
  frozen: () => [ed('/frozen-results'), `${editionSlug()}_frozen_results.json`]
};

document.querySelectorAll('.download-btn').forEach(btn => {
  btn.addEventListener('click', async () => {
    const [path, filename] = DOWNLOADS[btn.dataset.file]();
    try {
      await downloadFrom(path, filename);
      addLog(`${filename} téléchargé`);
    } catch (error) {
      addLog(`${filename}: ${error.message}`);
      alert('Erreur: ' + error.message);
    }
  });
});

// ============================================
// ATHLÈTES
// ============================================
function renderAthletesList(athletes) {
  const container = document.getElementById('athletesList');
  if (athletes.length === 0) {
    container.innerHTML = '<p class="muted">Aucun athlète inscrit</p>';
    return;
  }

  const sorted = [...athletes].sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  container.innerHTML = `
    <table class="admin-table">
      <thead><tr><th>Nom</th><th>Email</th><th>ID Strava</th><th>Inscrit le</th><th>Entrée en jeu</th><th></th></tr></thead>
      <tbody>
        ${sorted.map(a => `
          <tr>
            <td style="font-weight: 500;">${escapeHtml(a.name)}</td>
            <td class="muted">${escapeHtml(a.email || '-')}</td>
            <td style="font-family: 'Space Mono', monospace;">${escapeHtml(a.id)}</td>
            <td class="muted">${formatDate(a.registered_at)}</td>
            <td>${a.active_from_round ? `R${a.active_from_round}` : '<span class="muted">saison suivant l\'inscription</span>'}</td>
            <td><button type="button" class="btn-secondary btn-small" data-rename="${escapeHtml(a.id)}">Renommer</button></td>
          </tr>`).join('')}
      </tbody>
    </table>`;
}

// Renommer un joueur : le nom passe en champ éditable dans sa ligne
document.addEventListener('click', (event) => {
  const start = event.target.closest('[data-rename]');
  if (start) {
    const id = start.dataset.rename;
    const cell = start.closest('tr').querySelector('td');
    const current = athletesCache[id]?.name || '';
    cell.innerHTML = `
      <form data-rename-form="${escapeHtml(id)}" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        <input type="text" id="rename-${escapeHtml(id)}" value="${escapeHtml(current)}" maxlength="30" minlength="2" required aria-label="Nouveau nom" style="min-width:140px">
        <button type="submit" class="btn-primary btn-small">Enregistrer</button>
        <button type="button" class="btn-secondary btn-small" data-rename-cancel>Annuler</button>
      </form>`;
    cell.querySelector('input').select();
    return;
  }
  if (event.target.closest('[data-rename-cancel]')) {
    renderAthletesList(Object.values(athletesCache));
  }
});
document.addEventListener('submit', async (event) => {
  const form = event.target.closest('[data-rename-form]');
  if (!form) return;
  event.preventDefault();
  const id = form.dataset.renameForm;
  const newName = form.querySelector('input').value.trim();
  try {
    const data = await adminJson('/admin/rename-athlete', { method: 'POST', body: { athleteId: id, newName } });
    athletesCache[id] = { ...athletesCache[id], name: data.name };
    addLog(`Nom changé : ${data.oldName} → ${data.name}`);
    renderAthletesList(Object.values(athletesCache));
  } catch (error) {
    addLog(`Renommage impossible : ${error.message}`);
    alert(error.message);
  }
});

// ============================================
// ACTIVITÉS
// ============================================
function getAthleteName(activity) {
  if (activity.athlete_name) return activity.athlete_name;
  const a = athletesCache[String(activity.athlete_id)];
  return a?.name || `#${activity.athlete_id}`;
}

function renderActivitiesList() {
  const container = document.getElementById('activitiesList');
  const search = document.getElementById('activitySearch').value.toLowerCase();
  const filter = document.getElementById('activityFilter').value;

  let filtered = allActivities;
  if (search) {
    filtered = filtered.filter(a =>
      (a.name || '').toLowerCase().includes(search) ||
      getAthleteName(a).toLowerCase().includes(search)
    );
  }
  if (filter === 'active') filtered = filtered.filter(a => !a.excluded);
  else if (filter === 'excluded') filtered = filtered.filter(a => a.excluded);

  filtered = [...filtered].sort((a, b) => new Date(b.start_date) - new Date(a.start_date));

  if (filtered.length === 0) {
    container.innerHTML = '<p class="muted">Aucune activité trouvée</p>';
    return;
  }

  container.innerHTML = `
    <table class="admin-table">
      <thead>
        <tr>
          <th>Date</th><th>Athlète</th><th>Activité</th><th class="num">Distance</th><th class="num">D+</th>
          <th class="center">Statut</th><th class="center">Action</th>
        </tr>
      </thead>
      <tbody>
        ${filtered.slice(0, 100).map(a => `
          <tr style="${a.excluded ? 'opacity: 0.5;' : ''}">
            <td>${formatDate(a.start_date)}</td>
            <td style="font-weight: 500;">${escapeHtml(getAthleteName(a))}</td>
            <td><a href="https://www.strava.com/activities/${encodeURIComponent(a.id)}" target="_blank" rel="noopener" style="color: #22d3ee; text-decoration: none;">${escapeHtml(a.name || 'Sans nom')}</a>
              <span class="hint">${escapeHtml(a.sport_type || a.type || '')}</span></td>
            <td class="num">${((a.distance || 0) / 1000).toFixed(2)} km</td>
            <td class="num">+${Math.round(a.total_elevation_gain || 0)} m${a.elevation_override != null
              ? `<span class="hint" style="display: block;">corrigé (Strava : ${Math.round(a.strava_elevation_gain || 0)} m)</span>` : ''}</td>
            <td class="center">${a.excluded ? '<span class="err">Exclue</span>' : '<span class="ok">Active</span>'}</td>
            <td class="center">
              <button class="btn btn-sm ${a.excluded ? 'btn-success' : 'btn-danger'}"
                onclick="toggleActivityExclusion('${escapeHtml(a.id)}', ${!a.excluded})">
                ${a.excluded ? 'Réintégrer' : 'Exclure'}
              </button>
              <button class="btn btn-sm" onclick="correctActivityElevation('${escapeHtml(a.id)}')">D+</button>
            </td>
          </tr>`).join('')}
      </tbody>
    </table>
    ${filtered.length > 100 ? `<p class="hint" style="text-align: center;">Affichage limité à 100 activités sur ${filtered.length}</p>` : ''}`;
}

async function toggleActivityExclusion(activityId, exclude) {
  if (exclude) {
    const a = allActivities.find(x => String(x.id) === String(activityId));
    if (!await askConfirm({
      title: 'Exclure cette activité ?',
      body: [a ? `« ${a.name || 'Activité'} » de ${getAthleteName(a)}.` : '',
        'Son D+ ne comptera plus dans les classements. Tu pourras la réintégrer à tout moment.'],
      warn: 'Un round déjà figé ne change pas : son résultat reste celui calculé au gel.',
      ok: 'Exclure',
      danger: true,
    })) return;
  }
  try {
    const data = await adminJson(ed(`/admin/activities/${encodeURIComponent(activityId)}/exclude`), {
      method: 'POST',
      body: { exclude }
    });

    const index = allActivities.findIndex(a => String(a.id) === String(activityId));
    if (index >= 0) allActivities[index] = data.activity || { ...allActivities[index], excluded: exclude };

    renderActivitiesList();
    updateExcludedCount();
    addLog(`Activité ${activityId}: ${exclude ? 'exclue' : 'réintégrée'}`);
  } catch (error) {
    addLog(`Erreur: ${error.message}`);
    alert('Erreur: ' + error.message);
  }
}

/** Corrige le D+ d'une activité (Strava a compté 0 m, ou un D+ faux). Champ vide : retour au D+ de Strava. */
async function correctActivityElevation(activityId) {
  const a = allActivities.find(x => String(x.id) === String(activityId));
  if (!a) return;
  const corrected = a.elevation_override != null;
  const stravaD = Math.round((corrected ? a.strava_elevation_gain : a.total_elevation_gain) || 0);
  const answer = window.prompt(
    `Corriger le D+ de « ${a.name || 'Activité'} » (${getAthleteName(a)}, ${formatDate(a.start_date)}).\n` +
    `D+ de Strava : ${stravaD} m. Le D+ saisi le remplace partout, même après une synchro Strava.\n` +
    (corrected ? 'Laisser vide pour revenir au D+ de Strava.\n' : '') +
    'Un round déjà figé ne change pas : il faut le défiger puis le refiger.',
    corrected ? String(a.elevation_override) : ''
  );
  if (answer === null) return;
  const value = answer.trim();
  if (value === '' && !corrected) return;
  try {
    const data = await adminJson(ed(`/admin/activities/${encodeURIComponent(activityId)}/elevation`), {
      method: 'POST',
      body: { elevation: value === '' ? null : Number(value) }
    });
    const index = allActivities.findIndex(x => String(x.id) === String(activityId));
    if (index >= 0 && data.activity) allActivities[index] = data.activity;
    renderActivitiesList();
    addLog(`Activité ${activityId}: D+ ${value === '' ? 'rendu à Strava' : `corrigé à ${value} m`}`);
  } catch (error) {
    addLog(`Erreur: ${error.message}`);
    alert('Erreur: ' + error.message);
  }
}

window.correctActivityElevation = correctActivityElevation;
window.toggleActivityExclusion = toggleActivityExclusion;
document.getElementById('activitySearch').addEventListener('input', renderActivitiesList);
document.getElementById('activityFilter').addEventListener('change', renderActivitiesList);
document.getElementById('refreshActivitiesBtn').addEventListener('click', loadDashboardData);

// ============================================
// JOKERS
// ============================================
const JOKER_DISPLAY = {
  voleur: { icon: '🦹', label: 'Voleur' },
  multiplicateur: { icon: '✖️', label: 'Multiplicateur' },
  bouclier: { icon: '🛡️', label: 'Bouclier' },
  sabotage: { icon: '💣', label: 'Sabotage' }
};
const JOKER_MAX_STOCK = 5; // même plafond que le backend
let jokerIds = Object.keys(JOKER_DISPLAY);

async function loadJokersData() {
  const container = document.getElementById('jokersManagementTable');
  try {
    const data = await adminJson(ed('/admin/jokers'));
    // La liste des jokers vient du backend (JOKER_CONFIG)
    if (data.config) jokerIds = Object.keys(data.config);
    renderJokersManagement(data.athletes || []);
  } catch (error) {
    container.innerHTML = `<p class="err">${escapeHtml(error.message)}</p>`;
    addLog(`Erreur jokers: ${error.message}`);
  }
}

function renderJokersManagement(athletes) {
  const container = document.getElementById('jokersManagementTable');
  if (athletes.length === 0) {
    container.innerHTML = '<p class="muted">Aucun athlète trouvé</p>';
    return;
  }

  const sorted = [...athletes].sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  container.innerHTML = `
    <table class="admin-table">
      <thead>
        <tr>
          <th>Athlète</th>
          ${jokerIds.map(id => {
            const d = JOKER_DISPLAY[id] || { icon: '🃏', label: id };
            return `<th class="center">${d.icon} ${escapeHtml(d.label)}</th>`;
          }).join('')}
        </tr>
      </thead>
      <tbody>
        ${sorted.map(athlete => `
          <tr>
            <td>
              <div style="font-weight: 600;">${escapeHtml(athlete.name || `${athlete.firstname} ${athlete.lastname}`)}</div>
              <div class="hint" style="margin: 0;">ID: ${escapeHtml(athlete.id)}</div>
            </td>
            ${jokerIds.map(id => {
              const value = athlete.jokerStock?.[id] ?? 0;
              return `
                <td class="center">
                  <div class="joker-cell">
                    <button class="minus" onclick="adjustJoker('${escapeHtml(athlete.id)}', '${id}', -1)">−</button>
                    <span id="joker-${escapeHtml(athlete.id)}-${id}" class="${value > 0 ? 'info' : 'err'}">${value}</span>
                    <button class="plus" onclick="adjustJoker('${escapeHtml(athlete.id)}', '${id}', 1)">+</button>
                  </div>
                </td>`;
            }).join('')}
          </tr>`).join('')}
      </tbody>
    </table>`;
}

async function adjustJoker(athleteId, jokerType, delta) {
  const span = document.getElementById(`joker-${athleteId}-${jokerType}`);
  if (!span) return;

  const currentValue = parseInt(span.textContent, 10) || 0;
  const newValue = Math.max(0, Math.min(JOKER_MAX_STOCK, currentValue + delta));
  if (newValue === currentValue) return;
  const who = athletesCache[athleteId]?.name || athleteId;
  const label = (JOKER_DISPLAY[jokerType] || { label: jokerType }).label;
  if (!await askConfirm({
    title: `${delta > 0 ? 'Ajouter' : 'Retirer'} un joker ${label} à ${who} ?`,
    body: [`Son stock passe de ${currentValue} à ${newValue}.`, 'À faire seulement pour corriger une erreur ; le joueur voit le changement tout de suite.'],
    ok: delta > 0 ? 'Ajouter' : 'Retirer',
  })) return;

  const setValue = (value) => {
    span.textContent = value;
    span.className = value > 0 ? 'info' : 'err';
  };
  setValue(newValue);

  // On n'envoie que le joker modifié : le backend ne touche pas aux autres
  try {
    await adminJson(ed(`/admin/jokers/${encodeURIComponent(athleteId)}`), {
      method: 'PUT',
      body: { jokerStock: { [jokerType]: newValue } }
    });
    const name = athletesCache[athleteId]?.name || athleteId;
    addLog(`🃏 ${jokerType} ${delta > 0 ? '+1' : '-1'} pour ${name} (stock: ${newValue})`);
    span.style.transform = 'scale(1.3)';
    setTimeout(() => { span.style.transform = ''; }, 200);
  } catch (error) {
    setValue(currentValue);
    addLog(`Erreur jokers: ${error.message}`);
  }
}

window.adjustJoker = adjustJoker;

document.getElementById('resetAllJokersBtn').addEventListener('click', async () => {
  if (!await askConfirm({
    title: 'Remettre tous les stocks de jokers au départ ?',
    body: ["Chaque athlète de l'édition retrouve son stock de jokers de départ."],
    warn: 'Les jokers en attente sur le round en cours sont annulés. Action irréversible.',
    ok: 'Tout remettre au départ',
    danger: true,
  })) return;

  try {
    const data = await adminJson(ed('/admin/jokers/reset'), { method: 'POST' });
    addLog(`Jokers réinitialisés pour ${data.count} athlètes (${data.refundsAdded || 0} usages figés compensés)`);
    loadJokersData();
  } catch (error) {
    addLog(`Erreur reset jokers: ${error.message}`);
    alert('Erreur: ' + error.message);
  }
});

// ============================================
// BONUS ÉPHÉMÈRES
// ============================================
const BONUS_STATUS_LABELS = {
  available: '<span class="info">À utiliser</span>',
  active: '<span class="warn">Actif</span>',
  used: '<span class="ok">Utilisé</span>',
  expired: '<span class="muted">Expiré</span>'
};

function describeBonusResult(bonus) {
  const r = bonus.effect_result;
  if (!r) return '<span class="muted">—</span>';
  if (bonus.bonus_id === 'marquage') return r.targetEliminated ? '<span class="ok">cible éliminée (+1 pt)</span>' : 'cible sauvée';
  if (bonus.bonus_id === 'duel' && r.won !== undefined) return r.won ? '<span class="ok">gagné (+1 pt)</span>' : 'perdu / égalité';
  if (r.amount) return `${r.amount > 0 ? '+' : ''}${Math.round(r.amount)} m`;
  if (r.stolenElevation) return `${Math.round(r.stolenElevation)} m`;
  return escapeHtml(r.error || (r.noEffect ? 'sans effet' : '—'));
}

async function loadBonusesAdmin() {
  const container = document.getElementById('bonusesAdmin');
  try {
    const data = await adminJson(ed('/admin/bonuses'));
    const pending = Object.entries(data.pending || {})
      .sort((a, b) => Number(b[1].elimination_round) - Number(a[1].elimination_round));
    const current = (data.bonuses || [])
      .filter(b => !b.season_number)
      .sort((a, b) => Number(b.elimination_round) - Number(a.elimination_round));

    const pendingHtml = pending.length
      ? `<table class="admin-table">
          <thead><tr><th>Athlète</th><th>Éliminé au</th><th>Choix proposés</th><th>Généré le</th></tr></thead>
          <tbody>${pending.map(([id, p]) => `
            <tr>
              <td>${escapeHtml(p.athlete_name || athletesCache[id]?.name || id)}</td>
              <td>R${escapeHtml(p.elimination_round)}</td>
              <td>${(p.choices || []).map(escapeHtml).join(' / ')}</td>
              <td class="muted">${formatDate(p.created_at)}</td>
            </tr>`).join('')}</tbody>
        </table>`
      : '<p class="muted">Aucun choix en attente.</p>';

    const currentHtml = current.length
      ? `<table class="admin-table">
          <thead><tr><th>Athlète</th><th>Bonus</th><th>Éliminé au</th><th>Statut</th><th>Utilisé au</th><th>Cible</th><th>Résultat</th></tr></thead>
          <tbody>${current.map(b => `
            <tr>
              <td>${escapeHtml(b.athlete_name)}</td>
              <td>${escapeHtml(b.bonus_id)}</td>
              <td>R${escapeHtml(b.elimination_round)}</td>
              <td>${BONUS_STATUS_LABELS[b.status] || escapeHtml(b.status)}</td>
              <td>${b.used_in_round ? `R${escapeHtml(b.used_in_round)}` : '<span class="muted">—</span>'}</td>
              <td>${escapeHtml(b.target_athlete_name || '—')}</td>
              <td>${describeBonusResult(b)}</td>
            </tr>`).join('')}</tbody>
        </table>`
      : '<p class="muted">Aucun bonus choisi sur la saison en cours.</p>';

    container.innerHTML = `
      <h4 style="margin: 0 0 8px;">Choix en attente (${pending.length})</h4>
      ${pendingHtml}
      <h4 style="margin: 20px 0 8px;">🎁 Bonus de la saison en cours (${current.length})</h4>
      ${currentHtml}`;
  } catch (error) {
    container.innerHTML = `<p class="err">${escapeHtml(error.message)}</p>`;
    addLog(`Erreur bonus: ${error.message}`);
  }
}

// ============================================
// MA LIGUE (L51) : code d'invitation, éditions, confirmations, lancement
// ============================================
// « 1er septembre 2027 », « 2 février 2026 »
const formatDay = day => (day
  ? new Date(`${day}T12:00:00`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }).replace(/^1 /, '1er ')
  : '—');
const todayInParis = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
let leagueState = null; // { league, editions, participants }

async function loadLeague() {
  const container = document.getElementById('leagueContent');
  try {
    const { league, editions } = await adminJson(`/admin/leagues/${encodeURIComponent(managed.leagueId)}`);
    // Participants de chaque édition (route de lecture, ouverte aux admins de la ligue)
    const participants = {};
    await Promise.all(editions.map(async edition => {
      const response = await adminFetch(`/leagues/${encodeURIComponent(edition.leagueId)}/editions/${encodeURIComponent(edition.editionId)}/participants`);
      participants[edition.editionId] = response.ok ? await response.json() : [];
    }));
    leagueState = { league, editions, participants };
    container.innerHTML = renderLeague(leagueState);
  } catch (error) {
    container.innerHTML = `<p class="err">${escapeHtml(error.message)}</p>`;
    addLog(`Erreur ligue: ${error.message}`);
  }
}

function editionStatus(edition, today) {
  if (edition.startDate && edition.startDate > today) return '<span class="info">À venir</span>';
  if (edition.endDate && edition.endDate < today) return '<span class="muted">Terminée</span>';
  return '<span class="warn">En cours</span>';
}

/** Identifiant proposé pour l'édition suivante : année suivante si les identifiants sont des années. */
function suggestEditionId(editions) {
  const last = editions[editions.length - 1]?.editionId;
  return /^\d{4}$/.test(String(last || '')) ? String(Number(last) + 1) : '';
}

function renderLeague({ league, editions, participants }) {
  const today = todayInParis();
  const origin = window.location.origin;
  const code = league.inviteCode || '';
  const signupLink = `${origin}/inscription.html?invitation=${encodeURIComponent(code)}`;
  const memberLink = `${origin}/index.html?invitation=${encodeURIComponent(code)}`;

  const editionRows = editions.map(e => {
    const isManaged = e.editionId === managed.editionId;
    const link = `admin.html?ligue=${encodeURIComponent(e.leagueId)}&edition=${encodeURIComponent(e.editionId)}`;
    // Pas encore commencée (L59) : dates et réglages modifiables
    const editable = !e.legacyId && e.startDate && e.startDate > today;
    return `
      <tr class="${isManaged ? 'is-current' : ''}">
        <td><strong>${escapeHtml(e.editionId)}</strong></td>
        <td>${formatDay(e.startDate)} → ${formatDay(e.endDate)}</td>
        <td>${editionStatus(e, today)}</td>
        <td class="center num">${(participants[e.editionId] || []).length}</td>
        <td class="center">
          ${isManaged ? '<span class="hint">gérée ici</span>' : `<a href="${link}" style="color: #22d3ee;">Gérer</a>`}
          ${editable ? `<button class="btn btn-ghost btn-sm" data-edit-edition="${escapeHtml(e.editionId)}" style="margin-left: 6px;">Modifier</button>` : ''}
          ${e.settings?.mechanics ? `<button class="btn btn-ghost btn-sm" data-mechanics-edition="${escapeHtml(e.editionId)}" style="margin-left: 6px;">Mécaniques</button>` : ''}
        </td>
      </tr>
      ${editable ? `<tr data-edit-row="${escapeHtml(e.editionId)}" hidden><td colspan="5">${renderEditEditionForm(e)}</td></tr>` : ''}
      ${e.settings?.mechanics ? `<tr data-mechanics-row="${escapeHtml(e.editionId)}" hidden><td colspan="5">
        <form data-mechanics-form="${escapeHtml(e.editionId)}" style="padding: 8px 0;">
          <p class="hint" style="margin: 0 0 8px;">Saison à partir de laquelle chaque mécanique entre en jeu. Les rounds déjà figés ne changent pas ; le nouveau calendrier vaut pour la suite, saison en cours comprise.</p>
          <div class="row">${mechanicsFields(e.settings.mechanics)}</div>
          <button type="submit" class="btn btn-primary btn-sm">Enregistrer</button>
          <span data-mechanics-result style="margin-left: 8px; font-size: 14px;"></span>
        </form></td></tr>` : ''}`;
  }).join('');

  // Inscrits en attente de la première édition (L59)
  const waiting = league.waiting || [];
  const waitingBlock = waiting.length
    ? `<p style="font-size: 14px; margin: 12px 0 0;"><span class="warn">En attente de la première édition (${waiting.length}) :</span> ${waiting.map(w => escapeHtml(w.name || w.id)).sort((a, b) => a.localeCompare(b)).join(', ')}</p>`
    : '';

  // Lien admin (L59) : montré au super-admin seul, tant qu'il n'a pas servi
  const adminLinkBlock = isSuperAdmin()
    ? `<p class="desc" style="margin: 16px 0 4px;">Lien admin (à envoyer au futur admin, il ne sert qu'une fois) :</p>
       <div class="stack">
         ${league.adminCode ? `<button class="btn btn-ghost btn-sm" data-copy="${escapeHtml(adminLink(league))}">Copier le lien admin</button>` : '<span class="hint">Lien utilisé ou pas encore créé.</span>'}
         <button class="btn btn-ghost btn-sm" data-new-admin-code="${escapeHtml(league.id)}">Nouveau lien admin</button>
       </div>`
    : '';

  // Confirmations : éditions après celle gérée, comparées à ses participants
  const managedIndex = editions.findIndex(e => e.editionId === managed.editionId);
  const current = participants[managed.editionId] || [];
  const confirmations = managedIndex < 0 ? '' : editions.slice(managedIndex + 1).map(next => {
    const confirmed = participants[next.editionId] || [];
    const confirmedIds = new Set(confirmed.map(p => String(p.id)));
    const pending = current.filter(p => !confirmedIds.has(String(p.id)));
    const names = list => list.map(p => escapeHtml(p.name || p.id)).sort((a, b) => a.localeCompare(b)).join(', ') || '<span class="muted">personne</span>';
    return `
      <h4>Confirmations pour l'édition ${escapeHtml(next.editionId)} : ${confirmed.length} confirmé(s), ${pending.length} en attente</h4>
      <p style="font-size: 14px; margin: 0 0 6px;"><span class="ok">Confirmé :</span> ${names(confirmed)}</p>
      <p style="font-size: 14px; margin: 0;"><span class="warn">En attente :</span> ${names(pending)}</p>`;
  }).join('');

  // Réponses à la fenêtre de réinscription (joueurs de l'édition gérée) ; un
  // « oui » donné avant le lancement de la suivante y inscrit le joueur.
  const answers = league.renewals?.[managed.editionId] || {};
  const nextEdition = managedIndex < 0 ? null : editions[managedIndex + 1] || null;
  const joinedNext = new Set((nextEdition ? participants[nextEdition.editionId] || [] : []).map(p => String(p.id)));
  const byAnswer = { yes: [], no: [], later: [], none: [] };
  for (const p of current) {
    const answer = answers[String(p.id)]?.answer;
    if (joinedNext.has(String(p.id)) && answer !== 'yes') continue; // confirmé via « Je participe »
    (byAnswer[answer] || byAnswer.none).push(p);
  }
  const answered = byAnswer.yes.length + byAnswer.no.length + byAnswer.later.length;
  const nameList = list => list.map(p => escapeHtml(p.name || p.id)).sort((a, b) => a.localeCompare(b)).join(', ') || '<span class="muted">personne</span>';
  const renewalsBlock = managedIndex < 0 || !answered ? '' : `
      <h4>Réinscription après l'édition ${escapeHtml(managed.editionId)} : ${byAnswer.yes.length} oui, ${byAnswer.no.length} non, ${byAnswer.later.length} à revoir</h4>
      <p style="font-size: 14px; margin: 0 0 6px;"><span class="ok">Oui${nextEdition ? '' : " (inscrits au lancement de l'édition suivante)"} :</span> ${nameList(byAnswer.yes)}</p>
      <p style="font-size: 14px; margin: 0 0 6px;"><span class="err">Non :</span> ${nameList(byAnswer.no)}</p>
      <p style="font-size: 14px; margin: 0 0 6px;"><span class="warn">Font le point (redemandé 2 jours plus tard) :</span> ${nameList(byAnswer.later)}</p>
      <p style="font-size: 14px; margin: 0;"><span class="muted">Sans réponse :</span> ${nameList(byAnswer.none)}</p>`;

  return `
    <div class="admin-grid" style="margin-bottom: 0;">
      <div>
        <p style="margin: 0 0 4px;"><strong>${escapeHtml(league.name)}</strong> <span class="hint">(${escapeHtml(league.id)})</span></p>
        <p class="desc" style="margin-bottom: 4px;">Code d'invitation :</p>
        <div class="invite-code" id="inviteCode">${escapeHtml(code || '—')}</div>
        <div class="stack">
          <button class="btn btn-ghost btn-sm" data-copy="${escapeHtml(signupLink)}">Copier le lien d'inscription (nouveau joueur)</button>
          <button class="btn btn-ghost btn-sm" data-copy="${escapeHtml(memberLink)}">Copier le lien pour un compte existant</button>
          <button class="btn btn-danger btn-sm" id="regenerateInviteBtn">Nouveau code (l'ancien ne marchera plus)</button>
        </div>
        ${adminLinkBlock}
      </div>
      <div>
        <p class="desc" style="margin-bottom: 8px;">${editions.length
          ? "Lancer l'édition suivante : chaque membre confirme ensuite sa participation depuis son dashboard. Tu peux la lancer en avance, à la date de ton choix."
          : "Lancer la première édition, à la date de ton choix : les inscrits en attente y entrent automatiquement. Tant qu'elle n'a pas commencé, tu pourras encore changer ses dates et ses réglages."}</p>
        <form id="launchEditionForm">
          <div class="row">
            <label class="field">Édition <input id="launchEditionId" required pattern="[A-Za-z0-9_-]{1,64}" value="${escapeHtml(suggestEditionId(editions))}" placeholder="2027"></label>
            <label class="field">Début <input type="date" id="launchStartDate" required></label>
            <label class="field">Fin <input type="date" id="launchEndDate" required></label>
          </div>
          <details style="margin-bottom: 12px;">
            <summary class="muted" style="cursor: pointer; font-size: 13px;">Réglages (facultatif)</summary>
            <div class="row" style="margin-top: 8px;">
              <label class="field">Jours par round <input type="number" id="launchRoundDays" min="1" placeholder="5"><small class="field-help">Durée d'un round. 5 par défaut.</small></label>
              <label class="field">Éliminations par round <input type="number" id="launchEliminations" min="1" placeholder="2"><small class="field-help">Combien de derniers sautent à chaque fin de round. 2 par défaut.</small></label>
              <label class="field">Finalistes <input type="number" id="launchFinalists" min="1" placeholder="4"><small class="field-help">Joueurs encore en course pour la finale de saison. 4 par défaut.</small></label>
            </div>
            <p class="hint" style="margin: 8px 0 4px;">Saison à partir de laquelle chaque mécanique entre en jeu (modifiable ensuite à tout moment) :</p>
            <div class="row">${mechanicsFields()}</div>
          </details>
          <button type="submit" class="btn btn-warn">Lancer l'édition</button>
          <span id="launchEditionResult" style="margin-left: 8px; font-size: 14px;"></span>
        </form>
      </div>
    </div>
    <h4>Éditions</h4>
    <table class="admin-table">
      <thead><tr><th>Édition</th><th>Dates</th><th>Statut</th><th class="center">Participants</th><th></th></tr></thead>
      <tbody>${editionRows || '<tr><td colspan="5" class="muted">Aucune édition</td></tr>'}</tbody>
    </table>
    ${waitingBlock}
    ${confirmations}
    ${renewalsBlock}`;
}

// Calendrier des mécaniques (règles L54) : saison de déblocage de chacune
const MECHANIC_LABELS = [
  ['jokers', 'Jokers'],
  ['eliminatedBonuses', 'Bonus des éliminés'],
  ['specialRules', 'Règles spéciales'],
  ['gauge', 'Jauge de D+'],
  ['teams', 'Saison Équipes possible']
];
const DEFAULT_MECHANICS = { jokers: 1, eliminatedBonuses: 2, specialRules: 3, gauge: 3, teams: 4 };
// Ce que fait chaque mécanique, en une phrase (affichée sous son choix)
const MECHANIC_HELP = {
  jokers: 'Chaque joueur a des jokers (bouclier, voleur, multiplicateur, sabotage) à jouer en début de round.',
  eliminatedBonuses: 'Les meilleurs éliminés gagnent des bonus pour gêner les joueurs encore en course.',
  specialRules: 'Certains rounds changent de règle (handicap, pentes raides, hors bitume…).',
  gauge: "Un objectif de D+ commun à toute la ligue, qui rapporte des points s'il est atteint.",
  teams: 'Une saison peut se jouer en équipes, à choisir dans le planning des saisons.',
};

/** Choix de la saison de déblocage de chaque mécanique (« jamais » possible). */
function mechanicsFields(values = DEFAULT_MECHANICS) {
  return MECHANIC_LABELS.map(([key, label]) => {
    const current = values[key] ?? null;
    const seasons = [1, 2, 3, 4, 5, 6, 7, 8];
    if (current !== null && !seasons.includes(current)) seasons.push(current);
    const options = seasons
      .map(s => `<option value="${s}" ${current === s ? 'selected' : ''}>Saison ${s}</option>`).join('')
      + `<option value="" ${current === null ? 'selected' : ''}>Jamais</option>`;
    return `<label class="field">${label} <select name="mechanic-${key}">${options}</select><small class="field-help">${MECHANIC_HELP[key] || ''}</small></label>`;
  }).join('');
}

/** Valeurs des choix de mechanicsFields dans un formulaire. */
function readMechanics(form) {
  const mechanics = {};
  for (const [key] of MECHANIC_LABELS) {
    const value = form.querySelector(`[name="mechanic-${key}"]`)?.value ?? '';
    mechanics[key] = value === '' ? null : parseInt(value, 10);
  }
  return mechanics;
}

/** Lien admin (L59) : inscription avec le code de la ligue, puis prise en main. */
function adminLink(league) {
  return `${window.location.origin}/inscription.html?invitation=${encodeURIComponent(league.inviteCode || '')}#admin=${encodeURIComponent(league.adminCode)}`;
}

/** Formulaire de modification d'une édition pas encore commencée (L59). */
function renderEditEditionForm(e) {
  const s = e.settings || {};
  const id = escapeHtml(e.editionId);
  return `
    <form data-edit-form="${id}" style="padding: 8px 0;">
      <div class="row">
        <label class="field">Début <input type="date" name="startDate" required value="${escapeHtml(e.startDate)}" min="${escapeHtml(tomorrowInParis())}"></label>
        <label class="field">Fin <input type="date" name="endDate" required value="${escapeHtml(e.endDate)}"></label>
        <label class="field">Jours par round <input type="number" name="roundDurationDays" min="1" value="${escapeHtml(s.roundDurationDays ?? '')}"></label>
        <label class="field">Éliminations par round <input type="number" name="eliminationsPerRound" min="1" value="${escapeHtml(s.eliminationsPerRound ?? '')}"></label>
        <label class="field">Finalistes <input type="number" name="finalistsCount" min="1" value="${escapeHtml(s.finalistsCount ?? '')}"></label>
      </div>
      <button type="submit" class="btn btn-primary btn-sm">Enregistrer</button>
      <button type="button" class="btn btn-ghost btn-sm" data-edit-cancel="${id}">Annuler</button>
      <span data-edit-result style="margin-left: 8px; font-size: 14px;"></span>
    </form>`;
}

const tomorrowInParis = () => {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
};

document.getElementById('leagueContent').addEventListener('click', async (e) => {
  const copy = e.target.closest('[data-copy]');
  if (copy) {
    try {
      await navigator.clipboard.writeText(copy.dataset.copy);
      addLog('Lien copié');
    } catch {
      window.prompt('Copie ce lien :', copy.dataset.copy);
    }
    return;
  }
  // Calendrier des mécaniques (règles L54)
  const mechanicsBtn = e.target.closest('[data-mechanics-edition]');
  if (mechanicsBtn) {
    const row = document.querySelector(`[data-mechanics-row="${CSS.escape(mechanicsBtn.dataset.mechanicsEdition)}"]`);
    if (row) row.hidden = !row.hidden;
    return;
  }
  // Modification d'une édition pas encore commencée (L59)
  const edit = e.target.closest('[data-edit-edition], [data-edit-cancel]');
  if (edit) {
    const editionId = edit.dataset.editEdition ?? edit.dataset.editCancel;
    const row = document.querySelector(`[data-edit-row="${CSS.escape(editionId)}"]`);
    if (row) row.hidden = edit.dataset.editCancel !== undefined ? true : !row.hidden;
    return;
  }
  const newAdminCode = e.target.closest('[data-new-admin-code]');
  if (newAdminCode) {
    await regenerateAdminCode(newAdminCode.dataset.newAdminCode);
    loadLeague();
    return;
  }
  if (e.target.id === 'regenerateInviteBtn') {
    if (!await askConfirm({
      title: "Créer un nouveau code d'invitation ?",
      body: ['À faire si le code a circulé là où il ne fallait pas.'],
      warn: "L'ancien code et les liens déjà envoyés ne marcheront plus : il faudra renvoyer le nouveau lien aux joueurs qui ne sont pas encore inscrits.",
      ok: 'Nouveau code',
      danger: true,
    })) return;
    try {
      const data = await adminJson(`/admin/leagues/${encodeURIComponent(managed.leagueId)}/invite-code`, { method: 'POST' });
      addLog(`Nouveau code d'invitation : ${data.inviteCode || data.league?.inviteCode || ''}`);
      loadLeague();
    } catch (error) {
      addLog(`Erreur code d'invitation: ${error.message}`);
      alert('Erreur: ' + error.message);
    }
  }
});

document.getElementById('leagueContent').addEventListener('submit', async (e) => {
  const mechanicsForm = e.target.closest('[data-mechanics-form]');
  if (mechanicsForm) {
    e.preventDefault();
    const editionId = mechanicsForm.dataset.mechanicsForm;
    const result = mechanicsForm.querySelector('[data-mechanics-result]');
    const chosen = readMechanics(mechanicsForm);
    if (!await askConfirm({
      title: `Changer les mécaniques de l'édition ${editionId} ?`,
      body: MECHANIC_LABELS.map(([key, label]) => `${label} : ${chosen[key] === null ? 'jamais' : 'à partir de la saison ' + chosen[key]}`),
      warn: 'Les rounds déjà figés ne changent pas ; le nouveau calendrier vaut pour la suite, saison en cours comprise.',
      ok: 'Enregistrer',
    })) return;
    try {
      await adminJson(`/admin/leagues/${encodeURIComponent(managed.leagueId)}/editions/${encodeURIComponent(editionId)}/mechanics`, { method: 'PUT', body: { mechanics: readMechanics(mechanicsForm) } });
      addLog(`Calendrier des mécaniques de l'édition ${editionId} enregistré`);
      result.innerHTML = '<span class="ok">Enregistré</span>';
    } catch (error) {
      result.innerHTML = `<span class="err">${escapeHtml(error.message)}</span>`;
    }
    return;
  }
  const editForm = e.target.closest('[data-edit-form]');
  if (editForm) {
    e.preventDefault();
    const editionId = editForm.dataset.editForm;
    const field = name => editForm.elements[name].value.trim();
    const body = { startDate: field('startDate'), endDate: field('endDate') };
    for (const name of ['roundDurationDays', 'eliminationsPerRound', 'finalistsCount']) {
      if (field(name) !== '') body[name] = parseInt(field(name), 10);
    }
    const result = editForm.querySelector('[data-edit-result]');
    if (!(body.endDate > body.startDate)) {
      result.innerHTML = '<span class="err">La fin doit être après le début</span>';
      return;
    }
    if (!await askConfirm({
      title: `Modifier l'édition ${editionId} ?`,
      body: [`Nouvelles dates : du ${formatDay(body.startDate)} au ${formatDay(body.endDate)}.`, "L'édition n'a pas encore commencé : personne n'a encore de points."],
      ok: 'Enregistrer',
    })) return;
    try {
      await adminJson(`/admin/leagues/${encodeURIComponent(managed.leagueId)}/editions/${encodeURIComponent(editionId)}`, { method: 'PUT', body });
      addLog(`Édition ${editionId} modifiée (${body.startDate} → ${body.endDate})`);
      loadLeague();
    } catch (error) {
      result.innerHTML = `<span class="err">${escapeHtml(error.message)}</span>`;
      addLog(`Erreur modification: ${error.message}`);
    }
    return;
  }
  if (e.target.id !== 'launchEditionForm') return;
  e.preventDefault();
  const value = id => document.getElementById(id).value.trim();
  const body = { editionId: value('launchEditionId'), startDate: value('launchStartDate'), endDate: value('launchEndDate') };
  for (const [field, id] of [['roundDurationDays', 'launchRoundDays'], ['eliminationsPerRound', 'launchEliminations'], ['finalistsCount', 'launchFinalists']]) {
    if (value(id) !== '') body[field] = parseInt(value(id), 10);
  }
  body.mechanics = readMechanics(e.target);
  const result = document.getElementById('launchEditionResult');
  if (!(body.endDate > body.startDate)) {
    result.innerHTML = '<span class="err">La fin doit être après le début</span>';
    return;
  }
  if (!await askConfirm({
    title: `Lancer l'édition ${body.editionId} ?`,
    body: [`Du ${formatDay(body.startDate)} au ${formatDay(body.endDate)}.`,
      'Les membres de la ligue seront invités à confirmer leur participation depuis leur dashboard.',
      "Tant qu'elle n'a pas commencé, tu pourras encore changer ses dates et ses réglages."],
    ok: "Lancer l'édition",
  })) return;
  try {
    const data = await adminJson(`/admin/leagues/${encodeURIComponent(managed.leagueId)}/editions`, { method: 'POST', body });
    addLog(`Édition ${body.editionId} lancée (${body.startDate} → ${body.endDate})${data.participantsAdded ? `, ${data.participantsAdded} inscrit(s) en attente ajouté(s)` : ''}`);
    // Première édition (L59) : l'admin la gère désormais depuis cette page
    if (!managed.editionId) {
      window.location.href = `admin.html?ligue=${encodeURIComponent(managed.leagueId)}&edition=${encodeURIComponent(body.editionId)}`;
      return;
    }
    loadLeague();
  } catch (error) {
    result.innerHTML = `<span class="err">${escapeHtml(error.message)}</span>`;
    addLog(`Erreur lancement: ${error.message}`);
  }
});

// ============================================
// TOUTES LES LIGUES (super-admin, L51c) : liste, création, admins
// ============================================
let leaguesCache = [];

async function loadLeagues() {
  const container = document.getElementById('leaguesContent');
  try {
    const { leagues, withoutLeague } = await adminJson('/admin/leagues');
    leaguesCache = leagues;
    container.innerHTML = renderLeagues(leagues, withoutLeague);
  } catch (error) {
    container.innerHTML = `<p class="err">${escapeHtml(error.message)}</p>`;
    addLog(`Erreur liste des ligues: ${error.message}`);
  }
}

function renderLeagues(leagues, withoutLeague) {
  const rows = leagues.map(league => {
    const current = league.editions.find(e => e.editionId === league.currentEditionId);
    const editions = (league.editions.length
      ? league.editions.map(e => `${escapeHtml(e.editionId)} <span class="hint">(${e.participants})</span>`).join(', ')
      : '<span class="muted">aucune</span>')
      + (league.waiting ? ` <span class="warn" style="font-size: 13px;">· ${league.waiting} en attente</span>` : '');
    // Lien admin (L59) : tant qu'il n'a pas servi
    const adminLinkCell = league.adminCode
      ? `<button class="btn btn-ghost btn-sm" data-copy-admin="${escapeHtml(league.id)}">Copier le lien admin</button>`
      : `<button class="btn btn-ghost btn-sm" data-new-admin-code="${escapeHtml(league.id)}">Nouveau lien admin</button>`;
    const manageLink = `admin.html?ligue=${encodeURIComponent(league.id)}${current ? `&edition=${encodeURIComponent(current.editionId)}` : ''}`;
    const isManaged = league.id === managed.leagueId;
    const admins = league.admins.length ? league.admins.map(a => escapeHtml(a.name)).join(', ') : '<span class="muted">aucun</span>';
    const checkboxes = league.members.length
      ? league.members.map(m => `
          <label style="display: inline-flex; gap: 6px; align-items: center; margin: 0 12px 6px 0; font-size: 13px;">
            <input type="checkbox" value="${escapeHtml(m.id)}" ${league.admins.some(a => a.id === m.id) ? 'checked' : ''}> ${escapeHtml(m.name)}
          </label>`).join('')
        + `<div><button class="btn btn-primary btn-sm" data-save-admins="${escapeHtml(league.id)}">Enregistrer les admins</button></div>`
      : '<p class="hint">Aucun membre pour l\'instant : envoie le lien admin au futur admin, il réglera la ligue et invitera les joueurs.</p>';
    return `
      <tr class="${isManaged ? 'is-current' : ''}">
        <td><strong>${escapeHtml(league.name)}</strong><div class="hint" style="margin: 0;">${escapeHtml(league.id)}</div></td>
        <td>${editions}</td>
        <td>
          ${admins}
          <div style="margin-top: 6px;">${adminLinkCell}</div>
          <details style="margin-top: 6px;" data-admins-of="${escapeHtml(league.id)}">
            <summary class="hint" style="cursor: pointer; margin: 0;">Modifier</summary>
            <div style="margin-top: 8px;">${checkboxes}</div>
          </details>
        </td>
        <td class="center">${isManaged ? '<span class="hint">gérée ici</span>' : `<a href="${manageLink}" style="color: #22d3ee;">Gérer</a>`}</td>
      </tr>`;
  }).join('');

  const orphans = withoutLeague.length
    ? `<p class="hint" style="margin-top: 12px;">Comptes sans ligue (${withoutLeague.length}) : ${withoutLeague.map(a => escapeHtml(a.name || a.id)).join(', ')}</p>`
    : '';

  return `
    <table class="admin-table">
      <thead><tr><th>Ligue</th><th>Éditions <span class="hint">(participants)</span></th><th>Admins</th><th></th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4" class="muted">Aucune ligue</td></tr>'}</tbody>
    </table>
    ${orphans}`;
}

/** Copie un lien dans le presse-papiers (sinon l'affiche à copier à la main). */
async function copyLink(link, label) {
  try {
    await navigator.clipboard.writeText(link);
    addLog(`${label} copié`);
  } catch {
    window.prompt('Copie ce lien :', link);
  }
}

/** Nouveau lien admin (L59, super-admin) : l'ancien, s'il n'a pas servi, ne marche plus. */
async function regenerateAdminCode(leagueId) {
  if (!await askConfirm({
    title: 'Créer un nouveau lien admin ?',
    warn: "L'ancien lien, s'il n'a pas servi, ne marchera plus.",
    ok: 'Nouveau lien',
    danger: true,
  })) return false;
  try {
    await adminJson(`/admin/leagues/${encodeURIComponent(leagueId)}/admin-code`, { method: 'POST' });
    addLog('Nouveau lien admin créé');
    if (isSuperAdmin()) loadLeagues();
    return true;
  } catch (error) {
    addLog(`Erreur lien admin: ${error.message}`);
    alert('Erreur: ' + error.message);
    return false;
  }
}

document.getElementById('leaguesContent').addEventListener('click', async (e) => {
  const copyAdmin = e.target.closest('[data-copy-admin]');
  if (copyAdmin) {
    const league = leaguesCache.find(l => l.id === copyAdmin.dataset.copyAdmin);
    if (league) await copyLink(adminLink(league), 'Lien admin');
    return;
  }
  const newAdminCode = e.target.closest('[data-new-admin-code]');
  if (newAdminCode) {
    if (await regenerateAdminCode(newAdminCode.dataset.newAdminCode) && newAdminCode.dataset.newAdminCode === managed.leagueId) loadLeague();
    return;
  }
  const leagueId = e.target.dataset?.saveAdmins;
  if (!leagueId) return;
  const box = document.querySelector(`[data-admins-of="${CSS.escape(leagueId)}"]`);
  const athleteIds = [...box.querySelectorAll('input[type="checkbox"]:checked')].map(c => c.value);
  const league = leaguesCache.find(l => l.id === leagueId);
  const names = league.members.filter(m => athleteIds.includes(m.id)).map(m => m.name).join(', ') || 'aucun';
  if (!await askConfirm({
    title: `Admins de « ${league.name} » ?`,
    body: [`Admins : ${names}.`, 'Un admin gère la ligue : invitations, éditions, réglages, activités.'],
    ok: 'Enregistrer',
  })) return;
  try {
    await adminJson(`/admin/leagues/${encodeURIComponent(leagueId)}/admins`, { method: 'PUT', body: { athleteIds } });
    addLog(`🛡️ Admins de ${league.name} : ${names}`);
    loadLeagues();
  } catch (error) {
    addLog(`Erreur admins: ${error.message}`);
    alert('Erreur: ' + error.message);
  }
});

document.getElementById('createLeagueForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('newLeagueName');
  const name = input.value.trim();
  if (!name) return;
  if (!await askConfirm({
    title: `Créer la ligue « ${name} » ?`,
    body: ["Ensuite : envoie le lien admin à l'organisateur."],
    ok: 'Créer la ligue',
  })) return;
  try {
    const { league } = await adminJson('/admin/leagues', { method: 'POST', body: { name } });
    addLog(`Ligue créée : ${league.name} (${league.id}), code ${league.inviteCode}`);
    input.value = '';
    // Lien admin (L59) : le futur admin règle la ligue, choisit les dates et invite les joueurs
    const link = adminLink(league);
    document.getElementById('createLeagueResult').innerHTML =
      `Ligue <strong>${escapeHtml(league.name)}</strong> créée. Envoie ce lien à son futur admin (il ne sert qu'une fois) :
       <div class="invite-code" style="font-size: 13px; word-break: break-all; margin: 8px 0;">${escapeHtml(link)}</div>
       <button class="btn btn-ghost btn-sm" id="copyNewAdminLink">Copier le lien admin</button>
       <a href="admin.html?ligue=${encodeURIComponent(league.id)}" style="color: #22d3ee; margin-left: 8px;">Gérer la ligue moi-même →</a>`;
    document.getElementById('copyNewAdminLink').addEventListener('click', () => copyLink(link, 'Lien admin'));
    loadLeagues();
  } catch (error) {
    addLog(`Erreur création de ligue: ${error.message}`);
    alert('Erreur: ' + error.message);
  }
});

// ============================================
// MAINTENANCE (super-admin) : challenge des éliminés, Strava, diagnostic
// ============================================
function getSeasonInput() {
  const seasonNumber = parseInt(document.getElementById('elimSeasonNumber').value, 10);
  if (!seasonNumber || seasonNumber < 1) {
    alert('Veuillez entrer un numéro de saison valide');
    return null;
  }
  return seasonNumber;
}

document.getElementById('freezeElimBtn').addEventListener('click', async () => {
  const seasonNumber = getSeasonInput();
  if (!seasonNumber) return;
  if (!await askConfirm({
    title: `Figer le challenge des éliminés de la saison ${seasonNumber} ?`,
    body: ['Le classement des éliminés est gravé avec les activités reçues à cet instant ; les points du classement général en découlent.'],
    ok: 'Figer',
  })) return;
  try {
    await adminJson(ed(`/admin/freeze-elim-challenge/${seasonNumber}`), { method: 'POST', body: {} });
    addLog(`Challenge des éliminés S${seasonNumber} figé`);
    alert(`Challenge des éliminés de la saison ${seasonNumber} figé`);
    refreshAfterFreezeChange();
  } catch (error) {
    addLog(`Erreur: ${error.message}`);
    alert('Erreur: ' + error.message);
  }
});

document.getElementById('unfreezeElimBtn').addEventListener('click', async () => {
  const seasonNumber = getSeasonInput();
  if (!seasonNumber) return;
  if (!await askConfirm({
    title: `Défiger le challenge des éliminés de la saison ${seasonNumber} ?`,
    warn: 'Le classement gravé est effacé : il sera recalculé, et les points du classement général peuvent changer.',
    ok: 'Défiger',
    danger: true,
  })) return;
  try {
    const data = await adminJson(ed(`/admin/unfreeze-elim-challenge/${seasonNumber}`), { method: 'POST' });
    if (!data.success) throw new Error(`Le challenge des éliminés de la saison ${seasonNumber} n'était pas figé`);
    addLog(`Challenge des éliminés S${seasonNumber} défigé`);
    alert(`Challenge des éliminés de la saison ${seasonNumber} défigé`);
    refreshAfterFreezeChange();
  } catch (error) {
    addLog(`Erreur: ${error.message}`);
    alert('Erreur: ' + error.message);
  }
});

document.getElementById('stravaStatusBtn').addEventListener('click', async () => {
  const box = document.getElementById('stravaStatus');
  box.innerHTML = '<span class="warn">Interrogation de Strava...</span>';
  try {
    const data = await adminJson('/admin/strava/status');
    const sub = data.subscriptions?.[0];
    box.innerHTML = data.active
      ? `<span class="ok">Abonnement actif</span> <span class="hint">n° ${escapeHtml(sub?.id)} → ${escapeHtml(sub?.callback_url)}</span>`
      : '<span class="err">Aucun abonnement aux webhooks : les activités n\'arrivent plus qu\'à la synchro avant le gel</span>';
  } catch (error) {
    box.innerHTML = `<span class="err">${escapeHtml(error.message)}</span>`;
  }
});

/** Quota d'appels Strava de l'application (L60) : 15 minutes et jour, lectures comprises. */
function stravaQuotaLine(q) {
  if (!q) return '';
  const pair = (used, limit) => {
    const ratio = used / limit;
    const cls = ratio >= 0.9 ? 'err' : ratio >= 0.6 ? 'warn' : 'ok';
    return `<span class="${cls}">${used} / ${limit}</span>`;
  };
  const blocked = q.blockedUntil
    ? ` · <span class="err">appels suspendus jusqu'à ${new Date(q.blockedUntil).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</span>`
    : '';
  const source = q.lastHeadersAt ? '' : ' <span class="hint">(compté par le serveur depuis son démarrage : Strava n\'a pas encore répondu)</span>';
  return `<div>Quota Strava : 15 min ${pair(q.usage.all[0], q.limits.all[0])}, jour ${pair(q.usage.all[1], q.limits.all[1])}`
    + ` · lectures : 15 min ${pair(q.usage.read[0], q.limits.read[0])}, jour ${pair(q.usage.read[1], q.limits.read[1])}${blocked}${source}</div>`;
}

document.getElementById('diagnosticBtn').addEventListener('click', async () => {
  const box = document.getElementById('diagnosticResult');
  box.innerHTML = '<span class="warn">...</span>';
  try {
    const d = await adminJson('/admin/diagnostic');
    const a = d.athletes;
    const w = d.webhooks;
    box.innerHTML = `
      <div>${a.total} comptes · ${a.withToken} reliés à Strava ${a.expired ? `<span class="hint">(${a.expired} jeton(s) à renouveler à leur prochaine utilisation)</span>` : ''}</div>
      <div>${a.passwordScrypt} mot(s) de passe au nouveau format ${a.passwordLegacyOnly ? `· <span class="warn">${a.passwordLegacyOnly} à l'ancien format seulement</span>` : ''}</div>
      <div>Webhooks sur 24 h : ${w.last24h} (${w.success} réussis${w.failed ? `, <span class="err">${w.failed} en échec</span>` : ''})${w.pendingRetry ? ` · <span class="warn">${w.pendingRetry} à rejouer</span>` : ''}</div>
      ${stravaQuotaLine(d.strava)}
      ${d.serverClock ? `<div>Fuseau du serveur : <span class="${d.serverClock.tz === 'Europe/Paris' ? 'ok' : 'err'}">${escapeHtml(d.serverClock.tz || 'non défini')}</span> (UTC${d.serverClock.utcOffsetMinutes >= 0 ? '+' : ''}${d.serverClock.utcOffsetMinutes / 60})</div>` : ''}
      <div class="hint">au ${new Date(d.timestamp).toLocaleString('fr-FR')}</div>`;
  } catch (error) {
    box.innerHTML = `<span class="err">${escapeHtml(error.message)}</span>`;
  }
});

// ============================================
// INIT
// ============================================
checkAuth();
