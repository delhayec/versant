/**
 * ============================================
 * DASHBOARD PERSONNEL - VERSANT 2026 v2.0
 * ============================================
 * - Jokers du challenge principal
 * - Bonus éphémères du challenge des éliminés
 */

import {
  CHALLENGE_CONFIG, JOKER_TYPES, BONUS_TYPES,
  getRoundDates,
  getGlobalRoundNumber,
  getSeasonNumber, isTeamSeason,
  getRoundInSeason, getRoundsPerSeason, getRoundsForSeason,
  getSpecialRuleForRound, getEffectiveNbEliminations, ROUND_RULES,
  getAthleteColor, getAthleteInitials,
  fetchWithTimeout, loadSeasonPlanning,
  getDayInRound as getDayInRoundAt, getRoundDuration, getLastJokerDay, mechanicActive, mechanicStartSeason, rulesActive,
  setFrozenCache,
  onDomReady,
  loadParticipants
} from './config.js';
import { picto, medal } from './pictos.js?v=20261119a';
import { cleanActivities, computeAthleteStats, athletePodiums } from './achievements.js?v=20261123b';
import { calculateYearlyStandings } from './standings-engine.js';
import { motifClass } from './motifs.js';
import { formatDate, formatElevation } from './ui.js?v=20261207c';

const API_BASE = '/api';
const LEAGUE_ID = CHALLENGE_CONFIG.leagueId;
const INITIAL_JOKER_STOCK = 2;

let currentUser = null;
// Fiche d'un autre joueur (dashboard.html?athlete=ID, depuis le classement
// général) : lecture seule, sans bonus ni ligue ni action.
const VIEW_ATHLETE_ID = new URLSearchParams(location.search).get('athlete');
const isViewingOther = () => !!VIEW_ATHLETE_ID && VIEW_ATHLETE_ID !== String(getCurrentUserId() || '');
let allActivities = [];
let jokerUsageCache = [];
let bonusData = null; // Bonus éphémère du joueur
let bonusChoices = null; // Choix de bonus en attente
let isPlayerEliminated = false; // Statut éliminé du joueur courant

// ============================================
// ROUND CONFIGS (config admin — round_configs.json)
// ============================================
let roundConfigsCache = {};
// Rang et D+ du round de chaque joueur, pour les fiches de cible
let roundStanding = new Map();

async function loadRoundConfigs() {
  try {
    const res = await fetch(`${API_BASE}/round-configs`);
    if (res.ok) {
      roundConfigsCache = await res.json();
    }
  } catch (e) {
    console.warn('Impossible de charger round-configs:', e.message);
    roundConfigsCache = {};
  }
}

function getRoundConfig(roundNumber) {
  return roundConfigsCache[String(roundNumber)] || null;
}

function isNoBonusRound(roundNumber) {
  const config = getRoundConfig(roundNumber);
  return config?.specialRule === 'no_bonus';
}

function isFinaleRoundEffective(roundNumber) {
  const config = getRoundConfig(roundNumber);
  return config?.type === 'finale';
}

function getRoundTypeLabel(roundNumber) {
  const config = getRoundConfig(roundNumber);
  if (!config?.type || config.type === 'standard') return null;
  const labels = {
    finale: 'Finale',
    bonus_round: 'Round bonus',
    no_eliminations: 'Sans élimination'
  };
  return labels[config.type] || null;
}

// Rang d'un round (numéro global) dans sa saison : « Round 2 » plutôt que « Round 57 »
function seasonRoundOf(globalRound) {
  const start = getRoundDates(globalRound).start;
  const at = new Date(start.getTime() + 60 * 1000);
  return { round: getRoundInSeason(at), season: getSeasonNumber(at) };
}
function roundLabel(globalRound) {
  const { round, season } = seasonRoundOf(globalRound);
  const current = getSeasonNumber(new Date());
  return season !== current ? `Round ${round} (saison ${season})` : `Round ${round}`;
}

function getRoundSpecialRuleLabel(roundNumber) {
  const config = getRoundConfig(roundNumber);
  if (!config?.specialRule || config.specialRule === 'standard') return null;
  const labels = {
    handicap: 'Handicap',
    no_bonus: 'Sans bonus (D+ pur)',
    pluie_qui_mouille: 'La pluie qui mouille'
  };
  return labels[config.specialRule] || config.specialRule;
}



// ============================================
// AUTHENTIFICATION
// ============================================
function getCurrentUserId() {
  return localStorage.getItem('versant_athlete_id');
}

function getAuthToken() {
  return localStorage.getItem('versant_token');
}

/**
 * Fetch authentifié avec gestion automatique des erreurs 401
 * Redirige vers login si la session a expiré
 */
async function authFetch(url, options = {}) {
  const token = getAuthToken();
  if (!token) {
    handleSessionExpired();
    throw new Error('Non authentifié');
  }

  const authOptions = {
    ...options,
    headers: {
      ...options.headers,
      'Authorization': `Bearer ${token}`,
      'Cache-Control': 'no-cache'
    }
  };

  const response = await fetch(url, authOptions);

  if (response.status === 401) {
    handleSessionExpired();
    throw new Error('Session expirée');
  }

  return response;
}

/**
 * Gère l'expiration de session : nettoie et redirige
 */
function handleSessionExpired() {
  console.warn('Session expirée, redirection vers login...');
  localStorage.removeItem('versant_athlete_id');
  localStorage.removeItem('versant_token');

  // Afficher un message avant redirection
  alert('Votre session a expiré. Veuillez vous reconnecter.');
  window.location.href = 'login.html';
}

// ============================================
// CHARGEMENT DES DONNÉES
// ============================================
async function loadCurrentUser() {
  try {
    const athleteId = getCurrentUserId();
    if (!athleteId) {
      throw new Error('Non connecté');
    }

    const res = await fetchWithTimeout(`${API_BASE}/athletes/${LEAGUE_ID}`);
    if (!res.ok) throw new Error('Erreur chargement');

    const athletes = await res.json();
    const shownId = isViewingOther() ? VIEW_ATHLETE_ID : athleteId;
    currentUser = athletes.find(a => String(a.id) === String(shownId));

    if (!currentUser) {
      throw new Error('Athlète non trouvé');
    }

    return currentUser;
  } catch (error) {
    console.error('Erreur chargement utilisateur:', error);
    // Pas connecté : page de connexion. Réseau coupé ou serveur qui redémarre :
    // on garde la session (seul un 401, dans authFetch, la ferme).
    if (!getCurrentUserId()) { window.location.href = 'login.html'; return; }
    showNotification('Impossible de charger ton profil pour le moment. Vérifie ta connexion puis recharge la page.', 'error');
  }
}

async function loadActivities() {
  try {
    const res = await fetchWithTimeout(`${API_BASE}/activities/${LEAGUE_ID}`);
    if (!res.ok) throw new Error('Erreur chargement activités');

    allActivities = await res.json();
    return allActivities;
  } catch (error) {
    console.error('Erreur chargement activités:', error);
    return [];
  }
}

async function loadJokersFromServer() {
  try {
    const res = await fetchWithTimeout(`${API_BASE}/jokers/all`);
    if (!res.ok) {
      console.warn('Impossible de charger les jokers');
      return [];
    }
    const data = await res.json();
    // Normaliser: gérer le format objet {athletes, usage, config} ET le format tableau []
    jokerUsageCache = Array.isArray(data) ? data :
      (data && Array.isArray(data.usage)) ? data.usage : [];
    return jokerUsageCache;
  } catch (error) {
    console.error('Erreur chargement jokers:', error);
    return [];
  }
}

/**
 * Charge le bonus éphémère du joueur
 */
async function loadBonusFromServer() {
  try {
    const cacheBuster = Date.now();
    const res = await authFetch(`${API_BASE}/bonuses/my?_=${cacheBuster}`, {
      cache: 'no-store'
    });

    if (!res.ok) {
      console.warn('Impossible de charger le bonus');
      return null;
    }

    const data = await res.json();
    bonusData = data.bonus;
    return bonusData;
  } catch (error) {
    // Si c'est une erreur de session, authFetch a déjà géré la redirection
    if (error.message !== 'Session expirée' && error.message !== 'Non authentifié') {
      console.error('Erreur chargement bonus:', error);
    }
    return null;
  }
}

/**
 * Vérifie si le joueur a des choix de bonus en attente
 */
async function loadBonusChoices() {
  try {
    const cacheBuster = Date.now();
    const res = await authFetch(`${API_BASE}/bonuses/choices?_=${cacheBuster}`, {
      cache: 'no-store'
    });

    if (!res.ok) return null;

    const data = await res.json();
    if (data.hasChoice) {
      bonusChoices = data.choices;
    }
    return bonusChoices;
  } catch (error) {
    // Si c'est une erreur de session, authFetch a déjà géré la redirection
    if (error.message !== 'Session expirée' && error.message !== 'Non authentifié') {
      console.error('Erreur chargement choix bonus:', error);
    }
    return null;
  }
}

// ============================================
// CALCULS
// ============================================
function getJokerStock(participantId) {
  const pid = String(participantId);
  const stock = {};

  // Même formule que l'admin et jokers.js : les admin_refund ajoutent +1
  Object.keys(JOKER_TYPES).forEach(jokerId => {
    const entries = jokerUsageCache.filter(
      u => String(u.athlete_id) === pid && u.joker_id === jokerId
    );
    const refunds = entries.filter(u => u.status === 'admin_refund').length;
    const usedCount = entries.length - refunds;
    stock[jokerId] = Math.max(0, Math.min(5, INITIAL_JOKER_STOCK - usedCount + refunds));
  });

  return stock;
}

function getPendingJokers(participantId, currentRoundNumber) {
  const pid = String(participantId);
  return jokerUsageCache.filter(
    u => String(u.athlete_id) === pid && u.round_number === currentRoundNumber + 1
  );
}

function getCurrentRound() {
  return getGlobalRoundNumber(new Date());
}

function getDayInRound() {
  // Calendrier réel (durée variable en saison Deadline), minuit local
  return getDayInRoundAt(new Date());
}

// ============================================
// UTILITAIRES
// ============================================
// formatDate / formatElevation : voir import depuis ui.js (source unique).

// ============================================
// AFFICHAGE - HEADER & STATS
// ============================================
function renderHeader() {
  const nameEl = document.getElementById('athleteName');
  if (nameEl && currentUser) {
    const name = String(currentUser.name).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    // DA : le cartouche d'une planche technique (joueur, motif, rang du round).
    // Le motif suit l'ordre de la liste des participants, chargée ici à part.
    nameEl.innerHTML = `<span class="da-off-only">${name}</span>
      <span class="da-only da-cartouche">
        <span class="da-cartouche__cell"><span class="da-cartouche__lbl">Joueur</span><b>${name}</b></span>
        <span class="da-cartouche__cell"><span class="da-cartouche__lbl">Motif</span><span class="da-cartouche__motif"></span></span>
        <span class="da-cartouche__cell"><span class="da-cartouche__lbl">Rang</span><b id="cartoucheRank">–</b></span>
      </span>`;
    loadParticipants().then(() => {
      const cls = motifClass(currentUser.id);
      if (cls) nameEl.querySelector('.da-cartouche__motif').className = `da-cartouche__motif ${cls}`;
    }).catch(() => {});
  }
}

/**
 * Calcule et affiche toutes les statistiques du joueur
 */
async function renderStats() {
  if (!currentUser) return;

  const userId = String(currentUser.id);

  // Charger les données nécessaires
  const frozenResults = await loadFrozenResults();
  const athletes = await loadAllAthletes();

  // Si pas d'athlètes chargés, utiliser les données locales
  const athletesList = athletes.length > 0 ? athletes : [currentUser];

  // Déterminer le statut du joueur (actif ou éliminé)
  const eliminationInfo = getEliminationInfo(userId, frozenResults, athletesList);
  const isEliminated = eliminationInfo.isEliminated;
  isPlayerEliminated = isEliminated;

  // Calculer les dates du round actuel
  const currentRound = getCurrentRound();
  const roundDates = getRoundDates(currentRound);

  // Activités du round actuel
  const roundActivities = allActivities.filter(a => {
    const date = new Date(a.start_date);
    return date >= roundDates.start && date <= roundDates.end;
  });

  // D+ du round pour cet utilisateur
  roundStanding = new Map(calculateRankingFromActivities(roundActivities, athletesList)
    .map(e => [String(e.id), { rank: null, elevation: e.elevation }]));
  const userRoundActivities = roundActivities.filter(a => String(a.athlete_id) === userId);
  const roundElevation = userRoundActivities.reduce((sum, a) => sum + (a.total_elevation_gain || 0), 0);

  // D+ total saison (depuis le début de l'année/saison)
  const seasonStart = new Date(CHALLENGE_CONFIG.yearStartDate);
  const userActivities = allActivities.filter(a => {
    const date = new Date(a.start_date);
    return String(a.athlete_id) === userId && date >= seasonStart;
  });
  const totalElevation = userActivities.reduce((sum, a) => sum + (a.total_elevation_gain || 0), 0);

  // Calculer la position dans le challenge actuel
  let challengeRank = '-';
  let challengeTotal = '-';

  if (isEliminated) {
    // Challenge des éliminés : calculer le classement parmi les éliminés
    const eliminatedRanking = calculateEliminatedRanking(frozenResults, allActivities, athletesList);
    const myRank = eliminatedRanking.findIndex(e => String(e.id) === userId) + 1;
    if (myRank > 0) {
      challengeRank = myRank;
      challengeTotal = eliminatedRanking.length;
    }
  } else {
    // Challenge principal : calculer le classement parmi les actifs
    const activeAthletes = getActiveAthletes(frozenResults, athletesList);

    // Calculer le classement D+ du round actuel
    const ranking = calculateRankingFromActivities(roundActivities, activeAthletes);
    ranking.forEach((e, i) => roundStanding.set(String(e.id), { rank: i + 1, elevation: e.elevation }));
    const myRank = ranking.findIndex(e => String(e.id) === userId) + 1;

    if (myRank > 0) {
      challengeRank = myRank;
      challengeTotal = ranking.length;
    } else if (activeAthletes.length > 0) {
      // L'utilisateur n'a pas d'activité ce round mais est actif
      challengeRank = activeAthletes.length; // Dernier par défaut
      challengeTotal = activeAthletes.length;
    }
  }

  // Classement général : le même calcul que l'accueil (challenge principal,
  // challenge des éliminés, bonus). L'ancien calcul ne comptait que les points
  // du principal : rang et points ne correspondaient pas à l'accueil.
  let overallRank = '-';
  let totalPoints = 0;
  try {
    const bonusRes = await fetch('/api/bonuses/all');
    const allBonuses = bonusRes.ok ? await bonusRes.json() : [];
    const yearly = calculateYearlyStandings(allActivities, new Date(), frozenResults, allBonuses, frozenResults?.seasonBonuses || {}) || [];
    const mine = yearly.find(e => String(e.participant?.id) === userId);
    if (mine) {
      overallRank = mine.rank || yearly.indexOf(mine) + 1;
      totalPoints = mine.totalPoints || 0;
    }
  } catch (error) {
    console.warn('Classement général indisponible, calcul simplifié :', error);
    const generalRanking = calculateGeneralRanking(frozenResults, athletesList);
    const myGeneralEntry = generalRanking.find(e => String(e.id) === userId);
    overallRank = myGeneralEntry ? generalRanking.indexOf(myGeneralEntry) + 1 : '-';
    totalPoints = myGeneralEntry?.points || 0;
  }

  // ============================================
  // AFFICHAGE
  // ============================================

  const cartoucheRank = document.getElementById('cartoucheRank');
  if (cartoucheRank) cartoucheRank.textContent = challengeRank === '-' ? '–' : `${challengeRank} / ${challengeTotal}`;

  // Statut du challenge
  const challengeStatusEl = document.getElementById('challengeStatus');
  if (challengeStatusEl) {
    if (isEliminated) {
      challengeStatusEl.innerHTML = `
        <span class="da-off-only"><span style="color: #a855f7;">Éliminés</span>
        <span style="font-size: 0.75rem; color: rgba(255,255,255,0.5);">(R${eliminationInfo.roundInSeason ?? eliminationInfo.round})</span></span>
        <span class="da-only"><span class="da-elim-word">ÉLIMINÉ R${eliminationInfo.roundInSeason ?? eliminationInfo.round}</span> <span class="da-struck">Actif</span></span>
      `;
    } else {
      challengeStatusEl.innerHTML = `<span class="da-off-only" style="color: #10b981;">Principal</span><span class="da-only">Actif</span>`;
    }
  }

  // D+ du round
  const roundElevationEl = document.getElementById('roundElevation');
  if (roundElevationEl) {
    roundElevationEl.textContent = formatElevation(roundElevation);
    // Colorer selon la position
    roundElevationEl.style.color = ''; // Reset
    if (!isEliminated && challengeRank !== '-' && challengeTotal !== '-') {
      if (challengeRank <= 3) {
        roundElevationEl.style.color = '#10b981'; // Vert - top 3
      } else if (challengeRank > challengeTotal - 2 && challengeTotal > 2) {
        roundElevationEl.style.color = '#ef4444'; // Rouge - zone danger
      }
    }
  }

  // Position dans le challenge
  const challengeRankEl = document.getElementById('challengeRank');
  if (challengeRankEl) {
    if (challengeRank !== '-' && challengeTotal !== '-') {
      let rankColor = '';
      if (challengeRank === 1) rankColor = 'color: #fbbf24;'; // Or
      else if (challengeRank === 2) rankColor = 'color: #d1d5db;'; // Argent
      else if (challengeRank === 3) rankColor = 'color: #cd7f32;'; // Bronze

      challengeRankEl.innerHTML = `<strong style="${rankColor}">${challengeRank}</strong><span style="color: rgba(255,255,255,0.5);">/${challengeTotal}</span>`;
    } else {
      challengeRankEl.textContent = '-';
    }
  }

  // Classement général
  const overallRankEl = document.getElementById('overallRank');
  if (overallRankEl) {
    if (overallRank !== '-' && athletesList.length > 0) {
      overallRankEl.innerHTML = `<strong>${overallRank}</strong><span style="color: rgba(255,255,255,0.5);">/${athletesList.length}</span>`;
    } else {
      overallRankEl.textContent = '-';
    }
  }

  // D+ total et activités
  const totalElevationEl = document.getElementById('totalElevation');
  if (totalElevationEl) {
    totalElevationEl.textContent = formatElevation(totalElevation);
  }

  const totalActivitiesEl = document.getElementById('totalActivities');
  if (totalActivitiesEl) {
    totalActivitiesEl.textContent = userActivities.length;
  }

  // Points
  const totalPointsEl = document.getElementById('totalPoints');
  if (totalPointsEl) {
    totalPointsEl.textContent = `${totalPoints} pts`;
  }
}

/**
 * Affiche les infos du round actuel
 */
function renderCurrentRound() {
  const currentRound = getCurrentRound();
  const dayInRound = getDayInRound();
  const roundDates = getRoundDates(currentRound);

  const currentRoundEl = document.getElementById('currentRoundNumber');
  if (currentRoundEl) {
    const { round, season } = seasonRoundOf(currentRound);
    currentRoundEl.textContent = `${round} / ${getRoundsForSeason(season)} · saison ${season}`;
  }

  const dayInRoundEl = document.getElementById('dayInRound');
  if (dayInRoundEl) {
    dayInRoundEl.textContent = `Jour ${dayInRound}/${getRoundDuration(getCurrentRound())}`;
  }

  const roundEndEl = document.getElementById('roundEndDate');
  if (roundEndEl) {
    roundEndEl.textContent = formatDate(roundDates.end);
  }

  const ruleEl = document.getElementById('nextRoundRule');
  if (ruleEl) {
    // règle et type du round (comme l'accueil), « Standard » sinon
    const rule = getSpecialRuleForRound(currentRound);
    const ruleName = rule && rule !== 'standard' ? (ROUND_RULES[rule]?.name || getRoundSpecialRuleLabel(currentRound)) : null;
    ruleEl.textContent = [getRoundTypeLabel(currentRound), ruleName].filter(Boolean).join(' · ') || 'Standard';
  }

  const elimEl = document.getElementById('nextRoundElim');
  if (elimEl) {
    // même priorité que l'accueil : config admin > règle spéciale > règle de base
    const rule = getSpecialRuleForRound(currentRound);
    const n = getEffectiveNbEliminations(currentRound)
      ?? (ROUND_RULES[rule]?.parameters?.eliminationsOverride || CHALLENGE_CONFIG.eliminationsPerRound);
    elimEl.textContent = n === 0 ? 'Aucune' : n === 1 ? 'Le dernier' : `${n} derniers`;
  }
}

// ============================================
// FONCTIONS DE CALCUL
// ============================================

/**
 * Charge les résultats figés depuis l'API
 */
async function loadFrozenResults() {
  try {
    const res = await fetch(`${API_BASE}/frozen-results`);
    if (!res.ok) return {};
    const data = await res.json();
    // Saisons réelles (durées variables) pour getSeasonNumber, getRoundInSeason…
    setFrozenCache(data);
    return data;
  } catch (error) {
    console.warn('Erreur chargement frozen results:', error);
    return {};
  }
}

/**
 * Charge tous les athlètes
 */
async function loadAllAthletes() {
  try {
    const res = await fetch(`${API_BASE}/athletes/${LEAGUE_ID}`);
    if (!res.ok) return [];
    return await res.json();
  } catch (error) {
    console.warn('Erreur chargement athlètes:', error);
    return [];
  }
}

/**
 * Rounds figés de la saison en cours, [numéro global, données], dans l'ordre.
 * Saison lue dans les rounds figés (champ seasonNumber), pas déduite d'un nombre
 * fixe de rounds par saison : la formule (joueurs - 1) / 2 rattachait le R52
 * (S9) à une « saison » R49-R56 et comptait les éliminés de la fin de S8.
 */
function getCurrentSeasonFrozenRounds(frozenResults) {
  if (!frozenResults?.rounds) return [];
  const currentSeason = getSeasonNumber(new Date(), frozenResults);
  return Object.entries(frozenResults.rounds)
    .filter(([, r]) => r?.frozen && Number(r.seasonNumber) === Number(currentSeason))
    .map(([k, r]) => [parseInt(k), r])
    .sort((a, b) => a[0] - b[0]);
}

/**
 * Détermine si un joueur est éliminé dans la saison en cours et à quel round
 */
function getEliminationInfo(athleteId, frozenResults) {
  const aid = String(athleteId);

  for (const [rn, roundData] of getCurrentSeasonFrozenRounds(frozenResults)) {
    if (roundData.eliminations?.some(e => String(e.id) === aid)) {
      return { isEliminated: true, round: rn, roundInSeason: roundData.roundInSeason };
    }
  }

  return { isEliminated: false, round: null };
}

/**
 * Récupère les athlètes encore actifs (non éliminés dans la saison en cours)
 */
function getActiveAthletes(frozenResults, allAthletes) {
  const eliminatedIds = new Set();

  // Ne compter que les éliminés de la saison en cours
  for (const [, roundData] of getCurrentSeasonFrozenRounds(frozenResults)) {
    (roundData.eliminations || []).forEach(e => eliminatedIds.add(String(e.id)));
  }

  return allAthletes.filter(a => !eliminatedIds.has(String(a.id)));
}

/**
 * Calcule le classement à partir des activités
 */
function calculateRankingFromActivities(activities, athletes) {
  return athletes
    .map(athlete => {
      const athleteActivities = activities.filter(a => String(a.athlete_id) === String(athlete.id));
      const elevation = athleteActivities.reduce((sum, a) => sum + (a.total_elevation_gain || 0), 0);
      return {
        id: athlete.id,
        name: athlete.name,
        elevation
      };
    })
    .sort((a, b) => b.elevation - a.elevation);
}

/**
 * Calcule le classement des éliminés de la saison en cours (D+ depuis leur élimination)
 */
function calculateEliminatedRanking(frozenResults, allActivities, allAthletes) {
  const eliminated = [];

  for (const [rn, roundData] of getCurrentSeasonFrozenRounds(frozenResults)) {
    if (roundData.eliminations) {
      roundData.eliminations.forEach(e => {
        eliminated.push({
          id: e.id,
          name: e.name,
          eliminatedRound: rn
        });
      });
    }
  }

  // Calculer le D+ de chaque éliminé depuis son élimination
  return eliminated
    .map(elim => {
      const eliminationRoundDates = getRoundDates(elim.eliminatedRound);
      const activitiesSinceElim = allActivities.filter(a => {
        return String(a.athlete_id) === String(elim.id) &&
               new Date(a.start_date) > eliminationRoundDates.end;
      });
      const elevation = activitiesSinceElim.reduce((sum, a) => sum + (a.total_elevation_gain || 0), 0);
      return { ...elim, elevation };
    })
    .sort((a, b) => b.elevation - a.elevation);
}

/**
 * Calcule le classement général (points accumulés depuis les résultats figés)
 */
function calculateGeneralRanking(frozenResults, allAthletes) {
  const pointsMap = {};
  allAthletes.forEach(a => {
    pointsMap[String(a.id)] = { id: a.id, name: a.name, points: 0 };
  });

  if (frozenResults && frozenResults.rounds) {
    for (const roundData of Object.values(frozenResults.rounds)) {
      if (roundData.ranking) {
        roundData.ranking.forEach(entry => {
          // Utiliser les mainPoints stockés dans les frozen results
          const pts = entry.mainPoints || 0;
          if (pts > 0 && pointsMap[String(entry.id)]) {
            pointsMap[String(entry.id)].points += pts;
          }
        });
      }
    }
  }

  return Object.values(pointsMap).sort((a, b) => b.points - a.points);
}

function renderActivities() {
  const list = document.getElementById('activitiesList');
  if (!list || !currentUser) return;

  const userActivities = allActivities
    .filter(a => String(a.athlete_id) === String(currentUser.id))
    .sort((a, b) => new Date(b.start_date) - new Date(a.start_date))
    .slice(0, 10);

  if (userActivities.length === 0) {
    list.innerHTML = '<div class="no-data">Aucune activité enregistrée</div>';
    return;
  }

  list.innerHTML = userActivities.map(activity => `
    <div class="activity-item">
      <div class="activity-info">
        <div class="activity-name">${activity.name || 'Activité'}</div>
        <div class="activity-meta">${formatDate(activity.start_date)}</div>
      </div>
      <div class="activity-elevation">+${Math.round(activity.total_elevation_gain || 0)}m</div>
    </div>
  `).join('');
}

// ============================================
// AFFICHAGE - ACHIEVEMENTS (podiums du joueur)
// ============================================
async function renderAchievements() {
  const section = document.getElementById('achievementsSection');
  const list = document.getElementById('achievementsList');
  if (!section || !list || !currentUser) return;
  try {
    const [frozen, athletes] = await Promise.all([loadFrozenResults(), loadAllAthletes()]);
    const stats = computeAthleteStats(cleanActivities(allActivities), frozen);
    const podiums = athletePodiums(stats, currentUser.id);
    const firstName = id => String(athletes.find(a => String(a.id) === String(id))?.name || '').split(' ')[0];
    const esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    list.innerHTML = podiums.length ? podiums.map(({ ach, rank, text, leaderId }) => `
      <div class="dash-ach${rank === 1 ? ' is-first' : ''}">
        <div class="achievement-badge ${ach.type}">${picto('succes-' + ach.id, ach.emoji, ach.name)}</div>
        <div class="dash-ach__info">
          <div class="dash-ach__name">${ach.name}</div>
          <div class="dash-ach__desc">${ach.desc}</div>
          <div class="dash-ach__rank">${medal(rank)}<span class="dash-ach__val">${text}</span>${rank > 1 && firstName(leaderId) ? `<span class="dash-ach__lead">derrière ${esc(firstName(leaderId))}</span>` : ''}</div>
        </div>
      </div>`).join('') : '<div class="no-data">Pas encore de podium : chaque sortie compte</div>';
    section.style.display = '';
  } catch (e) {
    console.warn('Achievements : calcul impossible', e);
  }
}

// ============================================
// AFFICHAGE - JOKERS
// ============================================
function renderJokers() {
  const grid = document.getElementById('jokersGrid');
  if (!grid || !currentUser) return;

  // Joueur éliminé : ses jokers restants restent visibles, mais grisés
  // (un éliminé ne peut plus les jouer)
  const elimNote = isPlayerEliminated ? `
      <div class="jokers-elim-note" style="grid-column: 1 / -1; text-align: center; padding: 8px 0 4px; color: rgba(255,255,255,0.5); font-size: 0.9rem;">
        Les joueurs éliminés ne peuvent plus jouer de jokers.${isViewingOther() ? '' : ' Concentre-toi sur le challenge des éliminés et tes bonus éphémères !'}
      </div>` : '';

  const jokerStock = getJokerStock(currentUser.id);
  const currentRound = getCurrentRound();
  const pendingJokers = getPendingJokers(currentUser.id, currentRound);

  // En saison Équipes : le bouclier est désactivé (toute l'équipe est éliminée
  // ou survit ensemble, le bouclier individuel n'a pas de sens).
  const isTeamMode = (() => {
    try { return isTeamSeason(getSeasonNumber(new Date())); } catch { return false; }
  })();
// Si le round courant est no_bonus (règle admin), TOUS les jokers sont désactivés
  // — que ce soit pour ce round ou le prochain, pour éviter la confusion utilisateur
  const isNoBonus = isNoBonusRound(currentRound);
  const jokersLocked = (() => {
    try { return !mechanicActive('jokers', getSeasonNumber(new Date())); } catch { return false; }
  })();
  grid.innerHTML = elimNote + Object.entries(JOKER_TYPES).map(([id, joker]) => {
    const count = jokerStock[id] || 0;
    const isPending = pendingJokers.some(j => j.joker_id === id);
    const isAvailable = count > 0 && !isPending;
const isDisabledByTeam = isTeamMode && id === 'bouclier';
    const isDisabledByNoBonus = isNoBonus;
    // Règles L54 : jokers verrouillés avant leur saison de déblocage
    const lockedFrom = jokersLocked ? mechanicStartSeason('jokers') : undefined;

    let statusClass = 'used';
    let statusText = 'Épuisé';
    let statusIcon = picto('refuse', '✗');

    if (isPlayerEliminated) {
      statusClass = 'disabled-nobonus';
      statusText = count > 0 ? `restant${count > 1 ? 's' : ''}` : 'Épuisé';
      statusIcon = count > 0 ? count : '';
    } else if (jokersLocked) {
      statusClass = 'disabled-nobonus';
      statusText = lockedFrom ? `Débloqué à la saison ${lockedFrom}` : 'Pas de jokers dans cette ligue';
      statusIcon = '';
    } else if (isDisabledByNoBonus) {
      statusClass = 'disabled-nobonus';
      statusText = 'Round au D+ pur';
      statusIcon = '';
    } else if (isDisabledByTeam) {
      statusClass = 'disabled-team';
      statusText = 'Désactivé en saison Équipes';
      statusIcon = '';
    } else if (isPending) {
      statusClass = 'pending';
      statusText = 'Programmé';
      statusIcon = '';
    } else if (isAvailable) {
      statusClass = 'available';
      statusText = `disponible${count > 1 ? 's' : ''}`;
      statusIcon = count;
    }

    return `
      <div class="joker-card ${statusClass}" data-joker="${id}" ${isDisabledByTeam ? 'data-disabled-team="true"' : ''} ${isDisabledByNoBonus ? 'data-disabled-nobonus="true"' : ''}>
        <div class="joker-icon">${picto(id, joker.icon, joker.name)}</div>
        <div class="joker-name">${joker.name}</div>
        <div class="joker-desc">${joker.description}</div>
        <div class="joker-count ${statusClass}">
          <strong>${statusIcon}</strong> ${statusText}
        </div>
      </div>
    `;
  }).join('');

  // Event listeners pour les jokers disponibles (mais pas pour le bouclier en team)
  if (isViewingOther() || isPlayerEliminated) return;   // lecture seule
  grid.querySelectorAll('.joker-card.available').forEach(card => {
    card.onclick = () => {
      const jokerId = card.dataset.joker;
      const joker = JOKER_TYPES[jokerId];
      if (joker.requiresTarget) {
        showJokerTargetModal(jokerId, joker);
      } else {
        showJokerConfirmModal(jokerId, joker);
      }
    };
  });
}

// ============================================
// AFFICHAGE - BONUS ÉPHÉMÈRES
// ============================================
function renderBonus() {
  const section = document.getElementById('bonusSection');
  const content = document.getElementById('bonusContent');

  if (!section || !content) return;

  // Si pas de bonus et pas de choix en attente, cacher la section
  if (!bonusData && !bonusChoices) {
    section.style.display = 'none';
    return;
  }

  section.style.display = 'block';

  // Si choix en attente, afficher le modal de choix
  if (bonusChoices && bonusChoices.length > 0) {
    showBonusChoiceModal();
    content.innerHTML = `
      <div class="bonus-card" style="cursor: pointer;" onclick="window.showBonusChoiceModal()">
        <div class="bonus-icon">${picto('cadeau', '🎁')}</div>
        <div class="bonus-name">Choisis ton bonus !</div>
        <div class="bonus-desc">Tu es le meilleur des 2 éliminés - Clique pour choisir ton bonus parmi 2 options</div>
        <div class="bonus-status">En attente de choix</div>
      </div>
    `;
    return;
  }

  // Afficher le bonus existant
  if (bonusData) {
    const bonusType = BONUS_TYPES[bonusData.bonus_id];
    if (!bonusType) {
      content.innerHTML = '<div class="no-data">Bonus inconnu</div>';
      return;
    }

    const isUsed = bonusData.status === 'used';
    const canUse = !isUsed && canActivateBonusNow(bonusData.bonus_id);
    const isAutomatic = bonusType.activation?.timing === 'automatique';

    content.innerHTML = `
      <div class="bonus-card ${isUsed ? 'used' : 'available'}" ${!isUsed && canUse ? `onclick="window.handleBonusClick('${bonusData.bonus_id}')"` : ''}>
        <div class="bonus-icon">${picto(bonusData.bonus_id, bonusType.icon, bonusType.name)}</div>
        <div class="bonus-name">${bonusType.name}</div>
        <div class="bonus-desc">${bonusType.effect}</div>
        ${bonusType.timing ? `<div class="bonus-timing">${bonusType.timing}</div>` : ''}
        <div class="bonus-status ${isUsed ? 'used' : ''}">
          ${isUsed ? `${picto('valide', '✓')} Utilisé` : (canUse ? `${picto('cible', '🎯')} Cliquez pour utiliser` : (isAutomatic ? 'Actif automatiquement' : 'Pas encore activable'))}
        </div>
        ${bonusData.target_athlete_name ? `
          <div class="bonus-target">
            ${picto('cible', '🎯')} Cible : <strong>${bonusData.target_athlete_name}</strong>
          </div>
        ` : ''}
        ${!canUse && !isUsed && !isAutomatic ? `
          <div class="bonus-timing-info">
            ${getBonusTimingInfo(bonusData.bonus_id)}
          </div>
        ` : ''}
      </div>
      ${!isUsed ? `
        <div class="bonus-help-text">
          <p><strong>Ton bonus est disponible jusqu'à la fin de la saison.</strong> Après, il disparaîtra.</p>
          <p>${isAutomatic
            ? 'Ce bonus s\'active automatiquement, tu n\'as rien à faire !'
            : 'Tu peux l\'utiliser maintenant ou le garder pour le moment idéal.'}</p>
        </div>
      ` : ''}
    `;
  }
}

/**
 * Vérifie si un bonus peut être activé maintenant
 */
function canActivateBonusNow(bonusId) {
  const bonusType = BONUS_TYPES[bonusId];
  if (!bonusType) return false;

  const timing = bonusType.activation.timing;
  const dayInRound = getDayInRound();

  switch (timing) {
    case '3_premiers_jours':
      return dayInRound <= 3;
    case 'jour_1':
      return dayInRound === 1;
    case '48h_apres_elimination':
      return true;
    case 'automatique':
      return false;
    default:
      return false;
  }
}

/**
 * Retourne une info sur le timing d'activation
 */
function getBonusTimingInfo(bonusId) {
  const bonusType = BONUS_TYPES[bonusId];
  if (!bonusType) return '';

  const timing = bonusType.activation.timing;

  switch (timing) {
    case '3_premiers_jours':
      return 'Activable les 3 premiers jours du round';
    case 'jour_1':
      return 'Activable uniquement le 1er jour du round';
    case '48h_apres_elimination':
      return 'Activable dans les 48h après élimination';
    case 'automatique':
      return 'S\'active automatiquement';
    default:
      return '';
  }
}

/**
 * Affiche le modal de choix de bonus (roguelite)
 */
function showBonusChoiceModal() {
  if (!bonusChoices || bonusChoices.length === 0) return;

  const modal = document.getElementById('bonusChoiceModal');
  const grid = document.getElementById('bonusChoiceGrid');

  if (!modal || !grid) return;

  grid.innerHTML = bonusChoices.map(bonusId => {
    const bonus = BONUS_TYPES[bonusId];
    if (!bonus) return '';

    // Catégorie avec icône
    const categoryMap = {
      'offensif': `${picto('duel', '⚔️')} Offensif`,
      'soutien': 'Soutien',
      'competitif': 'Compétitif',
      'defensif': `${picto('bouclier', '🛡️')} Défensif`,
      'pari': 'Pari',
      'piege': `${picto('trap', '🪤')} Piège`,
      'boost': 'Boost'
    };
    const categoryLabel = categoryMap[bonus.category] || '';

    return `
      <div class="bonus-choice-option" onclick="window.selectBonus('${bonusId}')">
        <div class="bonus-icon">${picto(bonusId, bonus.icon, bonus.name)}</div>
        <div class="bonus-name">${bonus.name}</div>
        <div class="bonus-desc">${bonus.effect}</div>
        ${bonus.timing ? `<div class="bonus-timing">${bonus.timing.replace(' · ', '<br>')}</div>` : ''}
        ${categoryLabel ? `<div class="bonus-category">${categoryLabel}</div>` : ''}
      </div>
    `;
  }).join('');

  modal.style.display = 'flex';
}

/**
 * Sélectionne un bonus parmi les choix
 */
async function selectBonus(bonusId) {
  try {
    const response = await authFetch(`${API_BASE}/bonuses/assign`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ bonus_id: bonusId })
    });

    if (!response.ok) {
      const err = await response.json();
      throw new Error(err.error || 'Erreur serveur');
    }

    const result = await response.json();
    bonusData = result.bonus;
    bonusChoices = null;

    const modal = document.getElementById('bonusChoiceModal');
    if (modal) modal.style.display = 'none';

    renderBonus();

    const bonus = BONUS_TYPES[bonusId];
    showNotification(`${bonus.name} choisi !`, 'success');

  } catch (error) {
    if (error.message !== 'Session expirée' && error.message !== 'Non authentifié') {
      console.error('Erreur sélection bonus:', error);
      showNotification(error.message, 'error');
    }
  }
}

/**
 * Gère le clic sur un bonus pour l'utiliser
 */
function handleBonusClick(bonusId) {
  const bonusType = BONUS_TYPES[bonusId];
  if (!bonusType) return;

  if (bonusType.requiresTarget) {
    showBonusTargetModal(bonusId, bonusType);
  } else {
    showBonusConfirmModal(bonusId, bonusType);
  }
}

/**
 * Modal de sélection de cible pour les bonus
 */
function showBonusTargetModal(bonusId, bonusType) {
  fetch(`${API_BASE}/athletes/${LEAGUE_ID}`)
    .then(res => res.json())
    .then(async athletes => {
      let targets = athletes.filter(a => String(a.id) !== String(currentUser.id));
      // Malédiction (règles L54) : un des 3 joueurs juste au-dessus au round de l'élimination
      if (bonusType.targetType === 'eliminator' && window.EditionRules && bonusData?.elimination_round) {
        const round = await fetch(`${API_BASE}/frozen-results/round/${bonusData.elimination_round}`).then(r => r.ok ? r.json() : null).catch(() => null);
        const allowed = new Set(window.EditionRules.maledictionTargets(round?.round || round, currentUser.id));
        targets = targets.filter(a => allowed.has(String(a.id)));
      }

      const modal = document.createElement('div');
      modal.className = 'joker-selection-modal';
      modal.innerHTML = `
        <div class="joker-modal-container" style="border-color: rgba(168, 85, 247, 0.4);">
          <div class="modal-header" style="background: linear-gradient(135deg, rgba(168, 85, 247, 0.2), rgba(236, 72, 153, 0.1));">
            <span class="modal-header-icon">${picto(bonusId, bonusType.icon)}</span>
            <div class="modal-header-text">
              <div class="modal-header-title">${bonusType.name}</div>
              <div class="modal-header-subtitle">Choisissez votre cible</div>
            </div>
            <button class="modal-close-btn">&times;</button>
          </div>
          <div class="modal-body">
            <div class="modal-section">
              <div class="modal-section-title" style="color: #a855f7;">${picto('cible', '🎯')} Sélectionnez un joueur</div>
              <div class="target-selection-grid">
                ${sortTargets(targets).map(targetCard).join('')}
              </div>
            </div>

            <button class="modal-confirm-btn" style="background: linear-gradient(135deg, #a855f7, #ec4899);" disabled>
              <span class="btn-icon">${picto(bonusId, bonusType.icon)}</span>
              Sélectionnez une cible
            </button>
          </div>
        </div>
      `;

      document.body.appendChild(modal);

      let selectedTarget = null;

      modal.querySelector('.modal-close-btn').onclick = () => modal.remove();
      modal.onclick = (e) => { if (e.target === modal) modal.remove(); };

      modal.querySelectorAll('.target-card').forEach(card => {
        card.onclick = () => {
          modal.querySelectorAll('.target-card').forEach(c => c.classList.remove('selected'));
          card.classList.add('selected');
          selectedTarget = { id: card.dataset.id, name: card.dataset.name };

          const btn = modal.querySelector('.modal-confirm-btn');
          btn.disabled = false;
          btn.innerHTML = `<span class="btn-icon">${picto(bonusId, bonusType.icon)}</span> Cibler ${selectedTarget.name}`;
        };
      });

      modal.querySelector('.modal-confirm-btn').onclick = async () => {
        if (!selectedTarget) return;
        modal.remove();
        await useBonus(bonusId, selectedTarget.id);
      };
    });
}

/**
 * Modal de confirmation pour les bonus sans cible
 */
function showBonusConfirmModal(bonusId, bonusType) {
  const modal = document.createElement('div');
  modal.className = 'joker-selection-modal';
  modal.innerHTML = `
    <div class="joker-modal-container" style="border-color: rgba(168, 85, 247, 0.4);">
      <div class="modal-header" style="background: linear-gradient(135deg, rgba(168, 85, 247, 0.2), rgba(236, 72, 153, 0.1));">
        <span class="modal-header-icon">${picto(bonusId, bonusType.icon)}</span>
        <div class="modal-header-text">
          <div class="modal-header-title">${bonusType.name}</div>
          <div class="modal-header-subtitle">Confirmer l'activation</div>
        </div>
        <button class="modal-close-btn">&times;</button>
      </div>
      <div class="modal-body">
        <div class="modal-section">
          <div style="padding: 20px; background: rgba(168, 85, 247, 0.1); border: 1px solid rgba(168, 85, 247, 0.3); border-radius: 12px;">
            <p style="color: rgba(255,255,255,0.9); font-size: 1rem; margin: 0; line-height: 1.6;">
              <strong style="color: #a855f7;">Effet :</strong><br>
              ${bonusType.effect}
            </p>
          </div>
        </div>

        <button class="modal-confirm-btn" style="background: linear-gradient(135deg, #a855f7, #ec4899);">
          <span class="btn-icon">${picto(bonusId, bonusType.icon)}</span>
          Activer le bonus
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  modal.querySelector('.modal-close-btn').onclick = () => modal.remove();
  modal.onclick = (e) => { if (e.target === modal) modal.remove(); };

  modal.querySelector('.modal-confirm-btn').onclick = async () => {
    modal.remove();
    await useBonus(bonusId);
  };
}

/**
 * Utilise un bonus via l'API
 */
async function useBonus(bonusId, targetId = null) {
  try {
    const currentRound = getCurrentRound();

    const response = await authFetch(`${API_BASE}/bonuses/use`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        target_athlete_id: targetId,
        round_number: currentRound
      })
    });

    if (!response.ok) {
      const err = await response.json();
      throw new Error(err.error || 'Erreur serveur');
    }

    const result = await response.json();
    bonusData = result.bonus;

    renderBonus();

    const bonus = BONUS_TYPES[bonusId];
    showNotification(`${bonus.name} activé !`, 'success');

  } catch (error) {
    if (error.message !== 'Session expirée' && error.message !== 'Non authentifié') {
      console.error('Erreur utilisation bonus:', error);
      showNotification(error.message, 'error');
    }
  }
}

// ============================================
// MODALS JOKERS
// ============================================
function showJokerConfirmModal(jokerId, joker, targetId = null, targetName = null) {
  const currentRound = getCurrentRound();
  const dayInRound = getDayInRound();
  // Pas de joker sur le round en cours pendant ses 2 derniers jours (config.js::getLastJokerDay)
  const lastJokerDay = getLastJokerDay(currentRound);
  const jokerDaysLabel = lastJokerDay === 1 ? 'Jour 1 uniquement' : `Jours 1 à ${lastJokerDay} uniquement`;
  const canActivateNow = joker.canActivateNow && dayInRound <= lastJokerDay;
  const roundInSeason = getRoundInSeason(new Date());
  const roundsPerSeason = getRoundsForSeason(getSeasonNumber(new Date()));

  const modal = document.createElement('div');
  modal.className = 'joker-selection-modal';
  // Bouton d'activation à impact (sakuga-vfx, public/vendor/sakuga-vfx/) :
  // il s'écrase, s'inverse et une étoile éclate ; l'ancien bouton s'il manque.
  const fancy = !!window.customElements?.get('sakuga-button');

  // Construire les options de timing
  let timingOptionsHtml = '';
if (canActivateNow) {
    timingOptionsHtml = `
      <div class="timing-card selected" data-timing="now" data-round="${currentRound}">
        <div class="timing-card-label">Round actuel</div>
        <div class="timing-card-value">${roundInSeason} / ${roundsPerSeason}</div>
        ${(() => {
          const typeLabel = getRoundTypeLabel(currentRound);
          const ruleLabel = getRoundSpecialRuleLabel(currentRound);
          const badges = [];
          if (typeLabel) badges.push(typeLabel);
          if (ruleLabel) badges.push(ruleLabel);
          if (badges.length === 0) return '';
          return `<div style="margin-top: 6px; font-size: 11px; color: rgba(255,255,255,0.7); line-height: 1.4;">${badges.join(' · ')}</div>`;
        })()}
      </div>
      <div class="timing-card" data-timing="next" data-round="${currentRound + 1}">
        <div class="timing-card-label">Prochain round</div>
        <div class="timing-card-value">${roundLabel(currentRound + 1)}</div>
        <div class="timing-card-hint">Programmé</div>
      </div>
    `;
  } else {
    // Pendant les 2 derniers jours du round : round suivant uniquement
    timingOptionsHtml = `
      <div class="timing-card selected" data-timing="next" data-round="${currentRound + 1}">
        <div class="timing-card-label">Prochain round</div>
        <div class="timing-card-value">${roundLabel(currentRound + 1)}</div>
      </div>
      <div class="timing-card disabled" title="Pas de joker sur ce round pendant ses 2 derniers jours">
        <div class="timing-card-label">Round actuel</div>
        <div class="timing-card-value">Non disponible</div>
        <div class="timing-card-hint">${jokerDaysLabel}</div>
      </div>
    `;
  }

  modal.innerHTML = `
    <div class="joker-modal-container">
      <div class="modal-header">
        <span class="modal-header-icon">${picto(jokerId, joker.icon)}</span>
        <div class="modal-header-text">
          <div class="modal-header-title">${joker.name}</div>
          <div class="modal-header-subtitle">${targetName ? `Cible: ${targetName}` : 'Confirmer l\'activation'}</div>
        </div>
        <button class="modal-close-btn">&times;</button>
      </div>
      <div class="modal-body">
        <div class="modal-section">
          <div class="modal-section-title">Quand activer ?</div>
          <div class="timing-options-grid">
            ${timingOptionsHtml}
          </div>
        </div>

        <div class="modal-section">
          <div style="padding: 16px; background: rgba(34, 211, 238, 0.1); border: 1px solid rgba(34, 211, 238, 0.2); border-radius: 12px;">
            <p style="color: rgba(255,255,255,0.8); font-size: 0.9rem; margin: 0;">
              <strong style="color: #22d3ee;">Effet :</strong> ${joker.effect || joker.description}
            </p>
          </div>
        </div>

        ${fancy
          ? `<sakuga-button class="joker-activate" intensite="sobre"><span class="btn-icon">${picto(jokerId, joker.icon)}</span> Activer le joker</sakuga-button>`
          : `<button class="modal-confirm-btn">
          <span class="btn-icon">${picto(jokerId, joker.icon)}</span>
          Activer le joker
        </button>`}
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  // Gestion de la sélection du timing
   let selectedRound = canActivateNow ? currentRound : currentRound + 1;
   let activateNow = canActivateNow;
  modal.querySelectorAll('.timing-card:not(.disabled)').forEach(card => {
    card.onclick = () => {
      modal.querySelectorAll('.timing-card').forEach(c => c.classList.remove('selected'));
      card.classList.add('selected');
      selectedRound = parseInt(card.dataset.round);
      activateNow = card.dataset.timing === 'now';
    };
  });

  modal.querySelector('.modal-close-btn').onclick = () => modal.remove();
  modal.onclick = (e) => { if (e.target === modal) modal.remove(); };

  const confirmBtn = modal.querySelector('.joker-activate, .modal-confirm-btn');
  let sending = false;
  confirmBtn.onclick = async () => {
    if (sending) return;
    sending = true;
    try {
      const response = await authFetch(`${API_BASE}/jokers/use`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          joker_id: jokerId,
          target_athlete_id: targetId,
          round_number: selectedRound,
          activate_now: activateNow
        })
      });

      if (!response.ok) {
        const err = await response.json();
        throw new Error(err.error || 'Erreur serveur');
      }

      await loadJokersFromServer();
      renderJokers();

      const message = activateNow
        ? `${joker.name} activé pour ce round !`
        : `${joker.name} programmé pour le ${roundLabel(selectedRound).replace('Round', 'round')} !`;
      // La coche se pose sur le bouton, puis la fenêtre se ferme : l'impact a le temps d'être vu
      if (fancy) {
        confirmBtn.done(0);
        await new Promise(resolve => setTimeout(resolve, 900));
      }
      showNotification(message, 'success');
      modal.remove();
    } catch (error) {
      sending = false;
      if (error.message !== 'Session expirée' && error.message !== 'Non authentifié') {
        console.error('Erreur utilisation joker:', error);
        showNotification(error.message || 'Erreur lors de l\'activation', 'error');
      }
    }
  };
}

/**
 * Fiche de cible : le carré du joueur (couleur et motif de l'accueil), son
 * nom, son rang et son D+ du round. Les cibles suivent l'ordre du round.
 */
function sortTargets(list) {
  const key = t => roundStanding.get(String(t.id));
  return [...list].sort((a, b) => (key(a)?.rank ?? 999) - (key(b)?.rank ?? 999) || (key(b)?.elevation ?? 0) - (key(a)?.elevation ?? 0));
}
function targetCard(t) {
  const st = roundStanding.get(String(t.id));
  const meta = st ? `${st.rank ? `${st.rank}e · ` : ''}${formatElevation(st.elevation)}` : '';
  return `
    <div class="target-card" data-id="${t.id}" data-name="${t.name}">
      <div class="target-card-avatar ${motifClass(t.id)}" style="background: linear-gradient(135deg, ${getAthleteColor(t.id)}, ${getAthleteColor(t.id)}88)">
        <span class="da-initials">${getAthleteInitials(t.id)}</span>
      </div>
      <div class="target-card-name">${t.name}${meta ? `<small class="target-card-meta">${meta}</small>` : ''}</div>
    </div>`;
}

function showJokerTargetModal(jokerId, joker) {
  fetch(`${API_BASE}/athletes/${LEAGUE_ID}`)
    .then(res => res.json())
    .then(async athletes => {
      let opponents = athletes.filter(a => String(a.id) !== String(currentUser.id));
      // Règles L54, saison Équipes : les coéquipiers ne sont pas des cibles
      if (rulesActive() && isTeamSeason(getSeasonNumber(new Date()))) {
        const data = await fetch(`${API_BASE}/teams/round/${getCurrentRound()}`).then(r => r.ok ? r.json() : null).catch(() => null);
        const myTeam = (data?.teams || []).find(t => (t.members || []).some(m => String(m.id) === String(currentUser.id)));
        const mates = new Set((myTeam?.members || []).map(m => String(m.id)));
        opponents = opponents.filter(a => !mates.has(String(a.id)));
      }

      const modal = document.createElement('div');
      modal.className = 'joker-selection-modal';
      modal.innerHTML = `
        <div class="joker-modal-container">
          <div class="modal-header">
            <span class="modal-header-icon">${picto(jokerId, joker.icon)}</span>
            <div class="modal-header-text">
              <div class="modal-header-title">${joker.name}</div>
              <div class="modal-header-subtitle">Choisissez votre cible</div>
            </div>
            <button class="modal-close-btn">&times;</button>
          </div>
          <div class="modal-body">
            <div class="modal-section">
              <div class="modal-section-title">${picto('cible', '🎯')} Sélectionnez un adversaire</div>
              <div class="target-selection-grid">
                ${sortTargets(opponents).map(targetCard).join('')}
              </div>
            </div>

            <button class="modal-confirm-btn" disabled>
              <span class="btn-icon">${picto(jokerId, joker.icon)}</span>
              Sélectionnez une cible
            </button>
          </div>
        </div>
      `;

      document.body.appendChild(modal);

      let selectedTarget = null;

      modal.querySelector('.modal-close-btn').onclick = () => modal.remove();
      modal.onclick = (e) => { if (e.target === modal) modal.remove(); };

      modal.querySelectorAll('.target-card').forEach(card => {
        card.onclick = () => {
          modal.querySelectorAll('.target-card').forEach(c => c.classList.remove('selected'));
          card.classList.add('selected');
          selectedTarget = { id: card.dataset.id, name: card.dataset.name };

          const btn = modal.querySelector('.modal-confirm-btn');
          btn.disabled = false;
          btn.innerHTML = `<span class="btn-icon">${picto(jokerId, joker.icon)}</span> Cibler ${selectedTarget.name}`;
        };
      });

      modal.querySelector('.modal-confirm-btn').onclick = () => {
        if (!selectedTarget) return;
        modal.remove();
        showJokerConfirmModal(jokerId, joker, selectedTarget.id, selectedTarget.name);
      };
    });
}

// ============================================
// NOTIFICATIONS
// ============================================
function showNotification(message, type = 'info') {
  const existing = document.querySelector('.dashboard-notification');
  if (existing) existing.remove();

  const notification = document.createElement('div');
  notification.className = `dashboard-notification ${type}`;
  notification.style.cssText = `
    position: fixed;
    bottom: 30px;
    left: 50%;
    transform: translateX(-50%);
    padding: 16px 28px;
    border-radius: 12px;
    font-weight: 600;
    z-index: 10001;
    animation: slideUp 0.3s ease-out;
    ${type === 'success' ? 'background: linear-gradient(135deg, #10b981, #059669); color: white;' : ''}
    ${type === 'error' ? 'background: linear-gradient(135deg, #ef4444, #dc2626); color: white;' : ''}
    ${type === 'info' ? 'background: linear-gradient(135deg, #3b82f6, #2563eb); color: white;' : ''}
  `;
  notification.textContent = message;

  if (!document.getElementById('notification-keyframes')) {
    const style = document.createElement('style');
    style.id = 'notification-keyframes';
    style.textContent = `
      @keyframes slideUp {
        from { transform: translateX(-50%) translateY(20px); opacity: 0; }
        to { transform: translateX(-50%) translateY(0); opacity: 1; }
      }
    `;
    document.head.appendChild(style);
  }

  document.body.appendChild(notification);

  setTimeout(() => {
    notification.style.opacity = '0';
    notification.style.transition = 'opacity 0.3s ease';
    setTimeout(() => notification.remove(), 300);
  }, 4000);
}

// ============================================
// INITIALISATION
// ============================================
/**
 * Brouillard actif (bonus de saison) : son D+ ne se montre qu'à lui.
 * Lu dans la liste publique des bonus, comme l'accueil.
 */
async function isFoggedAthlete(athleteId) {
  try {
    const res = await fetchWithTimeout(`${API_BASE}/bonuses/all`);
    if (!res.ok) return true;   // dans le doute, on ne montre pas le D+
    const list = await res.json();
    return (Array.isArray(list) ? list : []).some(b => String(b.athlete_id) === String(athleteId)
      && b.bonus_id === 'brouillard' && ['active', 'chosen', 'used'].includes(b.status));
  } catch { return true; }
}

/** Fiche d'un autre joueur : titres à la troisième personne, sections privées retirées. */
async function initAthleteView() {
  document.documentElement.classList.add('da-view-other');
  await loadActivities();
  await loadJokersFromServer();
  await loadRoundConfigs();
  if (!currentUser) return;
  const name = String(currentUser.name);
  document.title = `${name} · Versant`;
  const title = document.querySelector('.dashboard-title');
  if (title) title.textContent = 'Fiche joueur';
  const thirdPerson = () => document.querySelectorAll('.card-title').forEach(t => {
    const walk = document.createTreeWalker(t, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      n.textContent = n.textContent.replace(/(^|\s)Mes(?=\s)/, '$1Ses').replace(/(^|\s)Mon(?=\s)/, '$1Son');
    }
  });
  thirdPerson();
  setTimeout(thirdPerson, 600);   // la DA réécrit certains titres au chargement
  const fogged = await isFoggedAthlete(currentUser.id);
  renderHeader();
  if (fogged) {
    document.documentElement.classList.add('da-view-fogged');
  } else {
    await renderStats();
    renderActivities();
  }
  renderCurrentRound();
  if (fogged) { isPlayerEliminated = true; }   // un joueur sous Brouillard est un éliminé
  renderJokers();
  await renderAchievements();
}

async function init() {
  try {
    await loadSeasonPlanning();
    await loadCurrentUser();
    if (isViewingOther()) { await initAthleteView(); return; }
    await loadActivities();
    await loadJokersFromServer();
    await loadBonusFromServer();
    await loadBonusChoices();
    await loadRoundConfigs();

    renderHeader();
    await renderStats(); // async maintenant
    renderCurrentRound(); // renommé depuis renderNextRound
    renderJokers();
    renderBonus();
    renderActivities();
    await renderAchievements();
    await renderLeague();

  } catch (error) {
    console.error('Erreur initialisation dashboard:', error);
  }
}

// ============================================
// MA LIGUE (L51)
// ============================================
const escapeHtml = text => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// « 1er septembre 2027 », « 2 février 2026 »
const formatDay = day => (day
  ? new Date(`${day}T12:00:00`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }).replace(/^1 /, '1er ')
  : '');

/**
 * Ligue du joueur, édition en cours, édition suivante déjà confirmée, et
 * éditions lancées par l'admin qu'il n'a pas encore confirmées (/api/me).
 * Confirmation tardive : il entre en jeu à la saison suivante (règle actuelle).
 */
async function renderLeague() {
  const section = document.getElementById('leagueSection');
  const content = document.getElementById('leagueContent');
  if (!section || !content) return;
  try {
    const res = await authFetch(`${API_BASE}/me?_=${Date.now()}`);
    if (!res.ok) return;
    const me = await res.json();
    if (!me.league) return;

    const today = new Date().toLocaleDateString('sv-SE');
    let html = `<p style="font-size: 1.1rem; margin-bottom: 8px;"><strong class="da-mk">${escapeHtml(me.league.name)}</strong></p>`;
    if (me.edition) {
      html += `<p style="color: rgba(255,255,255,0.7);">Édition ${escapeHtml(me.edition.editionId)}`
        + `${me.edition.startDate ? `, du ${formatDay(me.edition.startDate)} au ${formatDay(me.edition.endDate)}` : ''}</p>`;
    }
    if (me.nextEdition) {
      html += `<p style="margin-top: 12px;">Tu participes à l'édition ${escapeHtml(me.nextEdition.editionId)}, qui commence le ${formatDay(me.nextEdition.startDate)}.</p>`;
    }
    // Réinscription (shared/renewal-prompt.js) avant le lancement de l'édition
    // suivante : la réponse donnée, et de quoi changer d'avis. Une fois
    // l'édition lancée, le bloc « Nouvelle édition » ci-dessous prend le relais.
    const renewal = me.renewal;
    if (renewal && !renewal.target && window.VersantRenewal) {
      const status = {
        yes: "Tu as répondu oui : tu seras inscrit à l'édition suivante dès son lancement.",
        no: "Tu as répondu non pour l'édition suivante.",
        later: `Tu fais le point : on te repose la question le ${formatDay(String(renewal.remindAt || '').slice(0, 10))}.`
      }[renewal.answer] || "L'édition suivante se prépare : dis-nous si tu repars.";
      html += `<p style="margin-top: 12px;">${escapeHtml(status)}
        <button type="button" data-open-renewal style="margin-left: 8px; padding: 6px 12px; border: 1px solid rgba(249,115,22,0.6); border-radius: 8px; background: transparent; color: inherit; cursor: pointer;">${renewal.answer ? "Changer d'avis" : 'Répondre'}</button></p>`;
    }
    for (const edition of me.editionsToConfirm || []) {
      const started = edition.startDate && edition.startDate <= today;
      html += `<div style="margin-top: 16px; padding: 16px; border-radius: 12px; background: rgba(249,115,22,0.1); border: 1px solid rgba(249,115,22,0.3);">
        <p style="margin-bottom: 12px;"><strong>Nouvelle édition ${escapeHtml(edition.editionId)}</strong>, à partir du ${formatDay(edition.startDate)}.
        ${started ? "Elle a déjà commencé : tu entreras en jeu à la saison suivante." : 'Confirme ta participation pour être de la partie dès le départ.'}</p>
        <button type="button" data-confirm-edition="${escapeHtml(edition.editionId)}" style="padding: 10px 20px; border: 0; border-radius: 8px; background: linear-gradient(135deg, #f97316, #f43f5e); color: white; font-weight: 600; cursor: pointer;">Je participe</button>
        <span role="alert" style="margin-left: 12px; color: #f87171;"></span>
      </div>`;
    }
    content.innerHTML = html;
    section.style.display = '';

    content.querySelector('[data-open-renewal]')?.addEventListener('click', () => window.VersantRenewal.open());

    for (const button of content.querySelectorAll('[data-confirm-edition]')) {
      button.addEventListener('click', async () => {
        button.disabled = true;
        const error = button.nextElementSibling;
        error.textContent = '';
        try {
          const editionId = button.dataset.confirmEdition;
          const r = await authFetch(`${API_BASE}/leagues/${encodeURIComponent(me.league.id)}/editions/${encodeURIComponent(editionId)}/confirm`, { method: 'POST' });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(data.error || `Erreur ${r.status}`);
          await renderLeague();
        } catch (e) {
          error.textContent = e.message;
          button.disabled = false;
        }
      });
    }
  } catch (error) {
    console.warn('Ma ligue indisponible :', error.message);
  }
}

// ============================================
// DÉCONNEXION
// ============================================
function logout() {
  localStorage.removeItem('versant_athlete_id');
  localStorage.removeItem('versant_token');
  window.location.href = 'login.html';
}

// Réponse donnée dans la fenêtre de réinscription : « Ma ligue » se met à jour
window.addEventListener('versant:renewal', () => { renderLeague(); });

// Exposer les fonctions globalement
window.logout = logout;
window.showBonusChoiceModal = showBonusChoiceModal;
window.selectBonus = selectBonus;
window.handleBonusClick = handleBonusClick;

// ============================================
// DÉMARRAGE
// ============================================
onDomReady(async () => {
  const athleteId = getCurrentUserId();
  if (!athleteId) {
    window.location.href = 'login.html';
    return;
  }

  init();
});