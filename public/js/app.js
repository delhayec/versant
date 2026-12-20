/**
 * ============================================
 * VERSANT - APPLICATION PRINCIPALE
 * ============================================
 * Logique métier uniquement :
 * - Chargement des données
 * - Calculs (classements, stats, éliminations)
 * - Orchestration des modules
 *
 * PAS DE HTML NI CSS ICI
 */

import {
  CHALLENGE_CONFIG, PARTICIPANTS, ROUND_RULES, JOKER_TYPES, BONUS_TYPES,
  SEASON_TYPES, SEASON_PLANNING, TEAM_COLORS,
  getParticipantById, getRoundDates, getSeasonNumber, getSeasonDates,
  getRoundInSeason, getGlobalRoundNumber, isFinaleRound, isValidSport,
  getRoundsPerSeason, getRoundsForSeason, getSeasonStartRound, getSeasonType,
  setFrozenCache,
  getMainChallengePoints, getEliminatedChallengePoints, eliminatedChallengeRosterSize, getMainPointsMultiplier, rulesActive, mechanicActive,
  getAthleteColor, getAthleteInitials, loadParticipants,
  getEligibleParticipants, getLateRegistrations, wasRegisteredBeforeStart,
  getSeasonRosterSize,
  formBalancedTeams, loadSpecialRulesOverrides, getSpecialRuleForRound,
  onDomReady, isRescapeActive
} from './config.js';

import {
  initializeJokersState, useJoker as jokerUse,
  addJoker, removeJoker, applyJokerEffects,
  getJokerStock, getActiveJokersForRound, getPendingJokersForNextRound, getJokerStatusForRound
} from './jokers.js';

import {
  formatElevation, formatPosition,
  renderCombinedBanner, renderRanking,
  renderJokersGuide, renderArsenal, showNotification,
  showContextMenu, hideContextMenu, showTargetSelectionModal,
  renderElevationGauge, renderElevationGaugeHistory,
  renderAthleteActivitiesPanel, renderRoundNotes, deltaBadge, newShine
} from './ui.js?v=20261207c';

import { getCurrentDate, setSimulatedDate } from './demo.js';

import {
  // Bonus helpers
  getBonusesUsedInRound,
  getArchivedBonusesForAthlete,
  getAllBonusesForAthlete,
  getEphemeralBonusEffectsForActiveAthlete,
  getEphemeralBonusEffectsForEliminatedAthlete,
  getSeasonalBonusEffectsForEliminatedAthlete,
  // Frozen helpers
  getFrozenRound,
  getRescapeFromPreviousRound,
  calculateRescapePointsForSeason,
  calculateGaugePointsForSeason,
  calculateBonusPointsForSeason,
  getRescapeInfoForRound,
  computeLiveElevationGauge,
  // Activity helpers
  parseActivitiesData,
  getActivityEndTime,
  filterByPeriod,
  filterByParticipant,
  calculateStats,
  calculateRanking,
  applyHandicapRule,
  // Simulations
  simulateTeamSeasonEliminations,
  simulateSeasonEliminations,
  // Elim challenge
  calculateEliminatedChallenge,
  getCachedEliminatedChallengeRanking,
  countEliminationsBeforeRound,
  // Standings orchestrators
  calculateYearlyStandings,
  calculatePointsFromFrozenResults,
  calculatePointsForSeason,
  // Eliminated athlete helpers
  getRoundElevation,
  getEligibleActivitiesForBonus,
  findCoEliminated,
  getEliminatedElevationSince,
  getEliminatedActivities
} from './standings-engine.js';

import { toggleSimulator } from './simulator.js?v=20261207c';
import { picto, medal as medalPicto, animalIcon } from './pictos.js?v=20261119a';
import { motifClass } from './motifs.js';
import * as H from './da-hand.js?v=20261118a';
import { roundSituationNote } from './da-notes.js?v=20261118e';
import { cleanActivities, achievementLeaderChanges } from './achievements.js?v=20261123b';


// ============================================
// ÉTAT GLOBAL
// ============================================
let allActivities = [];
let currentRoundNumber = 1;
let currentSeasonNumber = 1;
let seasonData = null;
let yearlyStandingsCache = null;
let isAdminMode = false;
let frozenResultsCache = null; // Cache des résultats figés
let bonusesCache = []; // Cache des bonus éphémères
let seasonBonusesCache = {}; // Cache des bonus archivés par saison (depuis frozen_results)
// Cache des configurations de round (round_configs.json)
let roundConfigsCache = {};
// DA Atelier : classements du rendu en cours, relus pour les annotations du bandeau
let daNotes = {};

async function loadRoundConfigs() {
  try {
    const res = await fetch('/api/round-configs');
    if (res.ok) {
      roundConfigsCache = await res.json();
      console.log('Round configs chargées:', Object.keys(roundConfigsCache).length, 'config(s)');
    }
  } catch (e) {
    console.warn('Impossible de charger round-configs:', e.message);
    roundConfigsCache = {};
  }
}

function getRoundConfig(roundNumber) {
  return roundConfigsCache[String(roundNumber)] || null;
}

function getEffectiveNbEliminations(roundNumber) {
  const config = getRoundConfig(roundNumber);
  // Retourne null si pas de config admin, pour permettre au caller
  // de retomber sur les autres règles (handicap, défaut).
  // Si config.nbEliminations est explicitement défini (même à 0), on le retourne.
  return config?.nbEliminations !== undefined ? config.nbEliminations : null;
}

function isFinaleRoundEffective(roundNumber, activeCount = null) {
  const config = getRoundConfig(roundNumber);
  if (config?.type === 'finale') return true;
  // Sinon : dernier round prévu, ou plus tôt s'il ne reste que les finalistes
  return isFinaleRound(getRoundInSeason(getRoundDates(roundNumber).start), null, null, activeCount) === true;
}

function isNoBonusRound(roundNumber) {
  const config = getRoundConfig(roundNumber);
  return config?.specialRule === 'no_bonus';
}

// ============================================
// CHARGEMENT DES RÉSULTATS FIGÉS
// ============================================
async function loadFrozenResults() {
  try {
    const response = await fetch('/api/frozen-results');
    if (response.ok) {
      frozenResultsCache = await response.json();
      // Charger les bonus archivés dans frozen_results
      seasonBonusesCache = frozenResultsCache.seasonBonuses || {};
      // Propager le cache aux helpers de config.js pour qu'ils utilisent
      // la réalité figée (saisons raccourcies par handicap, etc.)
      setFrozenCache(frozenResultsCache);
    }
  } catch (error) {
    console.warn('Impossible de charger les résultats figés:', error);
    frozenResultsCache = { rounds: {} };
    setFrozenCache(frozenResultsCache);
  }
}

/**
 * Charge tous les bonus éphémères depuis l'API
 */
async function loadBonuses() {
  try {
    const response = await fetch('/api/bonuses/all');
    if (response.ok) {
      bonusesCache = await response.json();
    }
  } catch (error) {
    console.warn('Impossible de charger les bonus:', error);
    bonusesCache = [];
  }
}

/**
 * DA : pictos des jokers posés et subis par un joueur dans un round, pour les
 * lignes de l'historique (affichage seul, à partir des jokers du round).
 */
function historyJokerIcons(athleteId, jokers) {
  const id = String(athleteId);
  const icons = [];
  for (const j of jokers || []) {
    // Deux formes selon l'origine : enrichie (jokerId, athleteId) ou brute (joker_id, athlete_id)
    const jokerId = j.jokerId ?? j.joker_id;
    const type = JOKER_TYPES[jokerId];
    if (!type) continue;
    const user = j.participantId ?? j.athleteId ?? j.athlete_id;
    const target = j.targetId ?? j.target_athlete_id;
    const by = j.participantName || j.athleteName || j.athlete_name || '';
    if (user != null && String(user) === id) {
      icons.push(`<span class="history-row-joker" title="${type.name}">${picto(jokerId, type.icon, type.name)}</span>`);
    }
    if (target != null && String(target) === id) {
      icons.push(`<span class="history-row-joker is-target" title="${type.name} subi${by ? ' (' + by + ')' : ''}">${picto(jokerId, type.icon, type.name)}</span>`);
    }
  }
  return icons.length ? `<span class="history-row-jokers">${icons.join('')}</span>` : '';
}

/**
 * Génère la description d'un bonus pour l'historique
 */
function getBonusHistoryDescription(bonus) {
  const bonusType = BONUS_TYPES?.[bonus.bonus_id];
  const icon = picto(bonus.bonus_id, bonusType?.icon || '🎁', bonusType?.name);
  const athleteName = bonus.athlete_name || 'Joueur';
  const targetName = bonus.target_athlete_name;
  const effectResult = bonus.effect_result;

  // Helper pour formater avec "m D+"
  const fmtElev = (val) => `${Math.round(val).toLocaleString('fr-FR')} m D+`;

  switch (bonus.bonus_id) {
    case 'embuscade':
      const stolenAmount = effectResult?.stolenElevation || effectResult?.amount || 0;
      return `${icon} ${athleteName} a tendu une embuscade à ${targetName} (${stolenAmount > 0 ? '-' + fmtElev(stolenAmount) : 'aucune activité volée'})`;
    case 'ravitaillement':
      const bonusAmount = effectResult?.bonusElevation || effectResult?.amount || 0;
      return `${icon} ${athleteName} a ravitaillé ${targetName || 'un joueur'} (+${fmtElev(bonusAmount)})`;
    case 'duel':
      const duelResult = effectResult?.won ? 'gagné' : 'perdu';
      const duelAmount = effectResult?.amount || 0;
      return `${icon} ${athleteName} a défié ${targetName} en duel (${duelResult}${duelAmount > 0 ? ', ' + fmtElev(duelAmount) + ' volés' : ''})`;
    case 'brouillard':
      return `${icon} ${athleteName} a activé le brouillard (D+ masqué)`;
    case 'marquage':
      // Affichage marquage selon résultat
      if (effectResult?.targetEliminated === true) {
        return `${icon} Marquage réussi : ${athleteName} avait marqué ${targetName} (éliminé) → +1 pt`;
      } else if (effectResult && Object.keys(effectResult).length > 0) {
        return `${icon} Marquage raté : ${athleteName} avait marqué ${targetName} qui a survécu ce round`;
      } else {
        return `${icon} ${athleteName} a marqué ${targetName} (+1 pt si éliminé ce round)`;
      }
    case 'trap':
      const trapAmount = effectResult?.stolenElevation || effectResult?.amount || 0;
      return `${icon} ${athleteName} a piégé ${targetName} (${trapAmount > 0 ? '-' + fmtElev(trapAmount) : 'piège déclenché'})`;
    case 'second_souffle':
      const savedFrom = effectResult?.savedFromElimination ? 'sauvé de l\'élimination' : 'protection active';
      return `${icon} ${athleteName} a utilisé son second souffle (${savedFrom})`;
    case 'kamikaze':
      if (effectResult?.targetPenaltyMain != null) {
        return `${icon} ${athleteName} a lancé une attaque kamikaze sur ${targetName} (-${fmtElev(effectResult.targetPenaltyMain)} pour la cible, -${fmtElev(effectResult.userPenalty || 0)} pour lui)`;
      }
      const kamikazeAmount = effectResult?.targetPenalty || effectResult?.amount || 0;
      return `${icon} ${athleteName} a lancé une attaque kamikaze sur ${targetName} (-${fmtElev(kamikazeAmount)} chacun)`;
    case 'malediction':
      const curseAmount = effectResult?.stolenThisRound || effectResult?.total || 0;
      return `${icon} ${athleteName} a maudit ${targetName} (${curseAmount > 0 ? '-' + fmtElev(curseAmount) + ' ce round' : 'malédiction active'})`;
    default:
      return `${icon} ${athleteName} a utilisé ${bonusType?.name || bonus.bonus_id}${targetName ? ' sur ' + targetName : ''}`;
  }
}

// ============================================
// ÉDITION TERMINÉE
// ============================================
let editionEnded = false;

/** Dernier instant de l'édition (yearEndDate, minuit local comme les rounds), ou null. */
function editionEndDate() {
  const [y, m, d] = String(CHALLENGE_CONFIG.yearEndDate || '').split('-').map(Number);
  return y && m && d ? new Date(y, m - 1, d, 23, 59, 59, 999) : null;
}

/**
 * Après la fin : le bandeau devient un panneau de fin (podium de l'année), le
 * round en cours, les jokers, le challenge des éliminés et le télex sont
 * masqués ; restent le classement général final et l'historique, calculés à
 * la date de fin.
 */
function renderEditionEnded(end) {
  editionEnded = true;
  currentSeasonNumber = getSeasonNumber(end, frozenResultsCache);
  currentRoundNumber = getGlobalRoundNumber(end);
  seasonData = { active: [], eliminated: [] };
  yearlyStandingsCache = calculateYearlyStandings(allActivities, end, frozenResultsCache, bonusesCache, seasonBonusesCache);

  for (const el of document.querySelectorAll('#ranking, #recapWrapper, .activity-ticker')) el.style.display = 'none';

  const standings = document.getElementById('finalStandingsContainer');
  if (standings) renderFinalStandings(standings);
  const history = document.getElementById('historyTimeline');
  if (history) renderHistorySection(history);

  // Podium : relu dans le classement général qui vient d'être affiché
  const podium = standings
    ? [...standings.querySelectorAll('.standings-row')].slice(0, 3).map((row, i) => ({
        rank: i + 1,
        name: row.querySelector('.standings-athlete a')?.textContent || '',
        total: row.querySelector('.standings-total')?.textContent || ''
      }))
    : [];
  const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const banner = document.getElementById('seasonBanner');
  if (banner) {
    const day = end.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }).replace(/^1 /, '1er ');
    banner.innerHTML = `
      <div class="edition-ended">
        <p class="edition-ended__kicker">Édition ${esc(CHALLENGE_CONFIG.editionId)} · terminée le ${day}</p>
        <h2 class="edition-ended__title">C'est fini pour <span class="da-mk">${esc(CHALLENGE_CONFIG.name)} ${esc(CHALLENGE_CONFIG.editionId)}</span></h2>
        ${podium.length ? `<ol class="edition-ended__podium">${podium.map(p => `
          <li>${medalPicto(p.rank)}<span class="edition-ended__name">${esc(p.name)}</span><span class="edition-ended__pts">${esc(p.total)} pts</span></li>`).join('')}
        </ol>` : ''}
        <p class="edition-ended__links"><a href="#standings">Classement final</a> · <a href="stats.html${esc(location.search)}">Les stats de l'année</a></p>
      </div>`;
  }

  const loadingScreen = document.getElementById('loadingScreen');
  if (loadingScreen) {
    loadingScreen.classList.add('hidden');
    setTimeout(() => { loadingScreen.style.display = 'none'; loadingScreen.style.visibility = 'hidden'; loadingScreen.style.pointerEvents = 'none'; }, 600);
  }
}

// ============================================
// ÉCRAN D'ATTENTE AVANT LE CHALLENGE
// ============================================

function renderWaitingScreen(startDate) {
  const now = getCurrentDate();
  const daysUntilStart = Math.ceil((startDate - now) / (1000 * 60 * 60 * 24));
  const formattedDate = startDate.toLocaleDateString('fr-FR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  });

  // Masquer le loader
  const loadingScreen = document.getElementById('loadingScreen');
  if (loadingScreen) {
    loadingScreen.style.display = 'none';
  }

  // Générer la liste des participants
  const participantsListHtml = PARTICIPANTS.map(p => `
    <div class="waiting-participant">
      <div class="participant-avatar-small" style="background:linear-gradient(135deg,${getAthleteColor(p.id)},${getAthleteColor(p.id)}88)">
        ${getAthleteInitials(p.id)}
      </div>
      <span class="participant-name-small">${p.name}</span>
    </div>
  `).join('');

  // Afficher l'écran d'attente dans les conteneurs principaux
  const banner = document.getElementById('seasonBanner');
  const ranking = document.getElementById('rankingContainer');
  const eliminated = document.getElementById('eliminatedChallengeContainer');
  const standings = document.getElementById('finalStandingsContainer');
  const participantsContainer = document.getElementById('participantsContainer');

  const waitingHtml = `
    <div class="waiting-screen">
      <div class="waiting-icon">◭️</div>
      <h2 class="waiting-title">${CHALLENGE_CONFIG.fullName}</h2>
      <div class="waiting-countdown">
        <span class="countdown-number">${daysUntilStart}</span>
        <span class="countdown-label">jour${daysUntilStart > 1 ? 's' : ''} avant le départ</span>
      </div>
      <p class="waiting-date">Début le <strong>${formattedDate}</strong></p>
      <p class="waiting-info">Préparez-vous ! Le 1ᵉʳ round débutera à cette date.</p>
      <div class="waiting-participants">
        <span class="participants-count">${PARTICIPANTS.length}</span> participants inscrits
      </div>
    </div>
  `;

  const participantsGridHtml = `
    <div class="waiting-participants-section">
      <h3 class="waiting-section-title"> Participants inscrits</h3>
      <div class="waiting-participants-grid">
        ${participantsListHtml}
      </div>
      <p class="waiting-inscription-cta">
        <a href="inscription.html" class="btn-inscription">Pas encore inscrit ? Rejoignez le challenge !</a>
      </p>
    </div>
  `;

  if (banner) {
    banner.innerHTML = `
      <div class="banner-waiting">
        <span class="banner-text">Challenge ${CHALLENGE_CONFIG.editionId} • Début le ${startDate.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' })}</span>
        <span class="banner-countdown">${daysUntilStart}j</span>
      </div>
    `;
  }

  if (ranking) {
    ranking.innerHTML = waitingHtml;
  }

  if (eliminated) {
    eliminated.innerHTML = participantsGridHtml;
  }

  if (standings) {
    standings.innerHTML = '<div class="empty-state"><p>Le classement sera disponible après le début du challenge</p></div>';
  }

  // Si la section participants existe, y afficher aussi la grille
  if (participantsContainer) {
    participantsContainer.innerHTML = participantsGridHtml;
  }

}

// ============================================
// CHARGEMENT DES DONNÉES
// ============================================

async function loadActivities() {
  const leagueId = CHALLENGE_CONFIG.leagueId;
  try {
    const response = await fetch(`/api/activities/${leagueId}`);
    if (!response.ok) throw new Error(`HTTP error ${response.status}`);
    const data = await response.json();
    allActivities = parseActivitiesData(data);
    if (allActivities.length === 0) console.warn('Aucune activité dans la réponse API');
    return allActivities;
  } catch (error) {
    // Plus de repli sur un fichier statique : il affichait un classement périmé
    // comme s'il était à jour. On garde les activités déjà chargées.
    console.warn('Erreur chargement API:', error.message);
    return allActivities;
  }
}


// ============================================
// FILTRAGE DES ACTIVITÉS
// ============================================

// ============================================
// CALCULS STATISTIQUES
// ============================================

// ============================================
// SIMULATION DES ÉLIMINATIONS
// ============================================

// ============================================
// CHALLENGE DES ÉLIMINÉS
// ============================================
// ============================================
// CLASSEMENT ANNUEL
// ============================================

// ============================================
// RÉSUMÉ DE SAISON (pour l'historique)
// ============================================

/**
 * Saison en équipes : l'équipe qui gagne la finale principale (round figé où
 * il ne reste que 2 équipes ; la plus forte en D+). Présentation seule, pour
 * l'historique : le serveur ne désigne pas de vainqueur individuel. null sinon.
 */
function teamSeasonWinnerLabel(seasonNumber) {
  const rounds = Object.values(frozenResultsCache?.rounds || {})
    .filter(r => r?.frozen && Number(r.seasonNumber) === Number(seasonNumber) && r.isFinalePrincipale === true && Array.isArray(r.teams) && r.teams.length);
  if (!rounds.length) return null;
  const finale = rounds.sort((a, b) => (b.roundInSeason || 0) - (a.roundInSeason || 0))[0];
  const best = [...finale.teams].sort((a, b) => (b.totalElevation || 0) - (a.totalElevation || 0))[0];
  return best?.animal?.name || best?.color?.name || null;
}

function getSeasonSummary(activities, seasonNumber, currentDate) {
  const seasonDates = getSeasonDates(seasonNumber);
  const sData = simulateSeasonEliminations(activities, seasonNumber, currentDate, frozenResultsCache, yearlyStandingsCache);
  const rounds = [];
  // Utiliser les helpers qui gèrent les saisons à longueurs variables
  // (S1/S2=7 rounds, S3=6, S4=5, etc.) plutôt que la formule rigide
  // (seasonNumber - 1) * roundsPerSeason + r qui pose un décalage dès la S3.
  const seasonStartRound = getSeasonStartRound(seasonNumber, frozenResultsCache);
  const seasonRoundsCount = getRoundsForSeason(seasonNumber, frozenResultsCache);

  for (let r = 1; r <= seasonRoundsCount; r++) {
    const globalRound = seasonStartRound + r - 1;
    const roundDates = getRoundDates(globalRound);
    if (currentDate < roundDates.start) break;

    const roundActivities = filterByPeriod(activities, roundDates.start, roundDates.end);
    // Filtrer les participants actifs à ce round (ceux qui n'ont pas été éliminés AVANT ce round)
    const activeAtRound = PARTICIPANTS.filter(p =>
      !sData.eliminated.some(e => e.eliminatedRound < r && e.id === p.id)
    );
    const ranking = calculateRanking(roundActivities, activeAtRound);

    rounds.push({
      roundInSeason: r,
      globalRound,
      dates: roundDates,
      winner: ranking[0]?.participant,
      winnerElevation: ranking[0]?.totalElevation || 0,
      // Filtrer par eliminatedRound (round dans la saison)
      eliminated: sData.eliminated.filter(e => e.eliminatedRound === r).map(e => e.name)
    });
  }

  // Calculer le classement du challenge des éliminés
  // Pour les saisons terminées ET figées, on lit directement le cache
  // (Phase 2/3 : eliminatedChallengeRankings). Sinon recalcul dynamique.
  const cachedElim = getCachedEliminatedChallengeRanking(seasonNumber, frozenResultsCache);
  let eliminatedRanking;

  if (cachedElim) {
    // Adapter le format cache vers le format attendu par l'historique (participant: {id, name, ...})
    eliminatedRanking = cachedElim.map(e => ({
      ...e,
      participant: e.participant || { id: e.id, name: e.name }
    }));
  } else {
    // Calcul dynamique : saison en cours OU saison finie mais pas encore figée
    eliminatedRanking = calculateEliminatedChallenge(
      activities, sData.eliminated, seasonDates,
      sData.seasonComplete ? seasonDates.end : currentDate
    );

    // Appliquer les bonus éphémères (embuscade, marquage, malédiction, kamikaze)
    // sur le classement des éliminés — identique à ce que fait renderEliminatedChallenge()
        const seasonEndRound = seasonStartRound + seasonRoundsCount - 1;

    eliminatedRanking.forEach(e => {
      let gained = 0, lost = 0;
      const details = [];
      for (let roundNum = seasonStartRound; roundNum <= seasonEndRound; roundNum++) {
        const roundEffects = getEphemeralBonusEffectsForEliminatedAthlete(e.participant.id, roundNum, bonusesCache, seasonBonusesCache);
        gained += roundEffects.gained;
        lost += roundEffects.lost;
        details.push(...roundEffects.details);
      }
      // Ajouter les bonus saisonniers (second souffle, trap, etc.) UNE SEULE FOIS
      const seasonalEffects = getSeasonalBonusEffectsForEliminatedAthlete(e.participant.id, bonusesCache, seasonBonusesCache, allActivities, frozenResultsCache?.rounds, seasonNumber);
      gained += seasonalEffects.gained;
      lost += seasonalEffects.lost;
      details.push(...seasonalEffects.details);

      const netBonus = gained - lost;
      if (netBonus !== 0) {
        e.rawElevation = e.totalElevation;
        e.totalElevation = Math.max(0, e.totalElevation + netBonus);
      }
      e.bonusEffects = { gained, lost, details };
    });

    // Re-trier et re-assigner les positions/points après application des bonus
    eliminatedRanking.sort((a, b) => b.totalElevation - a.totalElevation);
    eliminatedRanking.forEach((e, i) => {
      e.position = i + 1;
      e.points = getEliminatedChallengePoints(e.position, eliminatedChallengeRosterSize(sData.eliminated));
    });
  }

  return {
    seasonNumber,
    dates: seasonDates,
    isComplete: sData.seasonComplete,
    winner: sData.winner,
    rounds,
    eliminatedRanking
  };
}

// ============================================
// RENDU PRINCIPAL
// ============================================

async function renderAll() {
  try {
    const today = getCurrentDate();

    // Vérifier si le challenge a commencé
    const challengeStart = new Date(CHALLENGE_CONFIG.yearStartDate);
    if (today < challengeStart) {
      renderWaitingScreen(challengeStart);
      return;
    }

    // Édition terminée (après sa date de fin) : classement final et historique,
    // plus de round en cours (le serveur ne fige plus aucun round, cf.
    // backend/shared-config.js::isRoundAfterEditionEnd)
    const editionEnd = editionEndDate();
    if (editionEnd && today > editionEnd) {
      renderEditionEnded(editionEnd);
      return;
    }

    // Passer frozenResultsCache pour détection robuste de la saison
    // (basée sur les saisons figées dans eliminatedChallengeRankings)
    currentSeasonNumber = getSeasonNumber(today, frozenResultsCache);

    currentRoundNumber = getGlobalRoundNumber(today);
    daNotes = {};

    seasonData = simulateSeasonEliminations(allActivities, currentSeasonNumber, today, frozenResultsCache, yearlyStandingsCache);

    yearlyStandingsCache = calculateYearlyStandings(allActivities, today, frozenResultsCache, bonusesCache, seasonBonusesCache);


    // Detect special rule for current round
    const bannerSpecialRule = getSpecialRuleForRound(currentRoundNumber);
    const bannerRuleDetails = bannerSpecialRule ? (ROUND_RULES[bannerSpecialRule] || null) : null;

    // Banner
    const seasonBanner = document.getElementById('seasonBanner');
    if (seasonBanner) {
      renderCombinedBanner(seasonBanner, {
        currentSeasonNumber,
        currentRoundNumber,
        seasonData,
        currentDate: today,
        specialRule: bannerSpecialRule,
        specialRuleDetails: bannerRuleDetails
      });
    }

    // Classement
    const rankingContainer = document.getElementById('rankingContainer');
    if (rankingContainer) {
      const seasonType = getSeasonType(currentSeasonNumber);

      // Plus personne en course (ex. saison Équipes : la finale élimine les deux
      // dernières équipes, puis un round se joue au seul challenge des éliminés).
      // Le classement principal est vide : on le dit, sans interroger les équipes.
      if (seasonData && !(seasonData.active?.length)) {
        rankingContainer.innerHTML = '<div class="empty-state empty-state--all-out"><p>Tout le monde est éliminé ce round</p></div>';
      } else if (seasonType?.isTeamBased) {
        // MODE ÉQUIPE : récupérer les équipes depuis le backend (single source of truth)
        // Le backend gère le tirage équilibré + les noms d'animaux + le cache 30s.
        rankingContainer.innerHTML = '<div class="empty-state"><p>Chargement des équipes...</p></div>';
        try {
          const resp = await fetch(`/api/teams/round/${currentRoundNumber}`);
          if (resp.ok) {
            const teamData = await resp.json();
            if (Array.isArray(teamData.teams) && teamData.teams.length > 0) {
              // Enrichir chaque équipe avec le D+ courant des membres si pas déjà figé
              // Activités du round : D+ des membres (round non figé) et liste
              // déroulante des activités de chaque joueur
              const teamRoundDates = getRoundDates(currentRoundNumber);
              const teamRoundEnd = today < new Date(teamRoundDates.end) ? today : teamRoundDates.end;
              const teamRoundActivities = filterByPeriod(allActivities, teamRoundDates.start, teamRoundEnd);
              if (!teamData.frozen) {
                const roundActivities = teamRoundActivities;
                teamData.teams = teamData.teams.map(team => {
                  const membersWithElev = team.members.map(m => {
                    const acts = roundActivities.filter(a =>
                      String(a.athlete?.id || a.athlete_id) === String(m.id) && !a.excluded
                    );
                    const elev = acts.reduce((s, a) => s + (a.total_elevation_gain || 0), 0);
                    return { ...m, elevation: Math.round(elev), activitiesCount: acts.length };
                  });
                  return {
                    ...team,
                    members: membersWithElev,
                    totalElevation: membersWithElev.reduce((s, m) => s + m.elevation, 0)
                  };
                });
              }
              renderTeamRanking(rankingContainer, {
                teams: teamData.teams,
                seasonData,
                currentSeasonNumber,
                currentRoundNumber,
                isFrozen: !!teamData.frozen,
                roundActivities: teamRoundActivities,
                specialRule: getSpecialRuleForRound(currentRoundNumber)
              });
            } else {
              rankingContainer.innerHTML = '<div class="empty-state"><p>En attente des données d\'équipe...</p></div>';
            }
          } else {
            rankingContainer.innerHTML = '<div class="empty-state"><p>Erreur chargement équipes</p></div>';
          }
        } catch (e) {
          console.error('Erreur fetch teams:', e);
          rankingContainer.innerHTML = '<div class="empty-state"><p>Erreur réseau</p></div>';
        }
      } else {
        // MODE STANDARD : rendu classique
        const roundDates = getRoundDates(currentRoundNumber);
        const endDate = today < new Date(roundDates.end) ? today : roundDates.end;

      // DEBUG: Afficher les dates exactes

      const roundActivities = filterByPeriod(allActivities, roundDates.start, endDate);

      // DEBUG: Si pas d'activités, montrer pourquoi
      if (roundActivities.length === 0 && allActivities.length > 0) {
        const sampleDates = allActivities.slice(0, 5).map(a => a.start_date?.substring(0,10));
        console.warn('Aucune activité dans la période! Exemples de dates disponibles:', sampleDates);
      }

      // La règle du round est lue AVANT le calcul : 'pluie_qui_mouille' pondère
      // chaque activité (×1,5 sous la pluie) avant la somme des D+, contrairement
      // au handicap qui ajuste le total par athlète une fois celui-ci calculé.
      const currentRule = getSpecialRuleForRound(currentRoundNumber);
      const currentRuleDetails = currentRule ? (ROUND_RULES[currentRule] || null) : null;

      let ranking = calculateRanking(roundActivities, seasonData?.active || [], currentRule);

      // Classement en direct au D+ brut (choix du 07/12) : jokers et bonus n'y
      // changent pas le D+, le simulateur montre le résultat avec leurs effets.
      // Seul le bouclier est gardé : il protège, il ne touche pas au D+.
      // En finale le bouclier ne protège pas (il est rendu) : pas de marque
      const shieldsCount = !isFinaleRoundEffective(currentRoundNumber, seasonData?.active?.length ?? null);
      ranking = markShields(ranking, currentRoundNumber, shieldsCount);

      // Appliquer le handicap si actif
      if (currentRule === 'handicap' && yearlyStandingsCache) {
        ranking = applyHandicapRule(ranking, yearlyStandingsCache);
      }

      // Stats saison pour chaque participant
      const seasonDates = getSeasonDates(currentSeasonNumber);
      const seasonStats = {};
      PARTICIPANTS.forEach(p => {
        const pActivities = filterByParticipant(
          filterByPeriod(allActivities, seasonDates.start, endDate),
          p.id
        );
        seasonStats[p.id] = calculateStats(pActivities);
      });

      // Marquer la zone de danger (prend en compte l'override d'éliminations du handicap)
     // Priorité : config admin (round_configs.json) > règle spéciale > config par défaut
        // Permet à l'admin de forcer le nombre d'éliminations d'un round via l'UI admin
        // (ex: R31 finale avec nbEliminations: 0 → aucune zone de danger)
        const configElimCount = getEffectiveNbEliminations(currentRoundNumber);
        const elimCount = configElimCount ?? (currentRuleDetails?.parameters?.eliminationsOverride || CHALLENGE_CONFIG.eliminationsPerRound);
      // Même règle que le moteur (standings-engine.js, frozen-results.js) : à
      // partir du R7, s'il y a au moins 2 joueurs à 0 D+ (hors bouclier), ils
      // sont TOUS éliminés, pas seulement les 2 derniers. Hors finale.
      const zeroPlayers = ranking.filter(e => !e.jokerEffects?.hasShield && (e.totalElevation || 0) === 0);
      const zeroRule = currentRoundNumber >= CHALLENGE_CONFIG.zeroElevationRuleFromRound
        && zeroPlayers.length >= 2 && !isFinaleRoundEffective(currentRoundNumber);
      // Comme le moteur : les joueurs à bouclier sont mis de côté, puis les
      // elimCount derniers des AUTRES sont éliminés. La coupe remonte donc
      // d'autant de places qu'il y a de boucliers en dessous.
      const eligible = ranking.filter(e => !e.jokerEffects?.hasShield);
      const doomed = zeroRule ? zeroPlayers : (elimCount > 0 ? eligible.slice(-elimCount) : []);
      const doomedIds = new Set(doomed.map(e => String(e.participant.id)));
      ranking.forEach(e => { e.isInDangerZone = doomedIds.has(String(e.participant.id)); e.isProtected = false; });
      // « Protégé » : un bouclier sous la ligne de coupe (sans lui, il sautait)
      const firstDanger = ranking.findIndex(e => e.isInDangerZone);
      ranking.forEach((e, i) => {
        if (e.jokerEffects?.hasShield && firstDanger >= 0 && i > firstDanger) e.isProtected = true;
      });

      // Calculer le rescapé du round précédent (depuis frozen results)
      const rescapeId = getRescapeFromPreviousRound(currentRoundNumber, frozenResultsCache);

      // D+ brut : pas d'étiquettes de bonus des éliminés dans ce classement
      const ephemeralEffects = {};

      // DA : places gagnées / perdues depuis minuit, à partir du jour 2 du round.
      // Même calcul que le classement en cours, activités coupées à 00 h.
      // Présentation seule : n'entre dans aucun score.
      let dayStartRanks = null;
      const midnight = new Date(today); midnight.setHours(0, 0, 0, 0);
      if (midnight > new Date(roundDates.start) && midnight < new Date(roundDates.end)) {
        const acts0 = filterByPeriod(allActivities, roundDates.start, new Date(midnight.getTime() - 1));
        let r0 = calculateRanking(acts0, seasonData?.active || [], currentRule);
        r0 = markShields(r0, currentRoundNumber, shieldsCount);
        if (currentRule === 'handicap' && yearlyStandingsCache) r0 = applyHandicapRule(r0, yearlyStandingsCache);
        dayStartRanks = Object.fromEntries(r0.map((e, i) => [String(e.participant.id), i + 1]));
      }

daNotes.round = ranking;
daNotes.roundStart = dayStartRanks;
renderRanking(rankingContainer, {
        ranking,
        dayStartRanks,
        seasonData,
        currentSeasonNumber,
        seasonStats,
        eliminationsCount: elimCount,
        currentRoundNumber,
        rescapeId,
        ephemeralEffects,
        roundActivities,
        specialRule: currentRule,
        specialRuleDetails: currentRuleDetails,
        // Nouveaux champs pour l'affichage du bandeau finale / no_bonus
        isFinale: isFinaleRoundEffective(currentRoundNumber, seasonData?.active?.length ?? null),
        isNoBonus: isNoBonusRound(currentRoundNumber),
        activityNotes: buildActivityNotes(roundActivities, seasonDates, endDate)
      });
      } // fin else mode standard
    }

    // Jauge collective de D+ du round en cours (pas de jauge en saison team,
    // ni avant sa saison de déblocage aux règles L54)
    const gaugeContainer = document.getElementById('elevationGaugeContainer');
    if (gaugeContainer && (getSeasonType(currentSeasonNumber)?.isTeamBased || !mechanicActive('gauge', currentSeasonNumber))) {
      gaugeContainer.innerHTML = '';
    } else if (gaugeContainer) {
      const gaugeDates = getRoundDates(currentRoundNumber);
      const gaugeEnd = today < new Date(gaugeDates.end) ? today : gaugeDates.end;
      renderElevationGauge(gaugeContainer, {
        gauge: computeLiveElevationGauge(
          filterByPeriod(allActivities, gaugeDates.start, gaugeEnd),
          seasonData?.active || []
        ),
        roundNumber: currentRoundNumber,
        elapsedFraction: (gaugeEnd - new Date(gaugeDates.start)) / (new Date(gaugeDates.end) - new Date(gaugeDates.start))
      });
    }

    // Câbler le bouton simulateur (idempotent : on remplace le handler)
        const simBtn = document.getElementById('simulatorBtn');
        if (simBtn) {
          simBtn.onclick = () => toggleSimulator(
            currentRoundNumber,
            allActivities,
            seasonData?.active || []
          );
        }


    // Arsenal (Jokers & Bonus)
    const arsenalContainer = document.getElementById('arsenalContainer');
    if (arsenalContainer) {
      renderArsenalSection(arsenalContainer, currentRoundNumber);
    }

    // Challenge des Éliminés
    const eliminatedContainer = document.getElementById('eliminatedChallengeContainer');
    if (eliminatedContainer) {
      renderEliminatedChallenge(eliminatedContainer);
    }

    // DA Atelier : étiquettes « nouveau leader d'un achievement » (24 h)
    placeAchievementTags();

    // DA Atelier : annotations du bandeau (après les classements qu'elles relisent)
    renderRoundNotes(buildRoundNotes());

    // Classement Général
    const finalStandingsContainer = document.getElementById('finalStandingsContainer');
    if (finalStandingsContainer) {
      renderFinalStandings(finalStandingsContainer);
    }

    // Historique
    const historyTimeline = document.getElementById('historyTimeline');
    if (historyTimeline) {
      renderHistorySection(historyTimeline);
    }

    // Guide des jokers
    const jokersGuide = document.getElementById('jokersGuide');
    if (jokersGuide) {
      renderJokersGuide(jokersGuide);
    }

    // Ticker des activités récentes
    renderActivityTicker();

    // Récap saison précédente (visible 48h après début R1 saison suivante)
    checkAndShowRecapButton();


    // Masquer le loader avec transition - méthode robuste pour mobile
    const loadingScreen = document.getElementById('loadingScreen');
    if (loadingScreen) {
      // Utiliser la classe CSS pour la transition
      loadingScreen.classList.add('hidden');
      // Fallback: forcer le masquage après la transition
      setTimeout(() => {
        loadingScreen.style.display = 'none';
        loadingScreen.style.visibility = 'hidden';
        loadingScreen.style.pointerEvents = 'none';
      }, 600);
    } else {
      console.warn('loadingScreen non trouvé');
    }

  } catch (error) {
    console.error('Erreur renderAll:', error);

    // Afficher l'erreur dans le loader
    const loadingScreen = document.getElementById('loadingScreen');
    if (loadingScreen) {
      loadingScreen.innerHTML = '<div class="loading-content"><div class="loading-title">Erreur</div><div class="loading-text">'+error.message+'</div></div>';
    }
  }
}

// ============================================
// RENDU: CHALLENGE DES ÉLIMINÉS
// ============================================
// RENDU: CLASSEMENT ÉQUIPES
// ============================================

/**
 * DA Atelier : notes manuscrites du bandeau pour le joueur connecté.
 * Relit les classements que le rendu vient de calculer (daNotes) et les bonus
 * en cache ; ne calcule aucun score. Le marquage garde sa cible secrète,
 * comme dans l'arsenal.
 */
function buildRoundNotes() {
  let me = null;
  try { me = localStorage.getItem('versant_athlete_id'); } catch { /* stockage bloqué */ }
  if (!me) return [];
  const notes = [];
  const m = (v) => `<span class="da-key">${formatElevation(Math.abs(v))}</span>`;
  const nth = (n) => n === 1 ? '1<sup>er</sup>' : `${n}<sup>e</sup>`;

  const round = daNotes.round;
  const teams = daNotes.teams;
  const myIdx = round ? round.findIndex(e => String(e.participant.id) === me) : -1;
  const myTeamIdx = teams ? teams.findIndex(t => (t.members || []).some(x => String(x.id) === me)) : -1;

  // Personne n'a encore de D+ : pas de « 1er : 0 m d'avance », un mot d'accueil
  const allZero = (list) => list && list.length && list.every(x => !x.totalElevation);
  if (allZero(round) || (myIdx < 0 && allZero(teams))) {
    notes.push({ text: getRoundInSeason(getCurrentDate()) === 1 ? 'Nouvelle saison, <span class="da-key">nouveau round</span>' : '<span class="da-key">Nouveau round</span>' });
  } else if (myIdx >= 0) {
    const e = round[myIdx];
    const cut = round.findIndex((x, i) => x.isInDangerZone && i > 0 && !round[i - 1].isInDangerZone);
    if (!e.totalElevation && !e.isProtected) notes.push({ text: 'Inactif à ce round → <span class="da-key">Éliminé</span>' });
    else notes.push({ text: roundSituationNote(round, myIdx, cut, daNotes.roundStart?.[me]) });
  } else if (myTeamIdx >= 0) {
    const last = teams.length - 1;
    const t = teams[myTeamIdx];
    if (teams.length < 2) { /* rien à comparer */ }
    else if (myTeamIdx === last) {
      const gap = teams[last - 1].totalElevation - t.totalElevation;
      notes.push({ text: H.dailyPick([
        () => `Ton équipe est dernière : il vous manque ${H.meters(gap)}`,
        () => `Ton équipe est ${H.hv('DERNIÈRE')} : il vous manque ${H.meters(gap, ['1'])}`,
      ], 'equipe-derniere')() });
    } else {
      // l'avance se mesure sur la dernière équipe : « les autres » seulement en tête
      const gap = t.totalElevation - teams[last].totalElevation;
      const tail = myTeamIdx === 0 ? "d'avance sur les autres" : "d'avance sur la dernière";
      const pos = `${H.hv(myTeamIdx + 1)}${H.small(myTeamIdx === 0 ? 'ère' : 'e')}`;
      notes.push({ text: H.dailyPick([
        () => `Ton équipe est ${pos} : ${H.under(H.meters(gap, ['1']), 'trait-M', '', true)} ${H.under(tail, 'emphasis-03')}`,
        () => `Ton équipe est ${pos} : ${H.meters(gap, ['1'])} ${tail}`,
      ], 'equipe')().replace(/^/, '<span class="da-nl">') + `</span><span class="da-ns">Équipe ${pos} : ${H.meters(gap, ['1'])} d'avance</span>` });
    }
  } else if (daNotes.elim) {
    const el = daNotes.elim;
    const i = el.findIndex(e => String(e.participant.id) === me);
    if (i === 0 && el.length > 1) notes.push({ text: `Tu mènes le challenge ${H.circle(H.accent(H.small('des éliminés')))} ${H.meters(el[0].totalElevation - el[1].totalElevation)} d'avance` });
    else if (i > 0) notes.push({ text: `${H.rank(i + 1)} au challenge des éliminés, à ${H.meters(el[i - 1].totalElevation - el[i].totalElevation)} du ${H.rank(i, [], '3')}` });
  } else if (daNotes.elimTeams) {
    const et = daNotes.elimTeams;
    const i = et.findIndex(t => (t.members || []).some(x => String(x.id) === me));
    if (i === 0 && et.length > 1) notes.push({ text: `ton équipe mène le challenge des éliminés, ${m(et[0].totalElevation - et[1].totalElevation)} d'avance` });
    else if (i > 0) notes.push({ text: `ton équipe, ${nth(i + 1)} au challenge des éliminés, à ${m(et[i - 1].totalElevation - et[i].totalElevation)} de la ${nth(i)}` });
  }

  // Ce qui te vise : jokers du round, bonus en cours (cible visible dans l'arsenal)
  const seasonStart = getSeasonStartRound(currentSeasonNumber);
  const who = (id) => getParticipantById(id)?.name || "quelqu'un";
  getActiveJokersForRound(currentRoundNumber).forEach(j => {
    const target = j.targetId || j.target_athlete_id;
    if (String(target) !== me) return;
    const type = JOKER_TYPES?.[j.jokerId];
    notes.push({ text: `${who(j.athleteId || j.athlete_id || j.participantId)} te vise : ${H.circle((type?.name || j.jokerId).toLowerCase(), 'circle-03', '')}` });
  });
  (bonusesCache || []).forEach(b => {
    if (String(b.target_athlete_id) !== me || b.bonus_id === 'marquage') return;
    if (b.elimination_round && b.elimination_round < seasonStart) return;
    if (bonusDisplayStatus(b, currentRoundNumber).status !== 'active') return;
    notes.push({ text: `${who(b.athlete_id)} te vise : ${H.circle((BONUS_TYPES?.[b.bonus_id]?.name || b.bonus_id).toLowerCase(), 'circle-03', '')}` });
  });
  return notes;
}

function renderTeamRanking(container, data) {
  const { teams, seasonData, currentSeasonNumber, currentRoundNumber, isFrozen, roundActivities, specialRule } = data;

  if (!teams || teams.length === 0) {
    container.innerHTML = '<div class="empty-state"><p>Aucune équipe formée</p></div>';
    return;
  }

  // Trier les équipes par D+ total décroissant
  const sortedTeams = [...teams].sort((a, b) => b.totalElevation - a.totalElevation);
  daNotes.teams = sortedTeams;
  const lastTeamIdx = sortedTeams.length - 1;

  // Détecter le type de round (finale principale = 2 équipes restantes)
  const isFinalePrincipale = sortedTeams.length === 2;
  const headerLabel = isFinalePrincipale
    ? `Finale Saison Équipes`
    : `Saison Équipes — Round ${getRoundInSeason(getCurrentDate())}`;

  let html = `
    <div class="team-ranking">
      <div class="team-ranking-header">
        <span>${headerLabel}</span>
      </div>
  `;

  sortedTeams.forEach((team, teamPosition) => {
    const isLastTeam = teamPosition === lastTeamIdx;
    const teamColor = team.color || TEAM_COLORS[team.index % TEAM_COLORS.length];
    const animal = team.animal || null;
    const position = teamPosition + 1;

    // Médaille pour le top 3
    const medal = medalPicto(position);

    // Nom équipe = animal en priorité, sinon couleur (fallback)
    const teamLabel = animal
      ? `${animalIcon(animal)} ${animal.name}`
      : `Équipe ${teamColor.name}`;

    // Badge danger : "ÉLIMINÉE" si round figé, "ZONE D'ÉLIMINATION" sinon
    const dangerBadge = isLastTeam
      ? (isFrozen
          ? (isFinalePrincipale
              ? '<span class="team-danger-badge">FINALISTE VAINCU</span>'
              : '<span class="team-danger-badge">ÉLIMINÉE</span>')
          : '<span class="team-danger-badge">Zone d\'élimination</span>')
      : (isFinalePrincipale && teamPosition === 0 && isFrozen
          ? '<span class="team-winner-badge">VAINQUEUR</span>'
          : '');

    html += `
      <div class="team-block ${isLastTeam ? 'team-danger' : ''}" data-team="${teamColor.name?.toLowerCase() || ''}" style="border-left: 4px solid ${teamColor.border}; background: ${teamColor.bg};">
        <div class="team-block-header">
          <span class="team-position">${medal || '#' + position}</span>
          <span class="team-name">${teamLabel}</span>
          <span class="team-total-elevation">${formatElevation(team.totalElevation)}</span>
          ${dangerBadge}
        </div>
        <div class="team-members">
    `;

    // Membres triés par D+ décroissant
    const membersSorted = [...team.members].sort((a, b) => (b.elevation || 0) - (a.elevation || 0));
    membersSorted.forEach((member, memberIdx) => {
      const participant = getParticipantById(member.id);
      const name = participant?.name || member.name || '?';
      const color = getAthleteColor(member.id);
      const initials = getAthleteInitials(member.id);

      html += `
          <div class="team-member-row ${isLastTeam ? 'in-danger' : ''}">
            <div class="team-member-info">
              <div class="athlete-avatar-small ${motifClass(member.id)}" style="background:linear-gradient(135deg,${color},${color}88)"><span class="da-initials">${initials}</span></div>
              <span class="team-member-name athlete-name-clickable" onclick="toggleAthleteActivities('${member.id}')">${name}${newShine(member.id, roundActivities)} <span class="athlete-name-toggle-icon" id="athlete-activities-icon-${member.id}">▾</span></span>
            </div>
            <span class="team-member-elevation">${formatElevation(member.elevation || 0)}</span>
          </div>
          ${renderAthleteActivitiesPanel(member.id, roundActivities, specialRule)}
      `;
    });

    html += `
        </div>
      </div>
    `;
  });

  html += '</div>';
  container.innerHTML = html;
}

// ============================================
// RENDU: CHALLENGE DES ÉLIMINÉS
// ============================================

/**
 * Helper local : retourne les bornes d'une saison sous forme d'objet complet.
 *
 * Depuis le refactor de config.js, getSeasonStartRound() et getRoundsForSeason()
 * lisent automatiquement la réalité depuis _frozenCache (via setFrozenCache).
 * Ce helper est juste un wrapper qui assemble les 2 valeurs.
 *
 * @returns {object} { startRound, endRound, roundsCount, isCompleted }
 */
function getRealSeasonBounds(seasonNumber, frozen) {
  const cache = frozen || frozenResultsCache;
  const startRound = getSeasonStartRound(seasonNumber, cache);
  const roundsCount = getRoundsForSeason(seasonNumber, cache);
  const isCompleted = !!cache?.eliminatedChallengeRankings?.[String(seasonNumber)];
  return {
    startRound,
    endRound: startRound + roundsCount - 1,
    roundsCount,
    isCompleted
  };
}

/**
 * Extrait les éliminés de la saison courante depuis frozen_results.json.
 * Utilisé comme fallback quand seasonData.eliminated est vide (cas saison team
 * où simulateTeamSeasonEliminations ne remplit pas correctement le tableau).
 *
 * Retourne un tableau d'objets { id, name, eliminatedRound, eliminatedSeason, reason }.
 * Le `eliminatedRound` est en numérotation "in-season" (1-based depuis le début de la saison),
 * pas la numérotation globale.
 */
function getEliminatedFromFrozen(seasonNumber, frozen) {
  if (!frozen?.rounds) return [];
  const { startRound } = getRealSeasonBounds(seasonNumber, frozen);
  const result = [];
  const seen = new Set();
  // Trier les rounds par numéro pour éliminer dans l'ordre
  const seasonRounds = Object.values(frozen.rounds)
    .filter(r => r && Number(r.seasonNumber) === Number(seasonNumber) && r.frozen)
    .sort((a, b) => (a.roundNumber || 0) - (b.roundNumber || 0));

  for (const round of seasonRounds) {
    const roundInSeason = (round.roundNumber || 0) - startRound + 1;
    for (const elim of (round.eliminations || [])) {
      if (!elim.id || seen.has(elim.id)) continue;
      seen.add(elim.id);
      result.push({
        id: String(elim.id),
        name: elim.name,
        eliminatedRound: roundInSeason,
        eliminatedSeason: Number(seasonNumber),
        reason: elim.reason || 'last_position'
      });
    }
  }
  return result;
}

/**
 * Rendu spécifique du challenge des éliminés en saison TEAM.
 * Les équipes éliminées sont conservées (composition figée au moment de l'élimination).
 * Classement :
 *   - Entre équipes : par D+ collectif cumulé depuis élimination
 *   - Au sein d'une équipe : par D+ individuel cumulé depuis élimination
 */
function renderTeamEliminatedChallenge(container) {
  if (!frozenResultsCache?.rounds) {
    container.innerHTML = '<div class="empty-state"><p>Aucun éliminé cette saison</p></div>';
    return;
  }

  // Bornes RÉELLES de la saison (lit dans frozen_results) plutôt que théoriques
  const { startRound, endRound } = getRealSeasonBounds(currentSeasonNumber, frozenResultsCache);
  const today = getCurrentDate();

const eliminatedTeams = [];
for (let rn = startRound; rn <= endRound; rn++) {
  const round = frozenResultsCache.rounds[String(rn)];
  if (!round?.frozen) continue;
  const elimEnd = round.dates?.end ? new Date(round.dates.end) : null;
  if (!elimEnd) continue;

  // Finale team (isFinalePrincipale) : TOUTES les équipes sont éliminées,
  // pas seulement celle stockée dans eliminatedTeam. On les récupère depuis round.teams.
  if (round.isFinalePrincipale && Array.isArray(round.teams) && round.teams.length > 0) {
    round.teams.forEach(team => {
      eliminatedTeams.push({
        roundNumber: rn,
        roundInSeason: rn - startRound + 1,
        eliminatedTeam: team,
        eliminatedAfter: elimEnd
      });
    });
  } else if (round.eliminatedTeam) {
    // Round normal team : une seule équipe éliminée
    eliminatedTeams.push({
      roundNumber: rn,
      roundInSeason: rn - startRound + 1,
      eliminatedTeam: round.eliminatedTeam,
      eliminatedAfter: elimEnd
    });
  }
}

  if (eliminatedTeams.length === 0) {
    container.innerHTML = '<div class="empty-state"><p>Aucune équipe éliminée cette saison</p></div>';
    return;
  }

  // Pour chaque équipe éliminée : calculer D+ par membre depuis l'élimination
  const teamsWithStats = eliminatedTeams.map(et => {
    const startMs = et.eliminatedAfter.getTime();
    const endMs = today.getTime();
    const members = (et.eliminatedTeam.members || []).map(m => {
      const acts = (allActivities || []).filter(a => {
        if (String(a.athlete?.id || a.athlete_id) !== String(m.id)) return false;
        if (a.excluded) return false;
        const ts = new Date(a.start_date).getTime();
        return ts >= startMs && ts <= endMs;
      });
      const elev = acts.reduce((s, a) => s + (a.total_elevation_gain || 0), 0);
      return {
        id: String(m.id),
        name: m.name,
        elevation: Math.round(elev),
        activitiesCount: acts.length
      };
    });
    const totalElevation = members.reduce((s, m) => s + m.elevation, 0);
    return {
      animal: et.eliminatedTeam.animal,
      color: et.eliminatedTeam.color,
      members,
      totalElevation,
      eliminatedAtRound: et.roundInSeason
    };
  });

  // Trier les équipes par D+ cumulé décroissant
  teamsWithStats.sort((a, b) => b.totalElevation - a.totalElevation);
  daNotes.elimTeams = teamsWithStats;

  // === RENDU HTML ===
  let html = `
    <div class="team-ranking">
      <div class="team-ranking-header">
        <span>Challenge des éliminés — Saison ${currentSeasonNumber}</span>
      </div>
  `;

  teamsWithStats.forEach((team, teamPosition) => {
    const teamColor = team.color || TEAM_COLORS[teamPosition % TEAM_COLORS.length];
    const animal = team.animal;
    const position = teamPosition + 1;
    const medal = medalPicto(position);
    const teamLabel = animal ? `${animalIcon(animal)} ${animal.name}` : `Équipe`;
    const elimBadge = `<span class="team-elim-round-badge">Éliminée R${team.eliminatedAtRound}</span>`;

    html += `
      <div class="team-block" data-team="${teamColor.name?.toLowerCase() || ''}" style="border-left: 4px solid ${teamColor.border}; background: ${teamColor.bg};">
        <div class="team-block-header">
          <span class="team-position">${medal || '#' + position}</span>
          <span class="team-name">${teamLabel}</span>
          <span class="team-total-elevation">${formatElevation(team.totalElevation)}</span>
          ${elimBadge}
        </div>
        <div class="team-members">
    `;

    const membersSorted = [...team.members].sort((a, b) => (b.elevation || 0) - (a.elevation || 0));
    membersSorted.forEach(member => {
      const participant = getParticipantById(member.id);
      const name = participant?.name || member.name || '?';
      const color = getAthleteColor(member.id);
      const initials = getAthleteInitials(member.id);
      html += `
          <div class="team-member-row">
            <div class="team-member-info">
              <div class="athlete-avatar-small ${motifClass(member.id)}" style="background:linear-gradient(135deg,${color},${color}88)"><span class="da-initials">${initials}</span></div>
              <span class="team-member-name">${name}</span>
            </div>
            <span class="team-member-elevation">${formatElevation(member.elevation || 0)}</span>
          </div>
      `;
    });

    html += `
        </div>
      </div>
    `;
  });

  html += '</div>';
  container.innerHTML = html;
}

/**
 * Classement du round en direct au D+ brut : marque seulement les boucliers
 * actifs (dessin à côté du nom, « Protégé », ligne de coupe qui en tient
 * compte). Aucun D+ n'est modifié ; les effets sont dans le simulateur.
 */
function markShields(ranking, roundNumber, shieldsCount = true) {
  const shielded = new Set(!shieldsCount ? [] : getActiveJokersForRound(roundNumber)
    .filter(j => j.jokerId === 'bouclier').map(j => String(j.participantId)));
  return ranking.map(e => {
    const has = shielded.has(String(e.participant.id));
    return { ...e, jokerEffects: { bonuses: has ? { shield: true } : {}, hasShield: has } };
  });
}

function renderEliminatedChallenge(container) {
  // Branchement saison team : rendu spécifique par équipes éliminées
  const seasonType = getSeasonType(currentSeasonNumber);
  if (seasonType?.isTeamBased) {
    return renderTeamEliminatedChallenge(container);
  }

  // === SAISON STANDARD ===
  // Fallback : si seasonData.eliminated est vide, lire depuis frozen_results.
  let eliminatedList = seasonData?.eliminated;
  if (!eliminatedList?.length && frozenResultsCache) {
    eliminatedList = getEliminatedFromFrozen(currentSeasonNumber, frozenResultsCache);
  }

  if (!eliminatedList?.length) {
    container.innerHTML = '<div class="empty-state"><p>Aucun éliminé cette saison</p></div>';
    return;
  }

  const seasonDates = getSeasonDates(currentSeasonNumber);
  const ranking = calculateEliminatedChallenge(allActivities, eliminatedList, seasonDates, getCurrentDate());

  if (ranking.length === 0) {
    container.innerHTML = '<div class="empty-state"><p>Les éliminés n\'ont pas encore d\'activités depuis leur élimination</p></div>';
    return;
  }

  // Déterminer qui a reçu un bonus éphémère (meilleur des 2 éliminés de chaque round)
  const bonusRecipients = getBonusRecipientsForSeason(currentSeasonNumber);
  // Bonus encore à jouer (visible de tous) : bonus de la saison ni lancé ni
  // activé, ou bonus gagné dont le choix n'est pas encore fait
  const seasonStartRound = getSeasonStartRound(currentSeasonNumber, frozenResultsCache);
  const seasonBonuses = (bonusesCache || []).filter(b => !b.elimination_round || b.elimination_round >= seasonStartRound);
  const bonusToPlay = id => {
    const mine = seasonBonuses.filter(b => String(b.athlete_id) === String(id));
    if (mine.some(b => b.status === 'available' || (!b.used_at && !b.activated_at && !b.used_in_round))) return true;
    return bonusRecipients.has(String(id)) && mine.length === 0;
  };

  // Calculer les effets de bonus pour chaque éliminé (cumulés sur toute la saison)
  const bonusEffectsByAthlete = {};
  for (const eliminated of eliminatedList) {
    const effects = { gained: 0, lost: 0, details: [] };
    // Parcourir tous les rounds de la saison pour cumuler les effets par-round
    // Bornes réelles de la saison (rounds figés), pas une formule à durée fixe
    const { startRound: seasonStartRound, endRound: seasonEndRound } = getRealSeasonBounds(currentSeasonNumber);
    for (let roundNum = seasonStartRound; roundNum <= seasonEndRound; roundNum++) {
      const roundEffects = getEphemeralBonusEffectsForEliminatedAthlete(eliminated.id, roundNum, bonusesCache, seasonBonusesCache);
      effects.gained += roundEffects.gained;
      effects.lost += roundEffects.lost;
      effects.details.push(...roundEffects.details);
    }
    // Ajouter les bonus saisonniers (second souffle, trap, etc.) UNE SEULE FOIS
    const seasonalEffects = getSeasonalBonusEffectsForEliminatedAthlete(eliminated.id, bonusesCache, seasonBonusesCache, allActivities, frozenResultsCache?.rounds, currentSeasonNumber);
    effects.gained += seasonalEffects.gained;
    effects.lost += seasonalEffects.lost;
    effects.details.push(...seasonalEffects.details);

    bonusEffectsByAthlete[eliminated.id] = effects;
  }

  // Appliquer les bonus éphémères au D+ total des éliminés
  ranking.forEach(e => {
    const bonusEffects = bonusEffectsByAthlete[e.participant.id] || { gained: 0, lost: 0 };
    const netBonus = bonusEffects.gained - bonusEffects.lost;
    if (netBonus !== 0) {
      e.totalElevation = Math.max(0, e.totalElevation + netBonus);
    }
  });

  // Le joueur sous Brouillard, lui, voit son vrai D+ sur sa ligne
  let elimMeId = null;
  try { elimMeId = localStorage.getItem('versant_athlete_id'); } catch { /* stockage bloqué */ }
  // Brouillard (bonus de saison) : D+ caché jusqu'à la fin de la saison, le
  // joueur apparaît dernier pour tous. La révélation se fait dans l'historique
  // (classement final de la saison), qui garde les vrais chiffres.
  const fogged = id => (bonusEffectsByAthlete[id]?.details || []).some(d => d.type === 'brouillard');
  const byFogThenElevation = (a, b) => (fogged(a.participant.id) - fogged(b.participant.id)) || (b.totalElevation - a.totalElevation);

  // Re-trier et re-assigner les positions après application des bonus
  ranking.sort(byFogThenElevation);
  ranking.forEach((e, i) => {
    e.fogged = fogged(e.participant.id);
    e.position = i + 1;
    e.points = getEliminatedChallengePoints(e.position, eliminatedChallengeRosterSize(eliminatedList));
  });
  // Notes manuscrites : jamais d'écart calculé avec un D+ caché
  daNotes.elim = ranking.filter(e => !e.fogged);

  // DA : places gagnées / perdues depuis minuit (même calcul, activités
  // coupées à 00 h, mêmes bonus). Présentation seule.
  let elimStartRanks = null;
  const elimMidnight = new Date(getCurrentDate()); elimMidnight.setHours(0, 0, 0, 0);
  if (elimMidnight > new Date(seasonDates.start)) {
    const before = new Date(elimMidnight.getTime() - 1);
    const r0 = calculateEliminatedChallenge(filterByPeriod(allActivities, seasonDates.start, before), eliminatedList, seasonDates, before);
    r0.forEach(e => {
      const fx = bonusEffectsByAthlete[e.participant.id];
      if (fx && fx.gained !== fx.lost) e.totalElevation = Math.max(0, e.totalElevation + fx.gained - fx.lost);
    });
    r0.sort(byFogThenElevation);
    elimStartRanks = Object.fromEntries(r0.map((e, i) => [String(e.participant.id), i + 1]));
  }

  let html = elimGaugeNote() + '<div class="ranking-header"><div>Pos.</div><div>Athlète</div><div>D+ cumulé</div><div>Éliminé</div><div>Points</div></div>';
  ranking.forEach(e => {
    const hasBonus = bonusRecipients.has(String(e.participant.id));
    const bonusBadge = bonusToPlay(e.participant.id)
      ? `<span class="bonus-badge bonus-badge--ready" title="Bonus des éliminés à jouer">${picto('cadeau', '🎁', 'Bonus à jouer')}</span>`
      : hasBonus ? `<span class="bonus-badge" title="Meilleur des 2 éliminés - A reçu un bonus éphémère">${picto('cadeau', '🎁')}</span>` : '';

    // Calculer les pilules de bonus éphémères
    const bonusEffects = bonusEffectsByAthlete[e.participant.id] || { gained: 0, lost: 0, details: [] };
    let bonusPills = '';

    // Générer une pilule descriptive par type de bonus
    for (const detail of (bonusEffects.details || [])) {
      switch (detail.type) {
        case 'embuscade_gain':
          bonusPills += `<span class="bonus-tag ephemeral-gained" title="Embuscade sur ${detail.from}">${picto('embuscade', '🏹', 'Embuscade')} dont ${formatElevation(detail.amount, false)} m volés</span>`;
          break;
        case 'trap_gain':
          bonusPills += `<span class="bonus-tag ephemeral-gained" title="Piège déclenché sur ${detail.from}">${picto('trap', '🪤')} dont ${formatElevation(detail.amount, false)} m piégés</span>`;
          break;
        case 'second_souffle':
          bonusPills += `<span class="bonus-tag ephemeral-gained" title="Second Souffle : x2 sur ${detail.activityName}">${picto('second_souffle', '🔥', 'Second souffle')} dont ${formatElevation(detail.amount, false)} m (second souffle)</span>`;
          break;
        case 'malediction_gain':
          bonusPills += `<span class="bonus-tag ephemeral-gained" title="Malédiction sur ${detail.from}">${picto('malediction', '🪬', 'Malédiction')} dont ${formatElevation(detail.amount, false)} m maudits</span>`;
          break;
        case 'marquage':
          bonusPills += `<span class="bonus-tag ephemeral-stolen" title="Marqué par ${detail.by}">${picto('marquage', '🎯', 'Marquage')} -${formatElevation(detail.amount, false)} m</span>`;
          break;
        case 'malediction_victim':
          bonusPills += `<span class="bonus-tag ephemeral-stolen" title="Maudit par ${detail.by}">${picto('malediction', '🪬', 'Malédiction')} -${formatElevation(detail.amount, false)} m</span>`;
          break;
        case 'kamikaze_victim':
          bonusPills += `<span class="bonus-tag ephemeral-stolen" title="Kamikaze par ${detail.by}">${picto('kamikaze', '💣', 'Kamikaze')} -${formatElevation(detail.amount, false)} m</span>`;
          break;
        case 'kamikaze_self':
          bonusPills += `<span class="bonus-tag ephemeral-stolen" title="Kamikaze (auto)">${picto('kamikaze', '💣', 'Kamikaze')} -${formatElevation(detail.amount, false)} m</span>`;
          break;
        case 'duel':
          bonusPills += `<span class="bonus-tag ephemeral-info" title="Duel en cours">${picto('duel', '⚔️')} Duel</span>`;
          break;
        case 'brouillard':
          bonusPills += `<span class="bonus-tag ephemeral-info" title="D+ masqué">${picto('brouillard', '🌫️', 'Brouillard')} Brouillard</span>`;
          break;
      }
    }

    html += `<div class="ranking-row" data-participant-id="${e.participant.id}">
      <div class="ranking-position">${e.position}</div>
      <div class="ranking-athlete">
        <div class="athlete-avatar ${motifClass(e.participant.id)}" style="background:linear-gradient(135deg,${getAthleteColor(e.participant.id)},${getAthleteColor(e.participant.id)}88)"><span class="da-initials">${getAthleteInitials(e.participant.id)}</span></div>
        <div class="athlete-info">
          <span class="athlete-name">${e.participant.name} ${bonusBadge}</span>
          <span class="athlete-status eliminated">${e.daysSinceElimination}j depuis élim.</span>
          ${e.fogged ? '' : deltaBadge(elimStartRanks, e.participant.id, e.position)}
        </div>
      </div>
      <div class="ranking-elevation${e.fogged ? ' is-fogged' : ''}">
        ${e.fogged && String(e.participant.id) === String(elimMeId)
          ? `<span class="da-fog da-fog--mine" title="Ton vrai D+ : les autres voient « ? » jusqu'à la fin de la saison">${picto('brouillard', '🌫️', 'Brouillard')} ${formatElevation(e.totalElevation, false)} <span class="elevation-unit">m</span></span>`
          : e.fogged
          ? `<span class="da-fog" title="D+ masqué par le Brouillard jusqu'à la fin de la saison">${picto('brouillard', '🌫️', 'Brouillard')} ?</span>`
          : `${formatElevation(e.totalElevation, false)} <span class="elevation-unit">m</span>
        ${bonusPills ? `<div class="elevation-bonuses">${bonusPills}</div>` : ''}`}
      </div>
      <div class="ranking-round">R${e.eliminatedRound}</div>
      <div class="ranking-points"><span class="points-badge">${e.points} pts</span></div>
    </div>`;
  });
  container.innerHTML = html;
}

/**
 * Détermine qui a reçu un bonus éphémère pour une saison donnée
 * Le meilleur des 2 éliminés (celui avec le plus de D+ pendant le round) reçoit un bonus
 * Sauf si les 2 ont le même D+ (y compris 0)
 * @returns {Set} IDs des joueurs ayant reçu un bonus
 */
function getBonusRecipientsForSeason(seasonNumber) {
  const recipients = new Set();
  if (!frozenResultsCache?.rounds) return recipients;

  // Rounds réels de la saison (cf. calculatePointsForSeason), pas une formule à durée fixe
  for (const roundData of Object.values(frozenResultsCache.rounds)) {
    if (Number(roundData?.seasonNumber) !== Number(seasonNumber)) continue;
    if (!roundData?.frozen || !roundData.eliminations || roundData.eliminations.length < 2) continue;

    // Trier les éliminés par D+ décroissant
    const sortedElims = [...roundData.eliminations].sort((a, b) => (b.elevation || 0) - (a.elevation || 0));
    const best = sortedElims[0];
    const second = sortedElims[1];

    // Le meilleur reçoit un bonus seulement s'il a plus de D+ que le second et que son D+ > 0
    if ((best.elevation || 0) > 0 && (best.elevation || 0) > (second.elevation || 0)) {
      recipients.add(String(best.id));
    }
  }

  return recipients;
}

// ============================================
// RENDU: CLASSEMENT GÉNÉRAL
// ============================================

function renderFinalStandings(container) {
  const activeIds = new Set((seasonData?.active || []).map(p => p.id));

  // Calculer les points depuis les résultats figés pour plus de précision
  const frozenPoints = calculatePointsFromFrozenResults(frozenResultsCache);

  // Calculer les points de la saison précédente
  const previousSeasonPoints = calculatePointsForSeason(currentSeasonNumber - 1, allActivities, getCurrentDate(), frozenResultsCache, bonusesCache, seasonBonusesCache);

  // Calculer les points de la saison actuelle (jusqu'au dernier round figé)
  const currentSeasonPoints = calculatePointsForSeason(currentSeasonNumber, allActivities, getCurrentDate(), frozenResultsCache, bonusesCache, seasonBonusesCache);

  // Utiliser yearlyStandingsCache mais l'enrichir avec les données figées
  const standings = yearlyStandingsCache || [];

  // Enrichir les standings avec les points figés et recalculer
  const enrichedStandings = standings.map(e => {
    const id = String(e.participant.id);
    const frozen = frozenPoints[id] || { mainPoints: 0, elimPoints: 0, bonusPoints: 0, wins: 0 };
    const prevSeason = previousSeasonPoints[id] || { mainPoints: 0, elimPoints: 0, rescapePoints: 0, gaugePoints: 0, total: 0 };
    const currSeason = currentSeasonPoints[id] || { mainPoints: 0, elimPoints: 0, rescapePoints: 0, gaugePoints: 0, total: 0 };

    // Utiliser les points figés s'ils sont supérieurs (plus fiables)
    const mainPts = Math.max(e.totalMainPoints || 0, frozen.mainPoints);
    const elimPts = e.totalEliminatedPoints || 0;
    const rescapePts = e.totalRescapePoints || 0;
    const gaugePts = e.totalGaugePoints || 0;
    const bonusPts = e.totalBonusPoints || 0;
    const wins = Math.max(e.wins || 0, frozen.wins);

    return {
      ...e,
      totalMainPoints: mainPts,
      totalEliminatedPoints: elimPts,
      totalRescapePoints: rescapePts,
      totalGaugePoints: gaugePts,
      bonusPoints: bonusPts,
      totalPoints: mainPts + elimPts + rescapePts + gaugePts + bonusPts,
      wins: wins,
      previousSeasonTotal: prevSeason.total,
      currentSeasonMain: currSeason.mainPoints,
      currentSeasonElim: currSeason.elimPoints,
      currentSeasonRescape: currSeason.rescapePoints,
      currentSeasonGauge: currSeason.gaugePoints,
      currentSeasonTotal: currSeason.total
    };
  });

  // Re-trier par points totaux
  enrichedStandings.sort((a, b) => b.totalPoints - a.totalPoints || b.wins - a.wins || b.totalMainPoints - a.totalMainPoints);
  enrichedStandings.forEach((e, i) => e.rank = i + 1);

  // HTML avec colonnes améliorées
  let html = `
    <div class="standings-header">
      <div>Rang</div>
      <div>Athlète</div>
      <div class="pts hide-mobile" title="Points des saisons précédentes">Saisons préc.</div>
      <div class="pts hide-mobile" title="Points de la saison actuelle"><span class="header-main">Principal</span> · <span class="header-elim">Éliminé</span></div>
      <div class="pts">Total</div>
      ${standingsJokerHeader()}
    </div>`;

  // DA Atelier : surligner « ta ligne » (présentation seule)
  let meId = null;
  try { meId = localStorage.getItem('versant_athlete_id'); } catch { /* stockage bloqué */ }

  const standingsNotes = buildStandingsNotes(enrichedStandings);

  // DA : places gagnées / perdues depuis la dernière fin de saison. Tant que
  // la saison en cours n'a pas de points, fin de S-1 contre fin de S-2.
  const seasonStarted = enrichedStandings.some(e => e.currentSeasonTotal > 0);
  const refPoints = (e) => e.totalPoints - (seasonStarted ? (e.currentSeasonTotal || 0) : (e.previousSeasonTotal || 0) + (e.currentSeasonTotal || 0));
  const refOrder = [...enrichedStandings].sort((a, b) => refPoints(b) - refPoints(a));
  const standingsRef = refOrder.some(refPoints) ? Object.fromEntries(refOrder.map((e, i) => [String(e.participant.id), i + 1])) : null;
  const refLabel = seasonStarted ? `depuis la fin de la saison ${currentSeasonNumber - 1}` : `sur la saison ${currentSeasonNumber - 1}`;

  enrichedStandings.forEach(e => {
    const isActive = activeIds.has(e.participant.id);
    const isMe = meId && String(e.participant.id) === String(meId);
    const wins = e.wins > 0 ? `<span class="wins-badge">×${e.wins}</span>` : '';
    const isCurrentSeasonEliminated = seasonData?.eliminated?.some(el => el.id === e.participant.id);

    let statusBadge = '';
    if (isActive) {
      statusBadge = '<span class="active-badge">En course</span>';
    } else if (isCurrentSeasonEliminated) {
      const elimData = seasonData.eliminated.find(el => el.id === e.participant.id);
      statusBadge = `<span class="elim-badge">Élim. R${elimData?.eliminatedRound || '?'}</span>`;
    }

    // Colonne saison actuelle : valeurs colorées texte (pas de fond)
    const currentSeasonParts = [];
    if (e.currentSeasonMain > 0) {
      currentSeasonParts.push(`<span class="pts-text-main">${e.currentSeasonMain}</span>`);
    }
    if (e.currentSeasonRescape > 0) {
      currentSeasonParts.push(`<span class="pts-text-rescape">+${e.currentSeasonRescape}</span>`);
    }
    if (e.currentSeasonGauge > 0) {
      currentSeasonParts.push(`<span class="pts-text-gauge" title="Jauge collective de D+">+${e.currentSeasonGauge}</span>`);
    }
    if (e.currentSeasonElim > 0) {
      currentSeasonParts.push(`<span class="pts-text-elim">+${e.currentSeasonElim}</span>`);
    }
    const currentSeasonHtml = currentSeasonParts.length > 0
      ? `<span class="season-pts-detail">${currentSeasonParts.join(' ')}</span>`
      : `<span class="pts-zero">-</span>`;

    // Détail du total en hover uniquement
    const hoverParts = [];
    if (e.totalMainPoints > 0) hoverParts.push(`Principal: ${e.totalMainPoints}`);
    if (e.totalRescapePoints > 0) hoverParts.push(`Rescapé: +${e.totalRescapePoints}`);
    if (e.totalGaugePoints > 0) hoverParts.push(`Jauge D+: +${e.totalGaugePoints}`);
    if (e.totalEliminatedPoints > 0) hoverParts.push(`Éliminé: +${e.totalEliminatedPoints}`);
    if (e.bonusPoints > 0) hoverParts.push(`Bonus: +${e.bonusPoints}`);
    const hoverTitle = hoverParts.length > 1 ? hoverParts.join(' \u00B7 ') : '';

    html += `<div class="standings-row ${isActive ? '' : 'eliminated'}${isMe ? ' is-me' : ''}">
      <div class="standings-rank">${e.rank}</div>
      <div class="standings-athlete">
        <div class="athlete-avatar-small ${motifClass(e.participant.id)}" style="background:linear-gradient(135deg,${getAthleteColor(e.participant.id)},${getAthleteColor(e.participant.id)}88)"><span class="da-initials">${getAthleteInitials(e.participant.id)}</span></div>
        <span><a class="da-athlete-link" href="dashboard.html${isMe ? '' : `?athlete=${encodeURIComponent(e.participant.id)}`}" title="Voir la fiche de ${String(e.participant.name).replace(/"/g, '&quot;')} (jokers restants)">${e.participant.name}</a></span>${wins}${statusBadge}${deltaBadge(standingsRef, e.participant.id, e.rank, refLabel)}
      </div>
      <div class="pts standings-points prev hide-mobile">${e.previousSeasonTotal || '-'}</div>
      <div class="pts standings-points current hide-mobile">${currentSeasonHtml}</div>
      <div class="pts standings-total"${hoverTitle ? ` title="${hoverTitle}"` : ''}>${e.totalPoints}</div>
      ${standingsJokerCells(e.participant.id)}
      ${standingsNotes[e.rank] ? `<span class="da-standings-note da-only" aria-hidden="true">${standingsNotes[e.rank]}</span>` : ''}
    </div>`;
  });

  container.innerHTML = html;
  placeStandingsTags(container, standingsNotes.spans);
  renderStandingsSwitch(container);
}

// ============================================
// CLASSEMENT GÉNÉRAL : BASCULE « POINTS / JOKERS DISPO »
// ============================================
// Chaque ligne porte les deux jeux de cellules (.pts et .jk) ; la classe du
// tableau (mode-points / mode-jokers) montre l'un ou l'autre. Le stock vient de
// getJokerStock, comme l'arsenal et le dashboard : aucun calcul de plus.
// Présentation seule : le classement et son ordre ne changent pas.
let standingsMode = 'points';
let standingsSwitching = false;
let standingsMarkerSeed = 7;
const standingsJokerIds = () => Object.keys(JOKER_TYPES);
const reducedMotion = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const jokerPicto = id => picto(id, JOKER_TYPES[id]?.icon || '', JOKER_TYPES[id]?.name || id);

/** Jokers en jeu cette saison (calendrier des mécaniques des nouvelles éditions). */
function standingsJokersShown() {
  if (editionEnded) return false;
  try { return mechanicActive('jokers', currentSeasonNumber); } catch { return true; }
}

function standingsJokerHeader() {
  return standingsJokerIds().map(id => `<div class="jk jk-col" title="${JOKER_TYPES[id].name}">${jokerPicto(id)}</div>`).join('')
    + '<div class="jk jk-compact">Jokers</div>';
}

/** Une colonne par joker (grand écran), ou les quatre dans une seule (téléphone). */
function standingsJokerCells(participantId) {
  const stock = getJokerStock(participantId);
  const cols = standingsJokerIds().map(id => {
    const n = stock[id] || 0;
    return `<div class="jk jk-col jk-cell${n ? '' : ' is-empty'}"><span class="jk-count" aria-hidden="true">${n || '–'}</span><span class="da-sr">${JOKER_TYPES[id].name} : ${n}</span></div>`;
  }).join('');
  const compact = standingsJokerIds().map(id => {
    const n = stock[id] || 0;
    return `<span class="jk-mini${n ? '' : ' is-empty'}" title="${JOKER_TYPES[id].name}">${jokerPicto(id)}${n}</span>`;
  }).join('');
  return `${cols}<div class="jk jk-compact">${compact}</div>`;
}

function applyStandingsMode(container) {
  container.classList.toggle('mode-points', standingsMode === 'points');
  container.classList.toggle('mode-jokers', standingsMode === 'jokers');
  for (const b of document.querySelectorAll('#standingsSwitch [data-mode]')) {
    b.setAttribute('aria-pressed', String(b.dataset.mode === standingsMode));
  }
}

/** Les deux onglets, sous le titre ; cachés si les jokers ne sont pas en jeu. */
function renderStandingsSwitch(container) {
  const box = document.getElementById('standingsSwitch');
  if (!box) return;
  if (!standingsJokersShown()) {
    box.hidden = true;
    standingsMode = 'points';
    applyStandingsMode(container);
    return;
  }
  if (!box.dataset.ready) {
    box.dataset.ready = '1';
    box.innerHTML = `<div class="standings-switch__seg" role="group" aria-label="Affichage du classement général">
        <span class="standings-switch__marker" aria-hidden="true"></span>
        <button type="button" data-mode="points">Points</button>
        <button type="button" data-mode="jokers">Jokers dispo</button>
      </div>`;
    box.addEventListener('click', e => {
      const button = e.target.closest('[data-mode]');
      if (button) setStandingsMode(button.dataset.mode);
    });
    window.addEventListener('resize', () => placeStandingsMarker(false));
    document.fonts?.ready.then(() => placeStandingsMarker(false));
  }
  box.hidden = false;
  applyStandingsMode(container);
  placeStandingsMarker(false);
}

/** Le feutre de la DA (js/da-atelier.js) sous l'onglet choisi ; il glisse d'un onglet à l'autre. */
function placeStandingsMarker(animate) {
  const box = document.getElementById('standingsSwitch');
  const marker = box?.querySelector('.standings-switch__marker');
  const button = box?.querySelector(`[data-mode="${standingsMode}"]`);
  if (!marker || !button || !button.offsetWidth) return;
  const w = button.offsetWidth + 8;
  if (window.daMarkerSVG) marker.style.setProperty('--da-mk', window.daMarkerSVG(w, 22, standingsMarkerSeed++, 'light'));
  const moving = animate && !reducedMotion();
  marker.classList.toggle('is-moving', moving);
  marker.style.width = `${w}px`;
  marker.style.transform = `translateX(${button.offsetLeft - 4}px)`;
  if (moving && marker.animate) {
    marker.animate([{ scale: '1 0.7' }, { scale: '1 1' }], { duration: 220, delay: 120, easing: 'cubic-bezier(.34, 1.8, .64, 1)' });
  }
}

/** Les totaux défilent jusqu'à leur valeur au retour sur les points. */
function countUpTotals(elements) {
  for (const el of elements) {
    if (!/^\d+$/.test(el.textContent.trim())) continue;
    const end = Number(el.textContent);
    const from = Math.max(0, end - 12);
    const t0 = performance.now();
    const step = now => {
      const k = Math.min(1, (now - t0) / 450);
      el.textContent = String(Math.round(from + (end - from) * (1 - (1 - k) ** 3)));
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
}

/**
 * Bascule animée : les cellules sortantes montent et s'effacent, les entrantes
 * arrivent ligne par ligne, les dessins des jokers sautent en place. L'en-tête
 * et les lignes gardent leur hauteur : le tableau ne saute pas.
 */
function setStandingsMode(next) {
  const container = document.getElementById('finalStandingsContainer');
  if (!container || next === standingsMode || standingsSwitching) return;
  const shown = selector => [...container.querySelectorAll(selector)].filter(el => el.offsetParent !== null);
  const rows = [...container.querySelectorAll('.standings-header, .standings-row')];
  if (next === 'jokers') rows.forEach(el => { el.style.minHeight = `${el.offsetHeight}px`; });
  const outCells = shown(standingsMode === 'points' ? '.pts' : '.jk');
  standingsMode = next;
  placeStandingsMarker(true);
  const swap = () => {
    if (next === 'points') rows.forEach(el => { el.style.minHeight = ''; });
    applyStandingsMode(container);
  };
  if (reducedMotion() || !Element.prototype.animate) { swap(); return; }

  standingsSwitching = true;
  const leaving = outCells.map((el, i) => el.animate(
    [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-6px)' }],
    { duration: 140, delay: i * 8, easing: 'ease-in', fill: 'forwards' }));
  Promise.all(leaving.map(a => a.finished)).catch(() => {}).then(() => {
    swap();
    leaving.forEach(a => a.cancel());
    shown(next === 'points' ? '.pts' : '.jk').forEach((el, i) => el.animate(
      [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }],
      { duration: 260, delay: i * 12, easing: 'cubic-bezier(.2, .8, .2, 1)', fill: 'backwards' }));
    if (next === 'jokers') {
      shown('.jk .picto').forEach((el, i) => el.animate(
        [{ transform: 'scale(0.55)' }, { transform: 'scale(1)' }],
        { duration: 340, delay: i * 4, easing: 'cubic-bezier(.34, 1.8, .64, 1)', fill: 'backwards' }));
    } else {
      countUpTotals(shown('.standings-row .standings-total'));
    }
    standingsSwitching = false;
  });
}

/**
 * DA Atelier : une ou deux notes à la main sous le classement général, à
 * partir de la saison 3 (avant, les écarts ne disent rien). Relit le
 * classement déjà calculé, ne calcule aucun score. Renvoie { rang: html } ;
 * la note est posée sur la ligne de ce rang, sans en changer la hauteur
 * (dans la marge sur grand écran, par-dessus la ligne en largeur moyenne,
 * absente sur téléphone : voir css/da/home.css).
 *  - coude-à-coude : 2 ou 3 joueurs consécutifs à 3 pts ou moins (le groupe
 *    le plus haut, un trio de préférence) ;
 *  - remontée : places gagnées en deux saisons, par rapport au rang qu'aurait
 *    le joueur sans elles (4 places au moins ; la plus forte).
 */
/**
 * DA Atelier, téléphone : les notes de marge du classement général deviennent
 * des étiquettes griffonnées, repliées au bord droit du tableau (une languette
 * posée sur le trait du cadre). Un toucher la tire par-dessus les totaux, un
 * autre la range. Un trait MANIC vertical montre les lignes concernées.
 * Présentation seule : relit les notes déjà construites (buildStandingsNotes).
 */
function placeStandingsTags(container, spans, opts = {}) {
  const { rowSelector = '.standings-row', anyWidth = false, max = 2, label = 'Note du classement', className = '' } = opts;
  container.querySelectorAll('.da-tag, .da-tag-line').forEach(n => n.remove());
  container._daTagDraw = null;
  if (!document.documentElement.classList.contains('da-atelier') || !spans?.length) return;
  const section = container.closest('section');
  const draw = () => {
    container.querySelectorAll('.da-tag, .da-tag-line').forEach(n => n.remove());
    if (!anyWidth && window.innerWidth >= 740) return;   // au-delà, la note va sur la ligne ou dans la marge
    const rows = container.querySelectorAll(rowSelector);
    // une note rattachée à un joueur (sp.id) ou à des rangs (sp.from..sp.to)
    const rowOf = sp => container.querySelector(`${rowSelector}[data-participant-id="${sp.id}"]`);
    const cb = container.getBoundingClientRect();
    const sb = section ? section.getBoundingClientRect() : cb;
    const rel = el => { const r = el.getBoundingClientRect(); return { top: r.top - cb.top, bottom: r.bottom - cb.top, left: r.left - cb.left }; };
    spans.slice(0, max).forEach((sp, k) => {
      const first = sp.id != null ? rowOf(sp) : rows[sp.from - 1], last = sp.id != null ? first : rows[sp.to - 1];
      if (!first || !last || !first.offsetParent) return;
      const a = rel(first), z = rel(last), single = sp.id != null || sp.from === sp.to;
      // une seule ligne : l'étiquette déborde un peu dessus et dessous pour tenir deux lignes de texte
      const top = single ? a.top - 9 : a.top + 4, h = single ? z.bottom - a.top + 18 : z.bottom - a.top - 8;
      const tag = document.createElement('div');
      tag.className = 'da-tag' + (single ? ' da-tag--single' : '') + (className ? ' ' + className : '');
      tag.style.cssText = `top:${top}px;height:${h}px;right:${-(sb.right - cb.right + 5)}px`;
      tag.innerHTML = `<div class="da-tag__sheet" role="button" tabindex="0" aria-expanded="false" aria-label="${label}">
          <span class="da-tag__paper"></span><svg class="da-tag__frame" viewBox="0 0 240 ${Math.round(h)}" preserveAspectRatio="none" aria-hidden="true"></svg>
          <span class="da-tag__grip" aria-hidden="true"></span><span class="da-tag__text"><span>${sp.html}</span></span></div>`;
      // Cadre au trait : quatre traits qui débordent, jamais tout à fait droits
      let seed = 97 + (sp.id != null ? Number(String(sp.id).replace(/\D/g, '').slice(-6)) || 7 : sp.from) * 31 + k;
      const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296 - 0.5);
      const W = 240, H = Math.round(h);
      const C = [[2 + rnd() * 3, 2 + rnd() * 3], [W - 2 + rnd() * 3, 2 + rnd() * 3], [W - 2 + rnd() * 3, H - 2 + rnd() * 3], [2 + rnd() * 3, H - 2 + rnd() * 3]];
      let d = '';
      for (let i = 0; i < 4; i++) {
        const [x1, y1] = C[i], [x2, y2] = C[(i + 1) % 4], L = Math.hypot(x2 - x1, y2 - y1), ux = (x2 - x1) / L, uy = (y2 - y1) / L;
        const p = 2 + Math.abs(rnd()) * 6, q = 2 + Math.abs(rnd()) * 6, sx = x1 - ux * p, sy = y1 - uy * p, ex = x2 + ux * q, ey = y2 + uy * q, bow = rnd() * 3;
        d += `M${sx.toFixed(1)} ${sy.toFixed(1)} Q${((sx + ex) / 2 - uy * bow).toFixed(1)} ${((sy + ey) / 2 + ux * bow).toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)} `;
      }
      tag.querySelector('.da-tag__frame').innerHTML = `<path d="${d}"/>`;
      const sheet = tag.querySelector('.da-tag__sheet');
      const toggle = () => { tag.classList.toggle('is-open'); sheet.setAttribute('aria-expanded', tag.classList.contains('is-open')); };
      sheet.addEventListener('click', toggle);
      sheet.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
      container.appendChild(tag);
      // Trait MANIC vertical devant les totaux des lignes concernées
      if (!single) {
        const total = first.querySelector('.standings-total');
        if (total) {
          const line = document.createElement('span');
          line.className = 'da-tag-line';
          line.setAttribute('aria-hidden', 'true');
          line.style.cssText = `top:${a.top + 6}px;left:${rel(total).left - 12}px;width:${z.bottom - a.top - 12}px`;
          container.appendChild(line);
        }
      }
      // La première étiquette sort un peu puis rentre, une fois, à sa première apparition
      if (k === 0 && !container.dataset.tagPeeked && 'IntersectionObserver' in window && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        const io = new IntersectionObserver(es => {
          if (!es.some(e => e.isIntersecting)) return;
          io.disconnect(); container.dataset.tagPeeked = '1'; tag.classList.add('is-peek');
        }, { threshold: 0.8 });
        io.observe(tag);
      }
    });
  };
  container._daTagDraw = draw;
  requestAnimationFrame(draw);
  if (!container.dataset.tagsResize) {
    container.dataset.tagsResize = '1';
    let t; addEventListener('resize', () => { clearTimeout(t); t = setTimeout(() => container._daTagDraw?.(), 200); });
  }
}

/**
 * DA : commentaires manuscrits sur les sorties du round (panneau déplié),
 * à partir du 3e round de la saison : la plus grosse sortie de l'année, de
 * la saison, ou la plus grosse de l'année pour son auteur. Présentation seule.
 */
function buildActivityNotes(roundActivities, seasonDates, endDate) {
  const notes = {};
  if (!document.documentElement.classList.contains('da-atelier') || !roundActivities?.length) return notes;
  if (getRoundInSeason(getRoundDates(currentRoundNumber).start) < 3) return notes;
  const year = cleanActivities(allActivities).filter(a => new Date(a.start_date) <= endDate);
  const elev = a => a.total_elevation_gain || 0;
  // la plus grosse d'une liste (à égalité, la plus ancienne)
  const top = list => list.reduce((b, a) => !b || elev(a) > elev(b) || (elev(a) === elev(b) && new Date(a.start_date) < new Date(b.start_date)) ? a : b, null);
  const yearTop = top(year);
  const seasonTop = top(year.filter(a => new Date(a.start_date) >= new Date(seasonDates.start)));
  const mine = new Map();
  for (const a of year) {
    const id = String(a.athlete_id);
    if (!mine.has(id)) mine.set(id, []);
    mine.get(id).push(a);
  }
  for (const a of roundActivities) {
    if (!elev(a)) continue;
    if (yearTop && a.id === yearTop.id) notes[a.id] = "plus grosse sortie de l'année";
    else if (seasonTop && a.id === seasonTop.id) notes[a.id] = 'plus grosse sortie de la saison';
    else {
      const own = mine.get(String(a.athlete_id || a.athlete?.id)) || [];
      if (own.length >= 10 && top(own)?.id === a.id) notes[a.id] = "sa plus grosse sortie de l'année";
    }
  }
  return notes;
}

/**
 * DA : quand une sortie des dernières 24 h fait changer le leader d'un
 * achievement (ceux qui reposent sur les activités), une étiquette sur la
 * ligne du joueur, dans le classement du round ou celui des éliminés.
 * Présentation seule.
 */
function placeAchievementTags() {
  const containers = ['rankingContainer', 'eliminatedChallengeContainer'].map(id => document.getElementById(id)).filter(Boolean);
  if (!containers.length) return;
  let changes = [];
  if (document.documentElement.classList.contains('da-atelier')) {
    try { changes = achievementLeaderChanges(cleanActivities(allActivities), getCurrentDate()); }
    catch (e) { console.warn('Achievements : calcul impossible', e); }
  }
  const byAthlete = new Map();
  for (const c of changes) {
    if (!byAthlete.has(c.athleteId)) byAthlete.set(c.athleteId, []);
    byAthlete.get(c.athleteId).push(c);
  }
  const spans = [...byAthlete].map(([id, list]) => {
    const p = getParticipantById(id);
    const who = (p?.name || '').split(' ')[0] || 'Un joueur';
    // « Bruno chipe Roi du D+ à Alice », « Bruno décroche Lève-tôt » (personne ne l'avait),
    // un seul nom (et son dessin), puis « et 3 autres » ; « à Alice » si tout vient d'elle
    const taken = list.filter(c => c.previousId), fresh = list.filter(c => !c.previousId);
    const main = taken[0] || fresh[0], more = list.length - 1;
    const prevs = new Set(taken.map(c => c.previousId));
    const from = taken.length && !fresh.length && prevs.size === 1
      ? ` à ${(getParticipantById([...prevs][0])?.name || '').split(' ')[0]}` : '';
    const tail = more ? ` et ${more} autre${more > 1 ? 's' : ''}` : '';
    const icon = picto('succes-' + main.ach.id, main.ach.emoji, main.ach.name);
    return { id, html: `<span class="da-tag__icons">${icon}</span><span>${who} ${taken.length ? 'chipe' : 'décroche'} <span class="da-key">${main.ach.name}</span>${tail}${from}</span>` };
  });
  for (const c of containers) {
    const here = spans.filter(sp => c.querySelector(`.ranking-row[data-participant-id="${sp.id}"]`));
    placeStandingsTags(c, here, { rowSelector: '.ranking-row', anyWidth: true, max: 3, label: "Nouveau leader d'un achievement", className: 'da-tag--ach' });
  }
}

/**
 * DA Atelier, grand écran : le dernier jour du round, une note à la main
 * au-dessus du classement des éliminés dit ce que la jauge collective leur
 * promet ce soir. Relit la jauge en direct (même calcul que la jauge
 * affichée), ne calcule aucun score.
 */
function elimGaugeNote() {
  if (getSeasonType(currentSeasonNumber)?.isTeamBased || !mechanicActive('gauge', currentSeasonNumber)) return '';
  const today = getCurrentDate();
  const { start, end } = getRoundDates(currentRoundNumber);
  if (today.toDateString() !== new Date(end).toDateString()) return '';
  const gauge = computeLiveElevationGauge(filterByPeriod(allActivities, start, today), seasonData?.active || []);
  if (!gauge?.objective) return '';
  const pct = Math.floor(gauge.ratio * 100);
  const text = gauge.ratio < 0.75
    ? `Jauge à ${pct} % : <span class="da-key">+2 pts</span> aux éliminés actifs si ça tient ce soir`
    : gauge.ratio < 1
      ? `Jauge à ${pct} % : <span class="da-key">+1 pt</span> aux éliminés actifs si elle reste sous 100 %`
      : `Jauge à ${pct} % : pas de points pour les éliminés ce round`;
  return `<span class="da-note da-note--elim-gauge da-only" aria-hidden="true">${text}</span>`;
}

function buildStandingsNotes(standings) {
  const notes = {};
  // Lignes concernées par chaque note (étiquettes sur téléphone)
  Object.defineProperty(notes, 'spans', { value: [], enumerable: false });
  if (currentSeasonNumber < 3 || standings.length < 4) return notes;
  const first = (e) => e.participant.name.split(' ')[0];
  const pts = (n) => `${n} pt${n > 1 ? 's' : ''}`;

  let best = null;
  for (let i = 0; i < standings.length - 1; i++) {
    for (const size of [3, 2]) {
      const g = standings.slice(i, i + size);
      if (g.length < size || !g[0].totalPoints) continue;
      const gap = g[0].totalPoints - g[size - 1].totalPoints;
      if (gap > 3) continue;
      if (!best || size > best.length) best = g;
      break;
    }
    if (best && best.length === 3) break;
  }
  if (best) {
    const gap = best[0].totalPoints - best[best.length - 1].totalPoints;
    const names = best.map(first);
    const who = names.length === 3 ? `${H.hv(names[0], { 0: '1' })}, ${names[1]} et ${H.hv(names[2], { 0: '1' })}` : `${H.hv(names[0], { 0: '1' })} et ${names[1]}`;
    notes[best[best.length - 1].rank] = gap === 0
      ? `${who} : <span class="da-key">à égalité</span>`
      : `${who} se tiennent en ${pts(gap)}`;
    notes.spans.push({
      from: best[0].rank, to: best[best.length - 1].rank,
      html: gap === 0 ? `${names.join(', ').replace(/, ([^,]*)$/, ' et $1')} : <span class="da-key">à égalité</span>`
        : `${names.join(', ').replace(/, ([^,]*)$/, ' et $1')} se tiennent en <span class="da-key">${pts(gap)}</span>`
    });
  }

  const before = standings
    .map(e => ({ e, old: e.totalPoints - (e.previousSeasonTotal || 0) - (e.currentSeasonTotal || 0) }))
    .sort((a, b) => b.old - a.old);
  let climb = null;
  before.forEach((x, i) => {
    const gained = (i + 1) - x.e.rank;
    if (gained >= 4 && (!climb || gained > climb.gained)) climb = { e: x.e, gained };
  });
  if (climb && !notes[climb.e.rank]) {
    notes[climb.e.rank] = `${first(climb.e)} : +${climb.gained} places en ${H.circle('deux saisons', 'circle-06')}`;
    notes.spans.push({ from: climb.e.rank, to: climb.e.rank, html: `${first(climb.e)} : <span class="da-key">+${climb.gained} places</span> en deux saisons` });
  }

  // Nouveau leader : le 1er n'était pas en tête avant la saison en cours
  const leader = standings[0];
  const prevLeader = standings
    .map(e => ({ e, old: e.totalPoints - (e.currentSeasonTotal || 0) }))
    .sort((a, b) => b.old - a.old)[0];
  if (leader?.currentSeasonTotal && prevLeader && prevLeader.e !== leader
      && prevLeader.old > leader.totalPoints - leader.currentSeasonTotal && !notes[leader.rank]) {
    notes[leader.rank] = `${first(leader)} ${H.circle('prend la tête', 'circle-06')}`;
    notes.spans.push({ from: leader.rank, to: leader.rank, html: `${first(leader)} <span class="da-key">prend la tête</span> cette saison` });
  }
  return notes;
}

// ============================================
// RENDU: SECTION ARSENAL (JOKERS & BONUS)
// ============================================

/**
 * Statut affiché d'un bonus éphémère (arsenal de la page d'accueil) :
 * - lancé ce round, effet pas encore appliqué : « En cours », effet en fin de round ;
 * - bonus de saison activé (duel, brouillard, second souffle, piège) : actif
 *   jusqu'à la fin de la saison ;
 * - pas encore utilisé : disponible ;
 * - effet déjà appliqué : utilisé (grisé).
 */
function bonusDisplayStatus(bonus, roundNumber) {
  if (bonus.status === 'available' || (!bonus.used_at && !bonus.activated_at)) {
    return { status: 'available', statusLabel: 'Disponible' };
  }
  if (bonus.used_in_round === roundNumber && !bonus.effect_applied) {
    return { status: 'active', statusLabel: '<span class="da-stat-key">En cours</span> · effet à la fin du round' };
  }
  if (bonus.status === 'active' && !bonus.used_in_round) {
    return { status: 'active', statusLabel: bonus.bonus_id === 'trap' ? `Piège posé${H.doodle('smiley-03')}` : `<span class="da-stat-key">Actif</span> jusqu'à la fin de la saison` };
  }
  return { status: 'used', statusLabel: `${picto('valide', '✓')} <span class="da-stat-key">Utilisé</span> ce round` };
}

async function renderArsenalSection(container, roundNumber) {
  const today = getCurrentDate();
  const currentRoundDates = getRoundDates(roundNumber);
  const previousRoundNumber = roundNumber - 1;

  // Calculer si on est dans la période "récap" (1 jour après fin du round précédent)
  let showPreviousRoundEffects = false;
  let previousRoundEffects = { jokers: [], bonuses: [] };

  if (previousRoundNumber >= 1) {
    const previousRoundDates = getRoundDates(previousRoundNumber);
    const daysSinceEnd = Math.floor((today - previousRoundDates.end) / (1000 * 60 * 60 * 24));

    // Afficher les effets du round précédent pendant 1 jour après sa fin
    if (daysSinceEnd >= 0 && daysSinceEnd <= 1) {
      showPreviousRoundEffects = true;

      // Récupérer les jokers du round précédent
      const prevJokers = getActiveJokersForRound(previousRoundNumber);
      previousRoundEffects.jokers = prevJokers.map(joker => {
        // Même bug fix que pour les jokers du round courant : `joker.athleteId`
        // n'existe pas en camelCase, l'objet a `athlete_id` ou `participantId`.
        const athleteId = joker.athleteId || joker.athlete_id || joker.participantId;
        const targetId  = joker.targetId  || joker.target_athlete_id;
        const athlete = getParticipantById(athleteId);
        const target = targetId ? getParticipantById(targetId) : null;
        return {
          ...joker,
          joker_id: joker.jokerId,
          athlete_name: athlete?.name || joker.athlete_name || joker.participantName || 'Joueur',
          target_athlete_name: target?.name || joker.target_athlete_name || null
        };
      });

      // Récupérer les bonus utilisés au round précédent
      previousRoundEffects.bonuses = getBonusesUsedInRound(previousRoundNumber, bonusesCache, seasonBonusesCache).map(b => {
        const bonusType = BONUS_TYPES?.[b.bonus_id];
        return {
          ...b,
          bonus_name: bonusType?.name || b.bonus_id,
          icon: bonusType?.icon || '🎁',
          description: getBonusHistoryDescription(b)
        };
      });
    }
  }

  // Récupérer les jokers actifs ce round
  const activeJokers = getActiveJokersForRound(roundNumber);

  // Calculer le ranking avec effets pour avoir les montants (voleur, sabotage, etc.)
  const roundDates = getRoundDates(roundNumber);
  const endDate = today < new Date(roundDates.end) ? today : roundDates.end;
  const roundActivities = filterByPeriod(allActivities, roundDates.start, endDate);
  const ranking = calculateRanking(roundActivities, seasonData?.active || []);
  const rankingWithEffects = applyJokerEffects(ranking, roundNumber, roundActivities);

  // Enrichir avec les noms des joueurs et les montants d'effets
  const enrichedJokers = activeJokers.map(joker => {
    // BUG fix: getActiveJokersForRound renvoie un objet avec les champs
    // `athlete_id` (snake_case, vient de jokers_usage.json via ...u) ET
    // `participantId` (rajouté), mais PAS `athleteId` (camelCase). Sans ce
    // fallback, athlete?.name devenait undefined et tous les jokers affichaient
    // "Joueur" comme nom (visible surtout sur le bouclier dans l'arsenal).
    const athleteId = joker.athleteId || joker.athlete_id || joker.participantId;
    const targetId  = joker.targetId  || joker.target_athlete_id;
    const athlete = getParticipantById(athleteId);
    const target = targetId ? getParticipantById(targetId) : null;

    // Récupérer les montants d'effets depuis le ranking calculé
    let effectAmount = 0;
    if (joker.jokerId === 'voleur' && targetId) {
      const targetEntry = rankingWithEffects.find(e => String(e.participant.id) === String(targetId));
      effectAmount = targetEntry?.jokerEffects?.bonuses?.stolen?.amount || 0;
    } else if (joker.jokerId === 'sabotage' && targetId) {
      const targetEntry = rankingWithEffects.find(e => String(e.participant.id) === String(targetId));
      effectAmount = targetEntry?.jokerEffects?.bonuses?.sabotaged?.amount || 0;
    } else if (joker.jokerId === 'multiplicateur') {
      const participantEntry = rankingWithEffects.find(e => String(e.participant.id) === String(athleteId));
      effectAmount = participantEntry?.jokerEffects?.bonuses?.multiplier?.amount || 0;
    }

    return {
      ...joker,
      joker_id: joker.jokerId,
      // Préférer le nom déjà calculé en amont (athlete_name ou participantName) à un fallback générique
      athlete_name: athlete?.name || joker.athlete_name || joker.participantName || 'Joueur',
      target_athlete_name: target?.name || joker.target_athlete_name || null,
      effectAmount
    };
  });

  // Récupérer les bonus éphémères ACTIFS (non utilisés ou utilisés ce round)
  // Exclure les bonus de saisons précédentes (leur elimination_round est dans une saison terminée)
  let bonuses = [];
  try {
    const res = await fetch('/api/bonuses/all');
    if (res.ok) {
      const allBonuses = await res.json();
      const currentSeasonStartRound = getSeasonStartRound(currentSeasonNumber);
      // Filtrer: garder uniquement les bonus de la saison courante, non utilisés OU utilisés ce round
      bonuses = allBonuses
        .filter(b => {
          // Exclure les bonus dont le round d'élimination est avant la saison courante
          if (b.elimination_round && b.elimination_round < currentSeasonStartRound) return false;
          return !b.used_in_round || b.used_in_round === roundNumber;
        })
        .map(b => {
          const athlete = getParticipantById(b.athlete_id);
          const target = b.target_athlete_id ? getParticipantById(b.target_athlete_id) : null;
          const bonusType = BONUS_TYPES?.[b.bonus_id];

          // Calculer les infos supplémentaires pour le hover
          const hoverInfo = calculateBonusHoverInfo(b, athlete, target, currentRoundNumber);

          return {
            ...b,
            athlete_name: athlete?.name || 'Joueur',
            target_athlete_name: target?.name || null,
            bonus_name: bonusType?.name || b.bonus_id,
            icon: bonusType?.icon || '🎁',
            ...bonusDisplayStatus(b, roundNumber),
            hoverInfo
          };
        });
    }
  } catch (e) {
    console.warn('Impossible de charger les bonus:', e);
  }

  // Récupérer les choix en attente
  try {
    const res = await fetch('/api/bonuses/active');
    if (res.ok) {
      const pendingData = await res.json();
      // Ajouter les joueurs qui doivent encore choisir
      if (pendingData.pendingChoices) {
        Object.entries(pendingData.pendingChoices).forEach(([playerId, choices]) => {
          const athlete = getParticipantById(playerId);
          if (!bonuses.some(b => String(b.athlete_id) === String(playerId))) {
            bonuses.push({
              athlete_id: playerId,
              athlete_name: athlete?.name || 'Joueur',
              icon: '🎁',
              status: 'pending'
            });
          }
        });
      }
    }
  } catch (e) {
    // Ignorer
  }

  // Récupérer les jokers programmés pour le prochain round
  const pendingJokers = getPendingJokersForNextRound(roundNumber);
  const enrichedPendingJokers = pendingJokers.map(joker => {
    // Même bug fix que pour activeJokers ci-dessus.
    const athleteId = joker.athleteId || joker.athlete_id || joker.participantId;
    const targetId  = joker.targetId  || joker.target_athlete_id;
    const athlete = getParticipantById(athleteId);
    const target = targetId ? getParticipantById(targetId) : null;
    return {
      ...joker,
      joker_id: joker.jokerId,
      athlete_name: athlete?.name || joker.athlete_name || joker.participantName || 'Joueur',
      target_athlete_name: target?.name || joker.target_athlete_name || null
    };
  });

  renderArsenal(container, {
    activeJokers: enrichedJokers,
    pendingJokers: enrichedPendingJokers,
    bonuses,
    currentRoundNumber: roundNumber,
    showPreviousRoundEffects,
    previousRoundEffects,
    previousRoundNumber
  });
}

/**
 * Calcule les informations supplémentaires pour le hover d'un bonus
 */
function calculateBonusHoverInfo(bonus, athlete, target, roundNumber) {
  const bonusId = bonus.bonus_id;
  if (!bonusId || bonus.status === 'pending') return null;

  const athleteId = bonus.athlete_id;
  const targetId = bonus.target_athlete_id;
  const effectRound = bonus.used_in_round || roundNumber;

  switch (bonusId) {
    case 'embuscade': {
      if (!targetId) return null;
      const targetActivities = getEligibleActivitiesForBonus(targetId, effectRound, allActivities);
      if (targetActivities.length === 0) return "Aucune activité éligible";
      const elevations = targetActivities.map(a => a.total_elevation_gain || 0);
      const minElev = Math.min(...elevations);
      const maxElev = Math.max(...elevations);
      return `Entre ${formatElevation(minElev, false)} et ${formatElevation(maxElev, false)} m D+ potentiellement volés`;
    }

    case 'ravitaillement': {
      // Calculer le D+ potentiel des activités de l'éliminé
      const athleteActivities = getEligibleActivitiesForBonus(athleteId, effectRound, allActivities);
      if (athleteActivities.length === 0) return "Aucune activité éligible";
      const elevations = athleteActivities.map(a => a.total_elevation_gain || 0);
      const minElev = Math.min(...elevations);
      const maxElev = Math.max(...elevations);
      const targetName = target?.name || 'la cible';
      return `Entre ${formatElevation(minElev, false)} et ${formatElevation(maxElev, false)} m D+ donnés à ${targetName}`;
    }

    case 'duel': {
      // Calculer l'avance/retard sur le co-éliminé
      const coEliminatedId = findCoEliminated(athleteId, bonus.elimination_round, frozenResultsCache);
      if (!coEliminatedId) return null;
      const coEliminated = getParticipantById(coEliminatedId);
      const athleteElev = getEliminatedElevationSince(athleteId, bonus.elimination_round, allActivities);
      const coElimElev = getEliminatedElevationSince(coEliminatedId, bonus.elimination_round, allActivities);
      const diff = athleteElev - coElimElev;
      if (diff > 0) {
        return `${formatElevation(diff, false)} m d'avance sur ${coEliminated?.name || 'son adversaire'}`;
      } else if (diff < 0) {
        return `${formatElevation(Math.abs(diff), false)} m de retard sur ${coEliminated?.name || 'son adversaire'}`;
      } else {
        return `Égalité avec ${coEliminated?.name || 'son adversaire'}`;
      }
    }

    case 'marquage': {
      // Pas d'info sur la cible pour ne pas influencer
      const athleteName = athlete?.name || 'Le joueur';
      return `${athleteName} a marqué un joueur actif. S'il est éliminé → +1 point`;
    }

    case 'trap': {
      // Si déjà déclenché, montrer le D+ gagné
      if (bonus.effect_result?.elevation_gained) {
        const victimName = bonus.effect_result.victim_name || 'un joueur';
        return `+${formatElevation(bonus.effect_result.elevation_gained, false)} m gagnés grâce à ${victimName}`;
      }
      return "Piège actif, en attente d'un éliminé...";
    }

    case 'second_souffle': {
      // Trouver le round d'élimination (depuis le bonus ou les données de saison)
      let elimRound = bonus.elimination_round;
      if (!elimRound && seasonData?.eliminated) {
        const elimEntry = seasonData.eliminated.find(e => String(e.id) === String(athleteId));
        if (elimEntry) {
          elimRound = getSeasonStartRound(elimEntry.eliminatedSeason, frozenResultsCache) + elimEntry.eliminatedRound - 1;
        }
      }
      if (!elimRound) return "Aucune donnée d'élimination";
      // Trouver l'activité la plus faible
      const activities = getEliminatedActivities(athleteId, elimRound, allActivities);
      if (activities.length === 0) return "Aucune activité depuis l'élimination";
      const minActivity = activities.reduce((min, a) =>
        (a.total_elevation_gain || 0) < (min.total_elevation_gain || 0) ? a : min
      );
      const minElev = minActivity.total_elevation_gain || 0;
      const activityName = minActivity.name || 'Activité';
      return `x2 sur "${activityName}" = +${formatElevation(minElev, false)} m bonus`;
    }

    case 'kamikaze': {
      // Calculer le D+ du round actuel pour les deux joueurs
      if (!targetId) return "Cible non définie";
      const roundDates = getRoundDates(effectRound);

      // D+ du round de l'éliminé (celui qui utilise le bonus)
      const athleteRoundElev = getRoundElevation(athleteId, roundDates, allActivities);
      const targetRoundElev = getRoundElevation(targetId, roundDates, allActivities);

      const athleteLoss = Math.round(athleteRoundElev * 0.25);
      const targetLoss = Math.round(targetRoundElev * 0.25);
      const targetName = target?.name || 'la cible';

      return `-${formatElevation(athleteLoss, false)} m pour toi, -${formatElevation(targetLoss, false)} m pour ${targetName}`;
    }

    case 'malediction': {
      // Calculer le D+ volé ce round et le cumul
      if (!targetId) return "Cible non définie";
      const roundDates = getRoundDates(effectRound);

      const targetRoundElev = getRoundElevation(targetId, roundDates, allActivities);
      const stolenThisRound = Math.round(targetRoundElev * 0.10);
      const targetName = target?.name || 'la cible';

      // Cumul total volé (si disponible dans effect_result)
      const totalStolen = bonus.effect_result?.total_stolen || 0;

      if (totalStolen > 0) {
        return `${formatElevation(stolenThisRound, false)} m volés ce round à ${targetName} (total: ${formatElevation(totalStolen, false)} m)`;
      }
      return `${formatElevation(stolenThisRound, false)} m seront volés à ${targetName} ce round`;
    }

    default:
      return null;
  }
}

// ============================================
// RENDU: HISTORIQUE
// ============================================

function renderHistorySection(container) {
  const completedSeasons = [];
  for (let s = 1; s < currentSeasonNumber; s++) {
    const summary = getSeasonSummary(allActivities, s, getCurrentDate());
    // Considérer une saison comme complète si :
    // - Le simulateur dit qu'elle est complète (mécanisme historique)
    // - OU un round figé de cette saison contient un joueur avec isWinner=true (patch)
    let hasExplicitWinner = null;
    if (frozenResultsCache?.rounds) {
      for (const roundKey in frozenResultsCache.rounds) {
        const r = frozenResultsCache.rounds[roundKey];
        if (r?.frozen && Number(r.seasonNumber) === s && Array.isArray(r.ranking)) {
          const winner = r.ranking.find(e => e.isWinner === true);
          if (winner) {
            hasExplicitWinner = { id: winner.id, name: winner.name };
            break;
          }
        }
      }
    }
    if (summary.isComplete || hasExplicitWinner) {
      // Si le simulateur n'a pas identifié la saison comme complète mais qu'un winner
      // explicite existe dans les données figées, on force isComplete et on utilise ce winner
      if (!summary.isComplete && hasExplicitWinner) {
        summary.winner = hasExplicitWinner;
        summary.isComplete = true;
      }
      completedSeasons.push(summary);
    }
  }

  container.innerHTML = `<div class="history-controls">
    <label>Saison : </label>
    <select id="seasonSelect" class="season-select">
      <option value="current">Saison ${currentSeasonNumber} (en cours)</option>
      ${completedSeasons.map(s => `<option value="${s.seasonNumber}">Saison ${s.seasonNumber} - ${s.winner?.name || teamSeasonWinnerLabel(s.seasonNumber) || 'N/A'}</option>`).join('')}
    </select>
  </div>
  <div id="historyContent"></div>`;

  const select = document.getElementById('seasonSelect');
  const content = document.getElementById('historyContent');

  const renderSeasonHistory = (seasonNum) => {
    if (seasonNum === 'current') {
      renderCurrentSeasonHistory(content);
    } else {
      const summary = getSeasonSummary(allActivities, parseInt(seasonNum), getCurrentDate());
      renderCompletedSeasonHistory(content, summary);
    }
  };

  select.addEventListener('change', (e) => renderSeasonHistory(e.target.value));
  renderSeasonHistory('current');
}

/**
 * Affiche l'historique de la saison en cours avec détails
 * Utilise les résultats figés (frozen_results) comme source de vérité
 */
function renderCurrentSeasonHistory(container) {
  // Fallback : si seasonData.eliminated est vide (cas saison team), lire les éliminés
  // depuis frozen_results.json
  let eliminatedList = seasonData?.eliminated || [];
  if (!eliminatedList.length && frozenResultsCache) {
    eliminatedList = getEliminatedFromFrozen(currentSeasonNumber, frozenResultsCache);
  }

  if (!eliminatedList.length && !seasonData?.roundResults?.length) {
    container.innerHTML = '<div class="history-item"><div class="history-title">Aucune élimination encore</div></div>';
    return;
  }

  // Bornes RÉELLES de la saison (corrigent les saisons raccourcies par handicap, etc.)
  const { startRound, roundsCount } = getRealSeasonBounds(currentSeasonNumber, frozenResultsCache);
  let html = '';

  // Parcourir les rounds terminés
  for (let r = 1; r <= roundsCount; r++) {
    const globalRound = startRound + r - 1;
    const roundDates = getRoundDates(globalRound);
    const today = getCurrentDate();

    // Round pas encore terminé ?
    if (today <= roundDates.end) continue;

    // Récupérer les éliminés de ce round (pour savoir s'il y en a)
    const roundEliminated = eliminatedList.filter(e => e.eliminatedRound === r);
    if (roundEliminated.length === 0) continue;

    // Essayer d'utiliser les données figées (source de vérité)
    const frozenRound = getFrozenRound(globalRound, frozenResultsCache);

    if (frozenRound && frozenRound.frozen) {
      // Utiliser les données figées
      html += renderFrozenRoundHistory(r, frozenRound);
    } else {
      // Fallback: recalculer (uniquement si pas de frozen results)
      html += renderCalculatedRoundHistory(r, globalRound, roundDates, roundEliminated);
    }
  }

  if (!html) {
    html = '<div class="history-item"><div class="history-title">Aucune élimination encore</div></div>';
  }

  container.innerHTML = html;
}

/**
 * Fallback: génère le HTML en recalculant (utilisé uniquement si frozen results non disponible)
 */
function renderCalculatedRoundHistory(roundInSeason, globalRound, roundDates, roundEliminated) {
  // Calculer le classement de ce round pour avoir les D+
  const roundActivities = filterByPeriod(allActivities, roundDates.start, roundDates.end);
  const activeAtRound = PARTICIPANTS.filter(p =>
    !seasonData.eliminated.some(e => e.eliminatedRound < roundInSeason && e.id === p.id)
  );
  const ranking = calculateRanking(roundActivities, activeAtRound);
  const rankingWithEffects = applyJokerEffects(ranking, globalRound, roundActivities);

  // Trouver le DERNIER non-éliminé (celui qui s'est maintenu de justesse)
  const nonEliminatedEntries = rankingWithEffects.filter(e =>
    !roundEliminated.some(elim => elim.id === e.participant.id)
  );
  const lastSurvivor = nonEliminatedEntries[nonEliminatedEntries.length - 1];
  const lastSurvivorElevation = lastSurvivor?.totalElevation || 0;

  // Construire la liste des éliminés avec leur écart par rapport au maintien
  const eliminatedDetails = roundEliminated.map(elim => {
    const elimEntry = rankingWithEffects.find(e => e.participant.id === elim.id);
    const elimElevation = elimEntry?.totalElevation || 0;
    const gap = lastSurvivorElevation - elimElevation;
    const isZeroElim = elimElevation === 0;
    return {
      name: elim.name,
      elevation: elimElevation,
      gap: gap,
      isZeroElim: isZeroElim
    };
  }).sort((a, b) => b.elevation - a.elevation);

  // Compter les éliminations à 0 D+
  const zeroElimCount = eliminatedDetails.filter(e => e.isZeroElim).length;

  // Récupérer les jokers actifs ce round
  const activeJokers = getActiveJokersForRound(globalRound);

  // Identifier le rescapé
  const rescapeIdx = rankingWithEffects.length - roundEliminated.length - 1;
  const isFinale = isFinaleRoundEffective(globalRound, rankingWithEffects.length);

  // Calculer les mainPoints pour les éliminés de ce round.
  // Dimensionner sur le roster de début de saison, pas sur PARTICIPANTS.length :
  // un athlète entré en cours de saison décalerait sinon les positions.
  const seasonRosterSize = getSeasonRosterSize(getSeasonNumber(getCurrentDate())) || PARTICIPANTS.length;
  const elimsBeforeThisRound = seasonData.eliminated.filter(e => e.eliminatedRound < roundInSeason).length;
  const activeAtRoundStart = seasonRosterSize - elimsBeforeThisRound;

  // Générer le HTML du classement pour le dropdown
  const rankingHtml = rankingWithEffects.map((entry, idx) => {
    const isEliminated = roundEliminated.some(e => e.id === entry.participant.id);
    const position = idx + 1;
    const isRescape = (idx === rescapeIdx) && !isFinale && roundEliminated.length > 0 && isRescapeActive(currentSeasonNumber);

    // Calculer les points pour les éliminés
    let mainPts = 0;
    if (isEliminated) {
      const sameRoundElims = roundEliminated;
      const elimIdx = sameRoundElims.findIndex(e => e.id === entry.participant.id);
      const elimPosition = activeAtRoundStart - elimIdx;
      mainPts = getMainChallengePoints(Math.max(1, Math.min(elimPosition, seasonRosterSize)), seasonRosterSize);
    } else if (isFinale && position <= (rulesActive() ? CHALLENGE_CONFIG.finalistsCount : 3)) {
      mainPts = getMainChallengePoints(position, seasonRosterSize);
    }
    mainPts *= getMainPointsMultiplier(currentSeasonNumber);

    let pointsBadges = '';
    if (mainPts > 0) {
      pointsBadges += `<span class="history-pts-badge" title="Points challenge principal">${mainPts} pts</span>`;
    }
    if (isRescape) {
      const rescapeInfo = getRescapeInfoForRound(globalRound, frozenResultsCache);
      if (rescapeInfo) {
        const streak = rescapeInfo.consecutive;
        const rescPts = rescapeInfo.points;
        if (streak === 1) {
          pointsBadges += `<span class="history-rescape-badge" title="1er jeton rescapé (pas de points encore)">rescapé</span>`;
        } else {
          pointsBadges += `<span class="history-rescape-badge has-points" title="Rescapé ×${streak} consécutif : +${rescPts} pts">rescapé ×${streak} (+${rescPts})</span>`;
        }
      } else {
        pointsBadges += `<span class="history-rescape-badge">rescapé</span>`;
      }
    }

    return `
      <div class="history-ranking-row ${isEliminated ? 'eliminated' : ''} ${isRescape ? 'rescape' : ''}">
        <span class="history-rank">${position}</span>
        <span class="history-name">${entry.participant.name}${historyJokerIcons(entry.participant.id, activeJokers)}</span>
        <span class="history-elevation">${formatElevation(entry.totalElevation, false)}</span>
        ${isEliminated ? '<span class="history-elim-badge">Éliminé</span>' : ''}
        ${pointsBadges}
      </div>
    `;
  }).join('');

  // Construire le HTML
  let html = `<div class="history-item" data-round="${globalRound}">
    <div class="history-round-header" onclick="toggleRoundDetails(${globalRound})">
      <div class="history-round">Round ${roundInSeason}</div>
      <span class="history-toggle-icon">▼</span>
    </div>
    <div class="history-eliminated">
      <span class="history-label">Éliminé(s) :</span>
      ${eliminatedDetails.map(e => {
        if (e.isZeroElim) {
          return `<span class="eliminated-name eliminated-zero">${e.name}</span> <span class="eliminated-gap">(0 D+ - inactif)</span>`;
        } else {
          return `<span class="eliminated-name">${e.name}</span> <span class="eliminated-gap">(à ${formatElevation(e.gap, false)} du maintien)</span>`;
        }
      }).join(', ')}
    </div>
    ${zeroElimCount > 0 ? `<div class="history-zero-warning">${zeroElimCount} joueur${zeroElimCount > 1 ? 's' : ''} éliminé${zeroElimCount > 1 ? 's' : ''} pour inactivité (0 D+)</div>` : ''}`;

  // Afficher les jokers utilisés
  if (activeJokers.length > 0) {
    const jokerDescriptions = activeJokers.map(joker => {
      const targetEntry = joker.targetId ? rankingWithEffects.find(e => e.participant.id === joker.targetId) : null;

      switch(joker.jokerId) {
        case 'sabotage':
          const sabotageAmount = targetEntry?.jokerEffects?.bonuses?.sabotaged?.amount || 0;
          return `${picto(joker.jokerId, joker.jokerIcon, joker.jokerName)} ${joker.participantName} a saboté ${joker.targetName} (-${formatElevation(sabotageAmount, false)})`;
        case 'voleur':
          const stolenAmount = targetEntry?.jokerEffects?.bonuses?.stolen?.amount || 0;
          return `${picto(joker.jokerId, joker.jokerIcon, joker.jokerName)} ${joker.participantName} a volé ${joker.targetName} (-${formatElevation(stolenAmount, false)})`;
        case 'multiplicateur':
          const bonusAmount = rankingWithEffects.find(e => e.participant.id === joker.participantId)?.jokerEffects?.bonuses?.multiplier?.amount || 0;
          return `${picto(joker.jokerId, joker.jokerIcon, joker.jokerName)} ${joker.participantName} a utilisé le multiplicateur (+${formatElevation(bonusAmount, false)})`;
        case 'bouclier':
          return `${picto(joker.jokerId, joker.jokerIcon, joker.jokerName)} ${joker.participantName} a utilisé le bouclier (protection)`;
        default:
          return `${picto(joker.jokerId, joker.jokerIcon, joker.jokerName)} ${joker.participantName} a utilisé ${joker.jokerName}`;
      }
    });

    html += `<div class="history-jokers">
      <span class="history-label">Jokers :</span> ${jokerDescriptions.join(' • ')}
    </div>`;
  }

  // Afficher les bonus éphémères utilisés ce round
  const bonusesUsed = getBonusesUsedInRound(globalRound, bonusesCache, seasonBonusesCache);
  if (bonusesUsed.length > 0) {
    const bonusDescriptions = bonusesUsed.map(bonus => getBonusHistoryDescription(bonus));

    html += `<div class="history-bonuses">
      <span class="history-label">Bonus éphémères :</span> ${bonusDescriptions.join(' • ')}
    </div>`;
  }

  // Note indiquant que ce sont des données recalculées
  html += `<div class="history-note" style="font-size: 0.75rem; color: var(--text-muted); margin-top: 8px; font-style: italic;">
    Données recalculées (round non figé)
  </div>`;

  // Ajouter le dropdown du classement (caché par défaut)
  html += `
    <div class="history-ranking-dropdown" id="ranking-${globalRound}" style="display: none;">
      <div class="history-ranking-title">Classement du round</div>
      <div class="history-ranking-list">
        ${rankingHtml}
      </div>
    </div>
  </div>`;

  return html;
}

/**
 * Génère le HTML pour le classement final du Challenge des Éliminés (saisons terminées)
 */
function renderCompletedEliminatedChallenge(summary) {
  // Utiliser eliminatedRanking qui est déjà calculé par getSeasonSummary
  if (!summary.eliminatedRanking?.length) return '';

  const seasonNumber = summary.seasonNumber;

  // Générer le HTML
  let html = `
    <div class="history-item history-eliminated-challenge">
      <div class="history-round-header" onclick="toggleRoundDetails('eliminated-s${seasonNumber}')">
        <div class="history-round">Challenge des Éliminés - Classement Final</div>
        <span class="history-toggle-icon">▼</span>
      </div>
      <div class="history-ranking-dropdown" id="ranking-eliminated-s${seasonNumber}" style="display: block;">
        <div class="history-ranking-list eliminated-challenge-list">
  `;

  summary.eliminatedRanking.forEach((entry, idx) => {
    const medal = medalPicto(idx + 1);
    const rankClass = idx < 3 ? 'top-three' : '';
    const name = entry.participant?.name || 'Inconnu';
    // Round d'élimination compté dans la saison (R1, R2…), pas en round global
    const seasonStart = getSeasonStartRound(seasonNumber, frozenResultsCache);
    const elimRound = !entry.eliminatedRound ? '?'
      : (entry.eliminatedRound >= seasonStart ? entry.eliminatedRound - seasonStart + 1 : entry.eliminatedRound);
    const elevation = entry.totalElevation || 0;
    const points = entry.points || 0;

    // Générer les descriptions de bonus pour ce joueur
    const bonusEffects = entry.bonusEffects || { gained: 0, lost: 0, details: [] };
    let bonusHtml = '';

    for (const detail of (bonusEffects.details || [])) {
      if (detail.amount === 0 && detail.type !== 'duel' && detail.type !== 'brouillard') continue;

      let desc = '';
      const fmtAmt = formatElevation(detail.amount, false);
      switch (detail.type) {
        case 'embuscade_gain':
          desc = `<span class="history-bonus-detail gained">${picto('embuscade', '🏹', 'Embuscade')} <span class="bonus-long">+${fmtAmt} m volés à ${detail.from}</span><span class="bonus-short">+embuscade : ${fmtAmt} m</span></span>`;
          break;
        case 'trap_gain':
          desc = `<span class="history-bonus-detail gained">${picto('trap', '🪤')} <span class="bonus-long">+${fmtAmt} m piégés sur ${detail.from}</span><span class="bonus-short">+piège : ${fmtAmt} m</span></span>`;
          break;
        case 'second_souffle':
          desc = `<span class="history-bonus-detail gained">${picto('second_souffle', '🔥', 'Second souffle')} <span class="bonus-long">+${fmtAmt} m (second souffle : x2 sur "${detail.activityName}")</span><span class="bonus-short">+second souffle : ${fmtAmt} m</span></span>`;
          break;
        case 'malediction_gain':
          desc = `<span class="history-bonus-detail gained">${picto('malediction', '🪬', 'Malédiction')} <span class="bonus-long">+${fmtAmt} m maudits à ${detail.from}</span><span class="bonus-short">+malédiction : ${fmtAmt} m</span></span>`;
          break;
        case 'marquage':
          desc = `<span class="history-bonus-detail lost">${picto('marquage', '🎯', 'Marquage')} <span class="bonus-long">-${fmtAmt} m (marqué par ${detail.by})</span><span class="bonus-short">-marquage : ${fmtAmt} m</span></span>`;
          break;
        case 'malediction_victim':
          desc = `<span class="history-bonus-detail lost">${picto('malediction', '🪬', 'Malédiction')} <span class="bonus-long">-${fmtAmt} m (maudit par ${detail.by})</span><span class="bonus-short">-malédiction : ${fmtAmt} m</span></span>`;
          break;
        case 'kamikaze_victim':
          desc = `<span class="history-bonus-detail lost">${picto('kamikaze', '💣', 'Kamikaze')} <span class="bonus-long">-${fmtAmt} m (kamikaze par ${detail.by})</span><span class="bonus-short">-kamikaze : ${fmtAmt} m</span></span>`;
          break;
        case 'kamikaze_self':
          desc = `<span class="history-bonus-detail lost">${picto('kamikaze', '💣', 'Kamikaze')} <span class="bonus-long">-${fmtAmt} m (kamikaze auto)</span><span class="bonus-short">-kamikaze : ${fmtAmt} m</span></span>`;
          break;
        case 'duel':
          desc = `<span class="history-bonus-detail info">${picto('duel', '⚔️', 'Duel')} <span class="bonus-long">Duel en cours</span><span class="bonus-short">Duel</span></span>`;
          break;
        case 'brouillard':
          desc = `<span class="history-bonus-detail info">${picto('brouillard', '🌫️', 'Brouillard')} <span class="bonus-long">Brouillard actif</span><span class="bonus-short">Brouillard</span></span>`;
          break;
      }
      if (desc) bonusHtml += desc;
    }

    html += `
      <div class="history-ranking-row eliminated-row ${rankClass}">
        <span class="history-rank">${medal || (idx + 1)}</span>
        <div class="history-name-block">
          <span class="history-name">${name}</span>
          <span class="history-elim-round">${H.elimRound(elimRound, elimRound + idx)}</span>
          ${bonusHtml ? `<div class="history-bonus-list">${bonusHtml}</div>` : ''}
        </div>
        <span class="history-elevation">${formatElevation(elevation, false)}</span>
        <span class="history-points ${points > 0 ? 'has-points' : ''}">${points > 0 ? `+${points} pts` : '-'}</span>
      </div>
    `;
  });

  html += `
        </div>
      </div>
    </div>
  `;

  return html;
}

/**
 * Affiche l'historique d'une saison terminée (avec tous les détails)
 * Utilise les résultats figés (frozen_results) comme source de vérité
 */
function renderCompletedSeasonHistory(container, summary) {
  const roundsPerSeason = getRoundsPerSeason();


  let html = `<div class="history-season-summary"><h3>${summary.winner?.name || !teamSeasonWinnerLabel(summary.seasonNumber) ? 'Champion' : 'Équipe championne'} : <span class="history-champion-name">${summary.winner?.name || teamSeasonWinnerLabel(summary.seasonNumber) || 'N/A'}</span></h3></div>`;

  summary.rounds.forEach(r => {
    const globalRound = r.globalRound;

    // Essayer de récupérer les données figées
    const frozenRound = getFrozenRound(globalRound, frozenResultsCache);

    if (frozenRound && frozenRound.frozen) {
      // Utiliser les données figées (source de vérité)
      html += renderFrozenRoundHistory(r.roundInSeason, frozenRound);
    } else {
      // Fallback: pas de données figées, affichage minimal
      if (!r.eliminated.length) {
        html += `<div class="history-item">
          <div class="history-round">Round ${r.roundInSeason}</div>
          <div class="history-title">Aucun éliminé</div>
        </div>`;
      } else {
        html += `<div class="history-item">
          <div class="history-round">Round ${r.roundInSeason}</div>
          <div class="history-eliminated">
            <span class="history-label">Éliminé(s) :</span> ${r.eliminated.join(', ')}
          </div>
          <div class="history-note" style="font-size: 0.8rem; color: var(--text-muted); margin-top: 8px;">
            Détails non disponibles (round non figé)
          </div>
        </div>`;
      }
    }
  });

  // Ajouter le classement final du Challenge des Éliminés
  if (summary.eliminatedRanking?.length > 0) {
    html += renderCompletedEliminatedChallenge(summary);
  }

  container.innerHTML = html;
}

/**
 * Génère le HTML pour un round à partir des données figées
 */
/**
 * Rendu de l'historique d'un round ÉQUIPE figé
 */
function renderFrozenTeamRoundHistory(roundInSeason, frozenRound) {
  const globalRound = frozenRound.roundNumber;
  const teams = frozenRound.teams || [];
  const eliminations = frozenRound.eliminations || [];
  const eliminatedIds = new Set(eliminations.map(e => e.id));
  // Lookup mainPoints depuis le ranking : team.members[*] ne contient pas mainPoints,
  // alors que ranking[*] oui (renseigné lors du figement).
  const ranking = frozenRound.ranking || [];
  const mainPointsByMember = {};
  for (const r of ranking) {
    if (r.id != null) mainPointsByMember[String(r.id)] = r.mainPoints || 0;
  }

  // Trouver l'équipe éliminée
  const eliminatedTeam = teams.find(t => t.members.some(m => eliminatedIds.has(m.id)));
  const eliminatedTeamLabel = eliminatedTeam?.animal
    ? `${animalIcon(eliminatedTeam.animal)} ${eliminatedTeam.animal.name}`
    : (eliminatedTeam?.color?.name || 'Dernière');

  // Construire le HTML du classement par équipe
  const sortedTeams = [...teams].sort((a, b) => b.totalElevation - a.totalElevation);

  const rankingHtml = sortedTeams.map((team, idx) => {
    const isElimTeam = team === eliminatedTeam || (eliminatedTeam && team.index === eliminatedTeam.index);
    const teamColor = team.color || TEAM_COLORS[idx % TEAM_COLORS.length];
    const animal = team.animal || null;
    const position = idx + 1;
    const teamLabel = animal
      ? `${animalIcon(animal)} ${animal.name}`
      : `Équipe ${teamColor.name}`;

    const membersHtml = team.members
      .sort((a, b) => (b.elevation || 0) - (a.elevation || 0))
      .map(m => {
        const isElim = eliminatedIds.has(m.id);
        // Récupère mainPoints depuis le ranking (pas depuis team.members qui ne l'a pas)
        const pts = mainPointsByMember[String(m.id)] || 0;
        const ptsHtml = pts > 0 ? ` <span class="history-pts-badge">${pts} pts</span>` : '';
        return `<div class="history-ranking-row ${isElim ? 'eliminated' : ''}" style="padding-left: 24px;">
          <span class="history-name">${m.name || '?'}</span>
          <span class="history-elevation">${formatElevation(m.elevation || 0, false)}</span>
          ${isElim ? '<span class="history-elim-badge">Éliminé</span>' : ''}${ptsHtml}
        </div>`;
      }).join('');

    return `<div class="history-team-block ${isElimTeam ? 'eliminated' : ''}" data-team="${teamColor.name?.toLowerCase() || ''}" style="border-left: 3px solid ${teamColor.border};">
      <div class="history-team-header">
        <span class="history-rank">#${position}</span>
        <span style="color: ${teamColor.border}; font-weight: 600;">${teamLabel}</span>
        <span class="history-elevation">${formatElevation(team.totalElevation || 0, false)}</span>
        ${isElimTeam ? '<span class="history-elim-badge">Éliminée</span>' : ''}
      </div>
      ${membersHtml}
    </div>`;
  }).join('');

  let html = `<div class="history-item" data-round="${globalRound}">
    <div class="history-round-header" onclick="toggleRoundDetails(${globalRound})">
      <div class="history-round">Round ${roundInSeason}</div>
      <span class="history-toggle-icon">▼</span>
    </div>
    <div class="history-eliminated">
      <span class="history-label">Équipe éliminée :</span>
      <span class="eliminated-name">${eliminatedTeamLabel}</span>
      <span class="eliminated-gap">(${eliminations.map(e => e.name).join(', ')})</span>
    </div>
    ${renderElevationGaugeHistory(frozenRound.elevationGauge)}
    <div class="history-ranking-dropdown" id="ranking-${globalRound}" style="display: none;">
      <div class="history-ranking-title">Classement des équipes</div>
      <div class="history-ranking-list">
        ${rankingHtml}
      </div>
    </div>
  </div>`;

  return html;
}

/**
 * Rendu de l'historique du round bonus "finale éliminés" en saison équipe.
 * Ce round ne fait que classer les équipes déjà éliminées lors des rounds précédents
 * (D+ cumulé depuis leur élimination) : 0 actif, 0 élimination, donc pas un round
 * d'élimination classique — nécessite un rendu dédié plutôt que le message générique
 * "Aucun éliminé" ou l'affichage d'un round d'élimination équipe normal.
 */
function renderFrozenTeamEliminatedChallengeHistory(roundInSeason, frozenRound) {
  const globalRound = frozenRound.roundNumber;
  const teams = [...(frozenRound.teams || [])].sort((a, b) => (b.totalElevation || 0) - (a.totalElevation || 0));

  const teamsHtml = teams.map((team, idx) => {
    const teamColor = team.color || TEAM_COLORS[idx % TEAM_COLORS.length];
    const animal = team.animal || null;
    const position = idx + 1;
    const teamLabel = animal
      ? `${animalIcon(animal)} ${animal.name}`
      : `Équipe ${teamColor.name}`;

    const membersHtml = [...(team.members || [])]
      .sort((a, b) => (b.elevation || 0) - (a.elevation || 0))
      .map(m => {
        const pts = m.teamElimPoints || 0;
        const ptsHtml = pts > 0 ? ` <span class="history-pts-badge">${pts} pts</span>` : '';
        return `<div class="history-ranking-row" style="padding-left: 24px;">
          <span class="history-name">${m.name || '?'}</span>
          <span class="history-elevation">${formatElevation(m.elevation || 0, false)}</span>
          ${ptsHtml}
        </div>`;
      }).join('');

    return `<div class="history-team-block" data-team="${teamColor.name?.toLowerCase() || ''}" style="border-left: 3px solid ${teamColor.border};">
      <div class="history-team-header">
        <span class="history-rank">#${position}</span>
        <span style="color: ${teamColor.border}; font-weight: 600;">${teamLabel}</span>
        <span class="history-elevation">${formatElevation(team.totalElevation || 0, false)}</span>
      </div>
      ${membersHtml}
    </div>`;
  }).join('');

  return `<div class="history-item" data-round="${globalRound}">
    <div class="history-round-header" onclick="toggleRoundDetails(${globalRound})">
      <div class="history-round">Round ${roundInSeason} — Classement des éliminés par équipe</div>
      <span class="history-toggle-icon">▼</span>
    </div>
    <div class="history-eliminated">
      <span class="history-label">Round bonus : classement final du challenge des éliminés (D+ cumulé depuis l'élimination de chaque équipe)</span>
    </div>
    <div class="history-ranking-dropdown" id="ranking-${globalRound}" style="display: none;">
      <div class="history-ranking-title">Classement des équipes éliminées</div>
      <div class="history-ranking-list">
        ${teamsHtml}
      </div>
    </div>
  </div>`;
}

function renderFrozenRoundHistory(roundInSeason, frozenRound) {
  const globalRound = frozenRound.roundNumber;

  // Round bonus "finale éliminés" (saison équipe) : classe les équipes DÉJÀ éliminées
  // selon leur D+ cumulé depuis leur élimination — 0 actif et 0 élimination ce round-là,
  // donc à ne pas confondre avec un round d'élimination normal (cf. renderFrozenTeamRoundHistory
  // ci-dessous qui suppose toujours une équipe éliminée CE round).
  const isTeamEliminatedChallengeRound = (frozenRound.teams?.length > 0) &&
    (frozenRound.activeParticipants?.length || 0) === 0 &&
    (frozenRound.eliminations?.length || 0) === 0;
  if (isTeamEliminatedChallengeRound) {
    return renderFrozenTeamEliminatedChallengeHistory(roundInSeason, frozenRound);
  }

  // Si c'est un round de saison équipe avec des données teams, afficher en mode équipe
  if (frozenRound.teams && frozenRound.teams.length > 0) {
    return renderFrozenTeamRoundHistory(roundInSeason, frozenRound);
  }

  // Extraire les données du frozen round
  const ranking = frozenRound.ranking || [];
  const eliminations = frozenRound.eliminations || [];
  const jokersUsed = frozenRound.jokersUsed || [];

  // Finale forcée par le configurateur admin (round_configs.json, type: 'finale')
  // avec 0 élimination : plusieurs finalistes se départagent sans qu'aucun ne soit
  // techniquement "éliminé" ce round-là. On affiche quand même le classement final,
  // au lieu du message générique "Aucun éliminé" qui masquait le résultat de la finale.
  const isFinaleNoElim = eliminations.length === 0 &&
    (frozenRound.isFinalePrincipale === true || frozenRound.configForcedFinale === true);

  if (eliminations.length === 0 && !isFinaleNoElim) {
    return `<div class="history-item">
      <div class="history-round">Round ${roundInSeason}</div>
      <div class="history-title">Aucun éliminé</div>
    </div>`;
  }

  // Trouver le dernier survivant (pour calculer l'écart)
  const eliminatedIds = new Set(eliminations.map(e => e.id));
  const survivors = ranking.filter(r => !eliminatedIds.has(r.id));
  const lastSurvivor = survivors[survivors.length - 1];
  const lastSurvivorElevation = lastSurvivor?.elevation || 0;

  // Construire les détails des éliminés
  const eliminatedDetails = eliminations.map(elim => {
    const gap = lastSurvivorElevation - (elim.elevation || 0);
    const isZeroElim = elim.zeroElimination || elim.elevation === 0;
    return {
      name: elim.name,
      elevation: elim.elevation || 0,
      gap: gap,
      isZeroElim: isZeroElim
    };
  }).sort((a, b) => b.elevation - a.elevation);

  // Compter les éliminations à 0 D+
  const zeroElimCount = eliminatedDetails.filter(e => e.isZeroElim).length;

  // Récupérer les bonus utilisés ce round pour calculer les effets
  const roundBonuses = getBonusesUsedInRound(globalRound, bonusesCache, seasonBonusesCache);

  // Identifier le rescapé = dernier survivant (dernier non-éliminé du classement)
  const survivorEntries = ranking.filter(e => !eliminatedIds.has(e.id));
  const rescapeEntry = survivorEntries.length > 0 ? survivorEntries[survivorEntries.length - 1] : null;
  const rescapeId = rescapeEntry ? String(rescapeEntry.id) : null;
  const isFinaleRound = frozenRound.roundInSeason === getRoundsPerSeason();
  const rescapeInfo = getRescapeInfoForRound(globalRound, frozenResultsCache);

  // Générer le HTML du classement pour le dropdown avec pilules bonus
  const rankingHtml = ranking.map((entry, idx) => {
    const isEliminated = eliminatedIds.has(entry.id);
    const position = idx + 1;
    const isRescape = (String(entry.id) === rescapeId) && !isFinaleRound && eliminations.length > 0;

    // Points gagnés par cet athlète dans ce round
    const mainPts = entry.mainPoints || 0;

    // Construire les badges de points
    let pointsBadges = '';
    if (mainPts > 0) {
      pointsBadges += `<span class="history-pts-badge" title="Points challenge principal">${mainPts} pts</span>`;
    }
    if (isRescape && rescapeInfo) {
      const streak = rescapeInfo.consecutive;
      const rescPts = rescapeInfo.points;
      if (streak === 1) {
        pointsBadges += `<span class="history-rescape-badge" title="1er jeton rescapé (pas de points encore)">rescapé</span>`;
      } else {
        pointsBadges += `<span class="history-rescape-badge has-points" title="Rescapé ×${streak} consécutif : +${rescPts} pts">rescapé ×${streak} (+${rescPts})</span>`;
      }
    } else if (isRescape) {
      pointsBadges += `<span class="history-rescape-badge">rescapé</span>`;
    }

    // Calculer les pilules de bonus éphémères pour ce joueur
    let bonusPills = '';
    for (const bonus of roundBonuses) {
      const result = bonus.effect_result;
      if (!result) continue;

      const entryId = String(entry.id);

      // Dans l'historique du challenge principal, on affiche les effets sur les ACTIFS

      // Embuscade - la victime (joueur actif) perd du D+
      if (bonus.bonus_id === 'embuscade' && String(bonus.target_athlete_id) === entryId) {
        const amount = result.stolenElevation || 0;
        if (amount > 0) {
          bonusPills += `<span class="bonus-tag ephemeral-stolen" title="Embuscade par ${bonus.athlete_name}">${picto('embuscade', '🏹', 'Embuscade')} -${formatElevation(amount, false)} m</span>`;
        }
      }

      // Ravitaillement - la cible (joueur actif) gagne du D+
      if (bonus.bonus_id === 'ravitaillement' && String(bonus.target_athlete_id) === entryId) {
        const amount = result.bonusElevation || 0;
        if (amount > 0) {
          bonusPills += `<span class="bonus-tag ephemeral-gained" title="Ravitaillement de ${bonus.athlete_name}">${picto('ravitaillement', '🍖', 'Ravitaillement')} +${formatElevation(amount, false)} m</span>`;
        }
      }

      // Note: marquage, malédiction, kamikaze sont entre éliminés, pas dans le challenge principal
    }

    return `
      <div class="history-ranking-row ${isEliminated ? 'eliminated' : ''} ${isRescape ? 'rescape' : ''}">
        <span class="history-rank">${position}</span>
        <span class="history-name">${entry.name}${historyJokerIcons(entry.id, jokersUsed)}</span>
        <span class="history-elevation">${formatElevation(entry.elevation || 0, false)}${bonusPills ? ` ${bonusPills}` : ''}</span>
        ${isEliminated ? '<span class="history-elim-badge">Éliminé</span>' : ''}
        ${pointsBadges}
      </div>
    `;
  }).join('');

  // Construire le HTML complet
  let html = `<div class="history-item" data-round="${globalRound}">
    <div class="history-round-header" onclick="toggleRoundDetails(${globalRound})">
      <div class="history-round">Round ${roundInSeason}${isFinaleNoElim ? ' — Finale' : ''}</div>
      <span class="history-toggle-icon">▼</span>
    </div>
    ${isFinaleNoElim ? `
    <div class="history-eliminated">
      <span class="history-label">Finale — classement final (plusieurs finalistes, aucune élimination ce round)</span>
    </div>` : `
    <div class="history-eliminated">
      <span class="history-label">Éliminé(s) :</span>
      ${eliminatedDetails.map(e => {
        if (e.isZeroElim) {
          return `<span class="eliminated-name eliminated-zero">${e.name}</span> <span class="eliminated-gap">(0 D+ - inactif)</span>`;
        } else {
          return `<span class="eliminated-name">${e.name}</span> <span class="eliminated-gap">(à ${formatElevation(e.gap, false)} du maintien)</span>`;
        }
      }).join(', ')}
    </div>`}
    ${zeroElimCount > 0 ? `<div class="history-zero-warning">${zeroElimCount} joueur${zeroElimCount > 1 ? 's' : ''} éliminé${zeroElimCount > 1 ? 's' : ''} pour inactivité</div>` : ''}
    ${renderElevationGaugeHistory(frozenRound.elevationGauge)}`;

  // Afficher les jokers utilisés
  if (jokersUsed.length > 0) {
    const jokerDescriptions = jokersUsed.map(joker => {
      const jokerType = JOKER_TYPES[joker.jokerId];
      const jokerIcon = picto(joker.jokerId, jokerType?.icon || '🃏', jokerType?.name);
      const participantName = joker.athleteName || joker.participantName || 'Inconnu';
      const targetName = joker.targetName || 'Inconnu';

      // Chercher les effets dans le ranking
      const targetEntry = ranking.find(e => e.id === joker.targetId);
      const participantEntry = ranking.find(e => e.id === joker.athleteId);

      switch(joker.jokerId) {
        case 'sabotage':
          const sabotageAmount = targetEntry?.sabotageReceived?.amount || 0;
          return `${jokerIcon} ${participantName} a saboté ${targetName} (-${formatElevation(sabotageAmount, false)})`;
        case 'voleur':
          const stolenAmount = targetEntry?.theftReceived?.amount || 0;
          return `${jokerIcon} ${participantName} a volé ${targetName} (-${formatElevation(stolenAmount, false)})`;
        case 'multiplicateur':
          const bonusAmount = participantEntry?.multiplierBonus || 0;
          return `${jokerIcon} ${participantName} a utilisé le multiplicateur (+${formatElevation(bonusAmount, false)})`;
        case 'bouclier':
          return `${jokerIcon} ${participantName} a utilisé le bouclier (protection)`;
        default:
          return `${jokerIcon} ${participantName} a utilisé un joker`;
      }
    });

    html += `<div class="history-jokers">
      <span class="history-label">Jokers :</span> ${jokerDescriptions.join(' • ')}
    </div>`;
  }

  // Afficher les bonus éphémères utilisés ce round
  const bonusesUsed = getBonusesUsedInRound(globalRound, bonusesCache, seasonBonusesCache);
  if (bonusesUsed.length > 0) {
    const bonusDescriptions = bonusesUsed.map(bonus => getBonusHistoryDescription(bonus));

    html += `<div class="history-bonuses">
      <span class="history-label">Bonus éphémères :</span> ${bonusDescriptions.join(' • ')}
    </div>`;
  }

  // Ajouter le dropdown du classement (caché par défaut)
  html += `
    <div class="history-ranking-dropdown" id="ranking-${globalRound}" style="display: none;">
      <div class="history-ranking-title">${isFinaleNoElim ? 'Classement final' : 'Classement du round'}</div>
      <div class="history-ranking-list">
        ${rankingHtml}
      </div>
    </div>
  </div>`;

  return html;
}

// ============================================
// GESTION DES ÉVÉNEMENTS JOKERS
// ============================================

// ============================================
// INITIALISATION
// ============================================

// État du polling
let lastActivitiesCount = 0;
let lastModified = null;
let frozenSignatureAtLoad = null; // cf. startAutoRefresh
let pollingInterval = null;

async function init() {

  const loadingScreen = document.getElementById('loadingScreen');

  try {
    // Charger les participants depuis l'API (mode 2026) ou utiliser la liste statique (mode démo)
    await loadParticipants();

    if (PARTICIPANTS.length === 0) {
      console.error('Aucun participant chargé !');
      if (loadingScreen) {
        loadingScreen.innerHTML = `
          <div class="loading-content">
            <div class="loading-title">Aucun participant</div>
            <div class="loading-text">Aucun participant inscrit pour le moment.<br>Inscrivez-vous sur la page d'inscription.</div>
            <a href="inscription.html" style="margin-top:20px;color:var(--accent-primary);text-decoration:none;padding:10px 20px;border:1px solid var(--accent-primary);border-radius:8px;">→ S'inscrire</a>
            <button onclick="location.reload()" style="margin-top:12px;background:transparent;border:1px solid rgba(255,255,255,0.3);color:white;padding:8px 16px;border-radius:6px;cursor:pointer;">↻ Réessayer</button>
          </div>
        `;
      }
      return;
    }


    // Charger les résultats figés AVANT tout calcul
    await loadFrozenResults();
    // Repère pour détecter un gel survenu pendant que la page reste ouverte
    fetch(`/api/activities-status/${CHALLENGE_CONFIG.leagueId}`, { cache: 'no-store' })
      .then(r => r.ok ? r.json() : null)
      .then(s => { if (s && frozenSignatureAtLoad === null) frozenSignatureAtLoad = s.frozenSignature; })
      .catch(() => {});
    await loadRoundConfigs();
    // Charger les règles spéciales manuelles
    await loadSpecialRulesOverrides();

    // Charger les bonus éphémères
    await loadBonuses();

    // Initialiser les jokers (AWAIT AJOUTÉ - important pour charger avant le calcul)
    await initializeJokersState();

    // Charger les données
    await loadActivities();

    // Initialiser le compteur pour le polling
    lastActivitiesCount = allActivities.length;

    // Premier rendu
    renderAll();

    // Polling automatique
    startAutoRefresh();


  } catch (error) {
    console.error('Erreur d\'initialisation:', error);
    if (loadingScreen) {
      loadingScreen.innerHTML = `
        <div class="loading-content">
          <div class="loading-title">Erreur de connexion</div>
          <div class="loading-text">Impossible de charger les données.<br>Vérifiez votre connexion internet.</div>
          <button onclick="location.reload()" style="margin-top:20px;background:var(--accent-primary);border:none;color:white;padding:12px 24px;border-radius:8px;cursor:pointer;font-weight:600;">↻ Réessayer</button>
        </div>
      `;
    }
  }
}

/**
 * Polling automatique pour détecter les nouvelles activités
 */
function startAutoRefresh() {
  const POLLING_INTERVAL = 180000; //3 min
  let checking = false;

  const checkForUpdates = async () => {
    if (checking) return;
    checking = true;
    try {
      const response = await fetch(`/api/activities-status/${CHALLENGE_CONFIG.leagueId}`, { cache: 'no-store' });
      if (!response.ok) return;

      const status = await response.json();

      // Gel / dégel depuis l'affichage, ou round terminé depuis : la page
      // entière est périmée (résultats figés, saison, équipes, classement).
      // On recharge tout plutôt que de rafistoler les caches un par un.
      // Typique : onglet ouvert la veille et rouvert le matin sur mobile.
      if (frozenSignatureAtLoad === null) frozenSignatureAtLoad = status.frozenSignature;
      const roundChanged = getGlobalRoundNumber(getCurrentDate()) !== currentRoundNumber;
      if (status.frozenSignature !== frozenSignatureAtLoad || roundChanged) {
        location.reload();
        return;
      }

      // Vérifier si les données ont changé
      if (status.count !== lastActivitiesCount || status.lastModified !== lastModified) {

        // Afficher une notification si nouvelle activité
        if (status.count > lastActivitiesCount && status.lastActivity) {
          updateTickerWithNewActivity(status.lastActivity);
        }

        // Mettre à jour les compteurs
        lastActivitiesCount = status.count;
        lastModified = status.lastModified;

        // Recharger les données et rafraîchir
        await loadActivities();
        renderAll();

      }
    } catch (error) {
      // Silencieux - on ne veut pas spammer la console
    } finally {
      checking = false;
    }
  };

  pollingInterval = setInterval(checkForUpdates, POLLING_INTERVAL);

  // Les minuteurs sont suspendus quand l'onglet est en arrière-plan (mobile) :
  // vérifier dès que la page redevient visible ou sort du cache de navigation.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkForUpdates();
  });
  window.addEventListener('pageshow', e => { if (e.persisted) checkForUpdates(); });
}

/**
 * Affiche le bandeau ticker des activités récentes (aujourd'hui + hier)
 * Desktop: en bas de page (fixed)
 * Mobile: dans la nav sticky
 */
function renderActivityTicker() {
  // Récupérer les activités des dernières 48h
  const now = getCurrentDate();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(0, 0, 0, 0);

  const recentActivities = allActivities
    .filter(a => {
      const actDate = new Date(a.start_date_local || a.start_date);
      return actDate >= yesterday;
    })
    .sort((a, b) => new Date(b.start_date_local || b.start_date) - new Date(a.start_date_local || a.start_date));

  // Ajouter les styles du ticker
  injectTickerStyles();

  // Générer le contenu du ticker
  let tickerContent = '';

  if (recentActivities.length === 0) {
    tickerContent = `
      <div class="ticker-track">
        <span class="ticker-item ticker-no-activity">Aucune activité dans les dernières 48h • En attente de nouvelles sorties...</span>
      </div>
    `;
  } else {
    // Générer les items du ticker
    const tickerItems = recentActivities.map(activity => {
      const date = new Date(activity.start_date_local || activity.start_date);
      const isToday = date.toDateString() === now.toDateString();
      const dateStr = isToday ? "Auj." : "Hier";
      const timeStr = date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
      const athleteName = activity.athlete_name || getParticipantById(activity.athlete_id)?.name || 'Inconnu';
      const sportIcon = getSportIcon(activity.sport_type || activity.type);
      const elevation = Math.round(activity.total_elevation_gain || 0);

      return `<span class="ticker-item">
        <span class="ticker-date">${dateStr} ${timeStr}</span>
        <span class="ticker-sep">•</span>
        <span class="ticker-athlete">${athleteName}</span>
        <span class="ticker-sep">•</span>
        <span class="ticker-activity">${truncateText(activity.name, 20)}</span>
        <span class="ticker-sep">•</span>
        <span class="ticker-sport">${sportIcon}</span>
        <span class="ticker-elev">+${elevation}m</span>
        <span class="ticker-div">│</span>
      </span>`;
    }).join('');

    // Tripler le contenu pour boucle infinie seamless
    const fullContent = tickerItems + tickerItems + tickerItems;
    tickerContent = `<div class="ticker-track">${fullContent}</div>`;
  }

  // Appliquer aux deux tickers (mobile et desktop)
  const tickerMobile = document.getElementById('activityTickerMobile');
  const tickerDesktop = document.getElementById('activityTickerDesktop');

  if (tickerMobile) tickerMobile.innerHTML = tickerContent;
  if (tickerDesktop) tickerDesktop.innerHTML = tickerContent;

  // Calculer la durée d'animation
  const itemCount = recentActivities.length;
  const duration = Math.max(30, itemCount * 8);

  // Appliquer la durée aux deux tracks
  [tickerMobile, tickerDesktop].forEach(ticker => {
    if (ticker) {
      const track = ticker.querySelector('.ticker-track');
      if (track) track.style.animationDuration = `${duration}s`;
    }
  });
}

/**
 * Tronque un texte à une longueur maximale
 */
function truncateText(text, maxLength) {
  if (!text) return '';
  return text.length > maxLength ? text.substring(0, maxLength) + '…' : text;
}

/**
 * Retourne le libellé court du type de sport
 */
function getSportIcon(sportType) {
  const icons = {
    'Run': 'Course',
    'TrailRun': 'Trail',
    'Hike': 'Rando',
    'Walk': 'Marche',
    'Ride': 'Vélo',
    'MountainBikeRide': 'VTT',
    'GravelRide': 'Gravel',
    'BackcountrySki': 'Ski rando',
    'NordicSki': 'Ski de fond',
    'Snowshoe': 'Raquettes'
  };
  return icons[sportType] || 'Activité';
}

/**
 * Injecte les styles CSS du ticker
 */
function injectTickerStyles() {
  if (document.getElementById('ticker-styles')) return;

  const style = document.createElement('style');
  style.id = 'ticker-styles';
  style.textContent = `
    @import url('https://fonts.googleapis.com/css2?family=VT323&display=swap');

    /* Base commune */
    .activity-ticker {
      width: 100%;
      height: 22px;
      background: #0a0a0a;
      overflow: hidden;
      font-family: 'VT323', 'Courier New', monospace;
      display: flex;
      align-items: center;
    }

    /* Desktop: fixed en bas de page */
    .activity-ticker-desktop {
      position: fixed;
      bottom: 0;
      left: 0;
      right: 0;
      z-index: 9999;
      border-top: 1px solid #f97316;
    }

    /* Mobile: dans la nav, caché par défaut sur desktop */
    .activity-ticker-mobile {
      border-bottom: 1px solid #f97316;
      display: none;
    }

    /* Responsive: inverser l'affichage sur mobile */
    @media (max-width: 768px) {
      .activity-ticker-desktop {
        display: none;
      }

      .activity-ticker-mobile {
        display: flex;
        height: 20px;
      }
    }

    /* Padding body pour ne pas cacher le contenu par le ticker desktop */
    @media (min-width: 769px) {
      body {
        padding-bottom: 24px;
      }
    }

    .ticker-track {
      display: inline-flex;
      align-items: center;
      height: 100%;
      white-space: nowrap;
      animation: ticker-scroll 60s linear infinite;
      transform: translateX(-25%);
      line-height: 22px;
    }

    @keyframes ticker-scroll {
      0% {
        transform: translateX(-25%);
      }
      100% {
        transform: translateX(-58.33%);
      }
    }

    .ticker-track:hover {
      animation-play-state: paused;
    }

    .ticker-item {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 14px;
      letter-spacing: 0.3px;
      line-height: 1;
    }

    .ticker-date {
      color: #f97316;
      font-weight: bold;
    }

    .ticker-sep {
      color: #555;
      margin: 0 2px;
    }

    .ticker-athlete {
      color: #22d3ee;
      font-weight: bold;
    }

    .ticker-activity {
      color: #d4d4d4;
    }

    .ticker-sport {
      font-size: 11px;
      line-height: 1;
    }

    .ticker-elev {
      color: #10b981;
      font-weight: bold;
    }

    .ticker-div {
      color: #333;
      margin: 0 10px;
      font-size: 14px;
    }

    .ticker-no-activity {
      color: #666;
      padding: 0 20px;
      font-size: 13px;
    }

    /* Mobile adjustments */
    @media (max-width: 768px) {
      .ticker-track {
        line-height: 20px;
      }

      .ticker-item {
        font-size: 12px;
        gap: 3px;
      }

      .ticker-div {
        margin: 0 6px;
      }

      .ticker-sport {
        font-size: 10px;
      }
    }
  `;
  document.head.appendChild(style);
}

/**
 * Met à jour le ticker quand de nouvelles activités arrivent
 */
function updateTickerWithNewActivity(activity) {
  // Simplement re-render le ticker complet
  renderActivityTicker();
}

// ============================================
// ÉVÉNEMENTS DOM
// ============================================

onDomReady(() => {
  init();

  document.getElementById('loginBtn')?.addEventListener('click', () => {
    window.location.href = 'login.html';
  });

  // ============================================
  // TOGGLE Classement Principal / Éliminé
  // ============================================
  // Au refresh, on revient au tableau Principal par défaut (pas de persistance).
  setupRankingToggle();
});

function setupRankingToggle() {
  const buttons = document.querySelectorAll('.ranking-toggle-btn');
  if (buttons.length === 0) return;

  buttons.forEach(btn => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.target;
      if (!targetId) return;

      // Mettre à jour l'état actif des boutons
      buttons.forEach(b => {
        const isActive = b === btn;
        b.classList.toggle('active', isActive);
        b.setAttribute('aria-selected', isActive ? 'true' : 'false');
      });

      // Afficher/masquer les containers
      const principalContainer = document.getElementById('rankingContainer');
      const eliminatedContainer = document.getElementById('eliminatedChallengeContainer');
      if (principalContainer && eliminatedContainer) {
        const showPrincipal = targetId === 'rankingContainer';
        principalContainer.classList.toggle('ranking-container-hidden', !showPrincipal);
        eliminatedContainer.classList.toggle('ranking-container-hidden', showPrincipal);
      }
    });
  });
}

// ============================================
// BOUTON RÉCAP SAISON PRÉCÉDENTE (achievements)
// ============================================
// Visible uniquement dans les 36 premières heures du R1 de la saison suivante,
// quand la saison précédente est figée dans eliminatedChallengeRankings.
// Au clic : toggle le panneau d'achievements (rempli par renderSeasonRecap).
async function checkAndShowRecapButton() {
  const wrapper = document.getElementById('recapWrapper');
  const btn = document.getElementById('recapToggleBtn');
  const panel = document.getElementById('recapPanel');
  const label = document.getElementById('recapToggleLabel');
  if (!wrapper || !btn || !panel) return;

  try {
    // Récupérer l'état frozen actuel
    const frozen = frozenResultsCache || {};
    const elimRankings = frozen.eliminatedChallengeRankings || {};
    const frozenSeasons = Object.keys(elimRankings)
      .map(Number)
      .filter(n => !isNaN(n))
      .sort((a, b) => b - a);
    if (frozenSeasons.length === 0) return;

    const lastFrozenSeason = frozenSeasons[0];
    const currentSeason = lastFrozenSeason + 1;

    // Trouver la date de début du R1 de la saison courante
    const firstRoundOfCurrent = findFirstRoundOfSeason(currentSeason, frozen);
    if (!firstRoundOfCurrent) return;
    const r1Start = new Date(firstRoundOfCurrent.dates?.start || firstRoundOfCurrent.startDate);
    if (isNaN(r1Start.getTime())) return;

    // Fenêtre de 48h après le début du R1
    const now = getCurrentDate ? getCurrentDate() : new Date();
    const cutoff = new Date(r1Start.getTime() + 48 * 60 * 60 * 1000);
    if (now > cutoff || now < r1Start) return; // hors fenêtre

    // Afficher le bouton
    if (label) label.textContent = `Récap saison ${lastFrozenSeason}`;
    wrapper.style.display = '';

    // Gestion du toggle (idempotent : safe si rappelé)
    if (!btn.dataset.recapBound) {
      btn.addEventListener('click', () => {
        const isOpen = panel.style.display !== 'none';
        panel.style.display = isOpen ? 'none' : 'block';
        btn.setAttribute('aria-expanded', isOpen ? 'false' : 'true');
        btn.querySelector('.recap-toggle-chevron').textContent = isOpen ? '▼' : '▲';
        // Premier affichage : rendre le contenu
        if (!isOpen && !panel.dataset.rendered) {
          renderSeasonRecap(panel, lastFrozenSeason, frozen);
          panel.dataset.rendered = '1';
        }
      });
      btn.dataset.recapBound = '1';
    }
  } catch (e) {
    console.warn('Erreur checkAndShowRecapButton:', e);
  }
}

/**
 * Trouve le premier round (chronologiquement) d'une saison donnée.
 * Pour la saison "courante" (non encore figée), on ne le trouve PAS dans
 * frozen.rounds, donc on calcule à partir du dernier round figé de la
 * saison précédente.
 */
function findFirstRoundOfSeason(seasonNumber, frozen) {
  const rounds = frozen?.rounds || {};
  // 1. Chercher dans les rounds figés un round.seasonNumber === seasonNumber
  for (const [k, r] of Object.entries(rounds)) {
    if (Number(r?.seasonNumber) === Number(seasonNumber) && r.roundInSeason === 1) {
      return r;
    }
  }
  // 2. Sinon : calculer depuis le dernier round de la saison précédente
  const prevSeasonRounds = Object.values(rounds)
    .filter(r => Number(r?.seasonNumber) === seasonNumber - 1)
    .sort((a, b) => (b.roundNumber || 0) - (a.roundNumber || 0));
  if (prevSeasonRounds.length === 0) return null;
  const lastPrevEnd = new Date(prevSeasonRounds[0].dates?.end);
  if (isNaN(lastPrevEnd.getTime())) return null;
  // Le R1 de la saison N+1 commence à end + 1ms (en pratique le lendemain à 00h00)
  return {
    dates: { start: new Date(lastPrevEnd.getTime() + 1).toISOString() }
  };
}

/**
 * Rend le contenu du panneau d'achievements pour une saison figée.
 * Affiche : podium finale + ranking éliminés + 5 achievements (top D+,
 * top usage jokers, top ciblé, surperformance, sous-performance).
 *
 * @param {HTMLElement} panel - Container du panneau
 * @param {number} seasonNumber - Saison figée à récapituler
 * @param {Object} frozen - Cache complet de frozen_results.json
 */
function renderSeasonRecap(panel, seasonNumber, frozen) {
  const recap = computeSeasonRecap(seasonNumber, frozen);
  if (!recap) {
    panel.innerHTML = `<div class="recap-empty">Données indisponibles pour la saison ${seasonNumber}.</div>`;
    return;
  }

  // Saison team : podium et classement éliminés présentés par équipe
  const isTeam = recap.seasonType === 'team';

  panel.innerHTML = `
    <div class="recap-grid">
      <!-- Podium finale principale -->
      ${isTeam ? renderTeamFinalePodium(recap.finaleTeams) : renderIndividualFinalePodium(recap.finalePodium)}

      <!-- Classement éliminés (span 2 rows sur desktop) -->
      ${isTeam ? renderTeamEliminatedRanking(recap.eliminatedTeams) : renderIndividualEliminatedRanking(recap.eliminatedRanking)}

      <!-- D+ ligue saison -->
      ${renderLeagueStatsCard(recap.leagueStats, recap.seasonNumber)}

      <!-- Round le plus chaud -->
      ${renderHottestRoundCard(recap.hottestByElev, recap.hottestByActs)}

      <!-- Plus grosse activité solo -->
      ${renderBiggestActivityCard(recap.biggestActivity)}

      <!-- Total points -->
      ${renderAchievementCard('', 'Total points saison', recap.topTotalPoints, '', 'pts')}

      <!-- Top D+ saison -->
      ${renderAchievementCard('', 'Top D+ saison', recap.topElevation, 'm')}

      <!-- Efficacité D+/pts -->
      ${renderEfficiencyCard(recap.topEfficiency, recap.flopEfficiency)}

      <!-- Sport le plus pratiqué -->
      ${renderTopSportsCard(recap.topSports)}

      <!-- Top usage jokers/bonus -->
      ${renderAchievementCard(picto('jokers', '🃏'), 'Top usage jokers/bonus', recap.topJokerUsage, '', 'fois')}

      <!-- Top ciblé -->
      ${renderAchievementCard(picto('cible', '🎯'), 'Plus ciblé par jokers/bonus', recap.topTargeted, '', 'fois')}

      <!-- Surperformance -->
      ${renderAchievementCard('', 'Plus grosse surperformance', recap.topSurperf, '', 'pl.', true)}

      <!-- Sous-performance -->
      ${renderAchievementCard('', 'Plus grosse sous-performance', recap.topSousperf, '', 'pl.', true)}
    </div>
  `;
  // DA : chaque case nommée d'après son titre (recap-card--plus-grosse-activite…)
  panel.querySelectorAll('.recap-card').forEach(card => {
    const title = card.querySelector('.recap-card-title')?.textContent || '';
    const slug = title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (slug) card.classList.add('recap-card--' + slug);
  });
}

/** Podium finale en mode individuel (saisons standard) */
function renderIndividualFinalePodium(podium) {
  return `
    <div class="recap-card recap-card-finale">
      <h3 class="recap-card-title">Podium finale principale</h3>
      <ol class="recap-podium">
        ${podium.map((p, i) => `
          <li class="recap-podium-row ${i === 0 ? 'gold' : i === 1 ? 'silver' : 'bronze'}">
            <span class="recap-medal">${medalPicto(i + 1)}</span>
            <span class="recap-podium-name">${p.name}</span>
            <span class="recap-podium-value">${formatElevation(p.elevation, false)} m • ${p.mainPoints} pts</span>
          </li>
        `).join('')}
      </ol>
    </div>
  `;
}

/** Podium finale en mode team (saison 4+) : équipe gagnante vs équipe vaincue */
function renderTeamFinalePodium(finaleTeams) {
  if (!finaleTeams || finaleTeams.length === 0) {
    return `<div class="recap-card recap-card-finale">
      <h3 class="recap-card-title">Podium finale principale</h3>
      <div class="recap-empty">Aucune équipe finaliste</div>
    </div>`;
  }
  return `
    <div class="recap-card recap-card-finale">
      <h3 class="recap-card-title">Finale principale (équipes)</h3>
      <div class="recap-team-finale">
        ${finaleTeams.map((t, i) => `
          <div class="recap-team-block ${i === 0 ? 'winner' : 'loser'}" data-team="${t.color?.name?.toLowerCase() || ''}" style="border-left-color:${t.color?.border || '#fbbf24'};">
            <div class="recap-team-header">
              <span class="recap-team-medal">${i === 0 ? `${medalPicto(1)} Vainqueur` : `${picto('duel', '⚔️')} Finaliste vaincu`}</span>
              <span class="recap-team-name">${animalIcon(t.animal)} ${t.animal?.name || t.color?.name || 'Équipe'}</span>
              <span class="recap-team-elev">${formatElevation(t.totalElevation || 0, false)} m</span>
            </div>
            <ol class="recap-team-members">
              ${(t.members || []).map(m => `
                <li>
                  <span class="recap-team-member-name">${m.name}</span>
                  <span class="recap-team-member-value">${formatElevation(m.elevation || 0, false)} m • ${m.mainPoints || 0} pts</span>
                </li>
              `).join('')}
            </ol>
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

/** Classement éliminés individuel (saisons standard) */
function renderIndividualEliminatedRanking(ranking) {
  return `
    <div class="recap-card recap-card-eliminated">
      <h3 class="recap-card-title">Challenge éliminés</h3>
      <ol class="recap-list">
        ${ranking.map((e, i) => `
          <li class="recap-list-row">
            <span class="recap-pos">#${i + 1}</span>
            <span class="recap-name">${e.name}</span>
            <span class="recap-value">${formatElevation(e.totalElevation, false)} m • ${e.points} pts</span>
          </li>
        `).join('')}
      </ol>
    </div>
  `;
}

/** Classement éliminés par équipes (saison team) */
function renderTeamEliminatedRanking(teams) {
  if (!teams || teams.length === 0) {
    return `<div class="recap-card">
      <h3 class="recap-card-title">Challenge éliminés (équipes)</h3>
      <div class="recap-empty">Aucune équipe éliminée</div>
    </div>`;
  }
  return `
    <div class="recap-card">
      <h3 class="recap-card-title">Challenge éliminés (équipes)</h3>
      <ol class="recap-team-list">
        ${teams.map((t, i) => `
          <li class="recap-team-row" data-team="${t.color?.name?.toLowerCase() || ''}" style="border-left-color:${t.color?.border || '#888'};">
            <div class="recap-team-row-header">
              <span class="recap-pos">#${i + 1}</span>
              <span class="recap-team-name-inline">${animalIcon(t.animal)} ${t.animal?.name || t.color?.name || 'Équipe'}</span>
              <span class="recap-value">${formatElevation(t.totalElevation || 0, false)} m</span>
            </div>
            <div class="recap-team-row-members">
              ${(t.members || []).map(m =>
                `<span class="recap-team-member-pill">${m.name} <em>${formatElevation(m.elevation || 0, false)}m</em> · ${m.points || 0} pts</span>`
              ).join('')}
            </div>
          </li>
        `).join('')}
      </ol>
    </div>
  `;
}

/**
 * Carte d'achievement : top 1 visible par défaut, hover = top 5 en dropdown.
 */
function renderAchievementCard(icon, title, leaderboard, unitBefore = '', unitAfter = '', isPosition = false) {
  if (!leaderboard || leaderboard.length === 0) {
    return `<div class="recap-card">
      <h3 class="recap-card-title">${icon ? icon + ' ' : ''}${title}</h3>
      <div class="recap-empty">Aucune donnée</div>
    </div>`;
  }

  const formatVal = (v) => {
    if (isPosition) return (v > 0 ? '+' : '') + v + ' ' + unitAfter;
    if (unitBefore === 'm') return formatElevation(v, false) + ' m';
    return v + (unitAfter ? ' ' + unitAfter : '');
  };

  const top1 = leaderboard[0];
  const top5 = leaderboard.slice(0, 5);

  return `
    <div class="recap-card recap-achievement" tabindex="0">
      <h3 class="recap-card-title">${icon ? icon + ' ' : ''}${title}</h3>
      <div class="recap-top1">
        <span class="recap-top1-name">${top1.name}</span>
        <span class="recap-top1-value">${formatVal(top1.value)}</span>
      </div>
      <div class="recap-top5">
        <div class="recap-top5-title">Top 5</div>
        <ol class="recap-top5-list">
          ${top5.map((e, i) => `
            <li>
              <span class="recap-top5-pos">${i + 1}.</span>
              <span class="recap-top5-name">${e.name}</span>
              <span class="recap-top5-value">${formatVal(e.value)}</span>
            </li>
          `).join('')}
        </ol>
      </div>
    </div>
  `;
}

/**
 * Calcule tous les achievements d'une saison à partir des données figées.
 * Retourne null si impossible (saison non figée, données manquantes).
 */
/** Carte "D+ ligue saison" : total absolu + par jour + comparaison saison N-1 */
function renderLeagueStatsCard(stats, seasonNumber) {
  if (!stats) return '';
  const cmp = stats.comparison;
  const deltaIcon = cmp ? (cmp.deltaTotal > 0 ? picto('hausse', '📈') : cmp.deltaTotal < 0 ? picto('baisse', '📉') : picto('stable', '➡️')) : '';
  return `
    <div class="recap-card">
      <h3 class="recap-card-title">D+ ligue saison</h3>
      <div class="recap-league-stats">
        <div class="recap-league-row">
          <span class="recap-league-label">Total</span>
          <span class="recap-league-value">${formatElevation(stats.total, false)} m</span>
        </div>
        <div class="recap-league-row">
          <span class="recap-league-label">Par jour (${stats.daysInSeason} j)</span>
          <span class="recap-league-value">${formatElevation(stats.perDay, false)} m/j</span>
        </div>
        ${cmp ? `
          <div class="recap-league-comparison">
            <div class="recap-league-cmp-title">vs Saison ${cmp.previousSeason}</div>
            <div class="recap-league-row">
              <span class="recap-league-label">${deltaIcon} Total</span>
              <span class="recap-league-value ${cmp.deltaTotal >= 0 ? 'positive' : 'negative'}">
                ${cmp.deltaTotal >= 0 ? '+' : ''}${formatElevation(cmp.deltaTotal, false)} m (${cmp.deltaTotalPercent >= 0 ? '+' : ''}${cmp.deltaTotalPercent}%)
              </span>
            </div>
            <div class="recap-league-row">
              <span class="recap-league-label">Par jour</span>
              <span class="recap-league-value ${cmp.deltaPerDay >= 0 ? 'positive' : 'negative'}">
                ${cmp.deltaPerDay >= 0 ? '+' : ''}${formatElevation(cmp.deltaPerDay, false)} m/j (${cmp.deltaPerDayPercent >= 0 ? '+' : ''}${cmp.deltaPerDayPercent}%)
              </span>
            </div>
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

/** Carte "Round le plus chaud" (par D+ et par activités) */
function renderHottestRoundCard(byElev, byActs) {
  if (!byElev && !byActs) return '';
  return `
    <div class="recap-card">
      <h3 class="recap-card-title">${picto('succes-best24h', '🔥')} Round le plus chaud</h3>
      <div class="recap-hottest">
        ${byElev ? `
          <div class="recap-hottest-row">
            <div class="recap-hottest-label">Plus de D+</div>
            <div class="recap-hottest-value">Round ${byElev.roundInSeason || byElev.roundNumber}</div>
            <div class="recap-hottest-detail">${formatElevation(byElev.totalElevation, false)} m</div>
          </div>
        ` : ''}
        ${byActs && byActs.roundNumber !== byElev?.roundNumber ? `
          <div class="recap-hottest-row">
            <div class="recap-hottest-label">Plus d'activités</div>
            <div class="recap-hottest-value">Round ${byActs.roundInSeason || byActs.roundNumber}</div>
            <div class="recap-hottest-detail">${byActs.totalActivities} activités</div>
          </div>
        ` : byActs ? `
          <div class="recap-hottest-row">
            <div class="recap-hottest-label">Activités</div>
            <div class="recap-hottest-detail">${byActs.totalActivities} activités</div>
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

/** Carte "Plus grosse activité solo" */
function renderBiggestActivityCard(act) {
  if (!act) {
    return `<div class="recap-card">
      <h3 class="recap-card-title">Plus grosse activité</h3>
      <div class="recap-empty">Aucune donnée</div>
    </div>`;
  }
  const date = new Date(act.date);
  const dateStr = isNaN(date.getTime()) ? '' : date.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short' });
  return `
    <div class="recap-card">
      <h3 class="recap-card-title">Plus grosse activité</h3>
      <div class="recap-biggest-act">
        <div class="recap-biggest-elev"><span class="da-key">${formatElevation(act.elevation, false)} m</span></div>
        <div class="recap-biggest-name">${act.name}</div>
        <div class="recap-biggest-meta">${act.athleteName} • ${dateStr}</div>
      </div>
    </div>
  `;
}

/** Carte "Sport le plus pratiqué" */
function renderTopSportsCard(sports) {
  if (!sports || sports.length === 0) {
    return `<div class="recap-card">
      <h3 class="recap-card-title">Sport préféré</h3>
      <div class="recap-empty">Aucune donnée</div>
    </div>`;
  }
  const total = sports.reduce((s, x) => s + x.value, 0);
  // Mapping des noms anglais → français + emoji
  const sportLabels = {
    Ride: 'Vélo route',
    MountainBikeRide: 'VTT',
    GravelRide: 'Gravel',
    EBikeRide: 'E-Bike',
    EMountainBikeRide: 'E-VTT',
    VirtualRide: 'Home trainer',
    Run: 'Course',
    TrailRun: 'Trail',
    Hike: 'Rando',
    Walk: 'Marche',
    BackcountrySki: 'Ski rando',
    NordicSki: 'Ski nordique',
    Snowshoe: 'Raquettes'
  };
  return `
    <div class="recap-card">
      <h3 class="recap-card-title">Sport le plus pratiqué</h3>
      <ol class="recap-sport-list">
        ${sports.slice(0, 5).map(s => {
          const pct = total > 0 ? Math.round(s.value / total * 100) : 0;
          return `<li class="recap-sport-row">
            <span class="recap-sport-name">${sportLabels[s.name] || s.name}</span>
            <span class="recap-sport-value">${s.value} (${pct}%)</span>
          </li>`;
        }).join('')}
      </ol>
    </div>
  `;
}

/** Carte "Efficacité D+/pts" : top 3 (les efficaces) + flop 3 (les bosseurs) */
function renderEfficiencyCard(top3, flop3) {
  if ((!top3 || top3.length === 0) && (!flop3 || flop3.length === 0)) {
    return `<div class="recap-card">
      <h3 class="recap-card-title">Efficacité D+/pts</h3>
      <div class="recap-empty">Aucune donnée</div>
    </div>`;
  }
  return `
    <div class="recap-card">
      <h3 class="recap-card-title">Efficacité D+/pts</h3>
      <div class="recap-efficiency">
        ${top3.length > 0 ? `
          <div class="recap-eff-group">
            <div class="recap-eff-title">${picto('succes-efficient', '🎯')} Plus efficaces (peu de D+ / pt)</div>
            <ol class="recap-eff-list">
              ${top3.map((e, i) => `
                <li><span>${i+1}. ${e.name}</span>
                  <span class="recap-eff-value">${formatElevation(e.value, false)} m/pt</span>
                </li>
              `).join('')}
            </ol>
          </div>
        ` : ''}
        ${flop3.length > 0 ? `
          <div class="recap-eff-group">
            <div class="recap-eff-title">Travailleurs (gros D+ / peu de pts)</div>
            <ol class="recap-eff-list">
              ${flop3.map((e, i) => `
                <li><span>${i+1}. ${e.name}</span>
                  <span class="recap-eff-value">${formatElevation(e.value, false)} m/pt</span>
                </li>
              `).join('')}
            </ol>
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

/** D+ réel d'une entrée de classement figé : avant jokers et bonus. */
function realElevation(entry) {
  return entry.originalElevation ?? entry.elevation ?? 0;
}
/** D+ réel du principal sur un round figé (somme de son classement). */
function roundRealElevation(round) {
  return (round.ranking || []).reduce((t, e) => t + realElevation(e), 0);
}

function computeSeasonRecap(seasonNumber, frozen) {
  const elimSeason = frozen?.eliminatedChallengeRankings?.[String(seasonNumber)];
  if (!elimSeason) return null;

  const rounds = frozen.rounds || {};
  const seasonRounds = Object.entries(rounds)
    .filter(([k, r]) => Number(r?.seasonNumber) === Number(seasonNumber))
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([k, r]) => ({ roundNumber: Number(k), ...r }));

  if (seasonRounds.length === 0) return null;

  // Détecter si saison team (= au moins un round avec seasonType: 'team')
  const isTeamSeason = seasonRounds.some(r => r.seasonType === 'team' || r.isTeamSeasonRound);

  // ===== Pour saison TEAM : podium = round finale principale (isFinalePrincipale) =====
  // Pour saison STANDARD : podium = top 3 du dernier round
  let finalePodium = [];
  let finaleTeams = [];
  let eliminatedRanking = [];
  let eliminatedTeams = [];

  if (isTeamSeason) {
    const finalePrincipaleRound = seasonRounds.find(r => r.isFinalePrincipale === true);
    if (finalePrincipaleRound?.teams) {
      // Trier les 2 équipes par totalElevation décroissant
      finaleTeams = [...finalePrincipaleRound.teams]
        .sort((a, b) => (b.totalElevation || 0) - (a.totalElevation || 0))
        .map(t => ({
          color: t.color,
          animal: t.animal,
          totalElevation: t.totalElevation || 0,
          members: (t.members || []).map(m => {
            // Récupérer mainPoints depuis le ranking du round
            const rankingEntry = (finalePrincipaleRound.ranking || []).find(r => String(r.id) === String(m.id));
            return {
              id: m.id,
              name: m.name,
              elevation: m.elevation || 0,
              mainPoints: rankingEntry?.mainPoints || 0
            };
          })
        }));
    }
    // Pour le challenge éliminés team : on présente par équipes
    eliminatedTeams = (elimSeason.teams || [])
      .sort((a, b) => (b.totalElevation || 0) - (a.totalElevation || 0))
      .map(t => ({
        color: t.color,
        animal: t.animal,
        totalElevation: t.totalElevation || 0,
        members: (t.members || []).map(m => {
          // Récupérer les points depuis le ranking individuel
          const entry = (elimSeason.ranking || []).find(r => String(r.id) === String(m.id));
          return {
            id: m.id,
            name: m.name,
            elevation: m.elevation || 0,
            points: entry?.points || 0
          };
        })
      }));
  } else {
    // ===== STANDARD : podium top 3 du dernier round =====
    const finalRound = seasonRounds[seasonRounds.length - 1];
    finalePodium = (finalRound.ranking || [])
      .slice(0, 3)
      .map(r => ({
        id: r.id,
        name: r.name,
        elevation: r.elevation || 0,
        mainPoints: r.mainPoints || 0,
        isWinner: r.isWinner === true
      }));

    // === Fix bug "vainqueur 0 pts" ===
    // Si la finale s'est jouée mais qu'aucun joueur n'a `isWinner: true`,
    // on détecte le vainqueur : c'est le seul survivant non-éliminé du
    // dernier round. Il reçoit les 24 pts de la 1re place du barème principal.
    const hasExplicitWinner = finalePodium.some(p => p.isWinner);
    if (!hasExplicitWinner) {
      const nonEliminated = (finalRound.ranking || []).filter(r => r.eliminatedPosition == null);
      if (nonEliminated.length === 1) {
        // 1 seul survivant : c'est le vainqueur. Lui attribuer 24 pts.
        const winnerId = String(nonEliminated[0].id);
        const winnerEntry = finalePodium.find(p => String(p.id) === winnerId);
        if (winnerEntry) {
          winnerEntry.mainPoints = getMainChallengePoints(1);
          winnerEntry.isWinner = true;
        }
      }
    }

    // Classement éliminés : tous ceux avec des points > 0
    eliminatedRanking = (elimSeason.ranking || [])
      .filter(r => (r.points || 0) > 0)
      .map(r => ({
        id: r.id || r.participant?.id,
        name: r.name || r.participant?.name,
        totalElevation: r.totalElevation || 0,
        points: r.points || 0
      }));
  }

  // ===== 3. TOP D+ SAISON =====
  // D+ RÉEL : originalElevation (avant jokers et bonus ; `elevation` est le D+
  // compté, où une sortie volée compte chez chaque voleur). Somme du
  // principal et du challenge éliminés (rawElevation, sans bonus).
  const elevByAthlete = {};
  for (const r of seasonRounds) {
    for (const entry of (r.ranking || [])) {
      const id = String(entry.id);
      if (!elevByAthlete[id]) elevByAthlete[id] = { id, name: entry.name, value: 0 };
      elevByAthlete[id].value += realElevation(entry);
    }
  }
  for (const entry of (elimSeason.ranking || [])) {
    const id = String(entry.id || entry.participant?.id);
    const name = entry.name || entry.participant?.name;
    if (!elevByAthlete[id]) elevByAthlete[id] = { id, name, value: 0 };
    elevByAthlete[id].value += (entry.rawElevation ?? entry.totalElevation ?? 0);
  }
  const topElevation = Object.values(elevByAthlete)
    .map(e => ({ ...e, value: Math.round(e.value) }))
    .sort((a, b) => b.value - a.value);

  // ===== 4. TOP USAGE JOKERS + BONUS =====
  const usageByAthlete = {};
  const incrUsage = (athleteId, athleteName) => {
    const id = String(athleteId);
    if (!usageByAthlete[id]) usageByAthlete[id] = { id, name: athleteName, value: 0 };
    usageByAthlete[id].value++;
  };
  // Les rounds figés gardent les jokers en snake_case (athlete_id) ; les
  // anciennes archives en camelCase (athleteId) : on lit les deux.
  const jokerAthlete = j => j.athlete_id || j.athleteId;
  const jokerTarget = j => j.target_athlete_id || j.targetId;
  // Un bonus compté dans un round ne doit pas l'être deux fois avec les
  // bonus de saison : on le repère par son joueur, son type et son round.
  const bonusKey = b => [b.athlete_id, b.bonus_id, b.used_in_round || b.round_number || ''].join('|');
  const countedBonuses = new Set();
  for (const r of seasonRounds) {
    for (const j of (r.jokersUsed || [])) {
      if (jokerAthlete(j)) incrUsage(jokerAthlete(j), j.athlete_name || j.athleteName);
    }
    for (const b of (r.bonusesUsed || [])) {
      if (b.athlete_id) { incrUsage(b.athlete_id, b.athlete_name); countedBonuses.add(bonusKey(b)); }
    }
  }
  // Bonus de saison (archivés dans seasonBonuses) pas déjà vus dans un round
  const seasonBonuses = frozen.seasonBonuses?.[String(seasonNumber)] || [];
  for (const b of seasonBonuses) {
    if (countedBonuses.has(bonusKey(b))) continue;
    if (b.athlete_id) incrUsage(b.athlete_id, b.athlete_name);
  }
  const topJokerUsage = Object.values(usageByAthlete).sort((a, b) => b.value - a.value);

  // ===== 5. TOP CIBLÉ =====
  const targetedByAthlete = {};
  const incrTarget = (targetId, targetName) => {
    if (!targetId) return;
    const id = String(targetId);
    if (!targetedByAthlete[id]) targetedByAthlete[id] = { id, name: targetName, value: 0 };
    targetedByAthlete[id].value++;
  };
  for (const r of seasonRounds) {
    for (const j of (r.jokersUsed || [])) {
      if (jokerTarget(j)) incrTarget(jokerTarget(j), j.target_athlete_name || j.targetName);
    }
    for (const b of (r.bonusesUsed || [])) {
      if (b.target_athlete_id) incrTarget(b.target_athlete_id, b.target_athlete_name);
    }
  }
  for (const b of seasonBonuses) {
    if (countedBonuses.has(bonusKey(b))) continue;
    if (b.target_athlete_id) incrTarget(b.target_athlete_id, b.target_athlete_name);
  }
  const topTargeted = Object.values(targetedByAthlete).sort((a, b) => b.value - a.value);

  // ===== 6. SUR/SOUS-PERFORMANCE =====
  // Comparer 2 classements :
  //   A. Classement général AVANT la saison (= yearlyStandings au moment où la saison N-1 s'est terminée)
  //   B. Classement des points reçus PENDANT la saison (= main + eliminated)
  //
  // Score = positionAvantSaison - positionPointsSaison.
  //   Positif → surperf (parti bas, fini haut)
  //   Négatif → sous-perf
  const perf = computePerformanceLeaderboard(seasonNumber, frozen, seasonRounds);
  const topSurperf = perf.filter(p => p.value > 0).sort((a, b) => b.value - a.value);
  const topSousperf = perf.filter(p => p.value < 0).sort((a, b) => a.value - b.value);

  // ===== 7. TOTAL POINTS SAISON (principal + éliminé + rescapé + jauge + marquage/duel réussis) =====
  const totalPointsByAthlete = computeSeasonPointsByAthlete(seasonNumber, frozen);
  const topTotalPoints = Object.values(totalPointsByAthlete).sort((a, b) => b.value - a.value);

  // ===== 8. RATIO D+/PTS =====
  // Top 3 = meilleur ratio points par D+ (efficaces, peu de D+ pour beaucoup de pts)
  // Flop 3 = pire ratio (gros bosseurs sans récompense)
  // Pour éviter division par 0 : on n'inclut que les athlètes avec >= 100m ET >= 1 pt
  const ratioList = [];
  for (const elev of topElevation) {
    const pts = totalPointsByAthlete[elev.id]?.value || 0;
    if (elev.value < 100) continue; // exclure ceux qui n'ont presque rien fait
    const ratio = elev.value / Math.max(pts, 0.5); // m par pt
    ratioList.push({
      id: elev.id,
      name: elev.name,
      value: Math.round(ratio),
      elevation: elev.value,
      points: pts
    });
  }
  // Top efficacité = ratio le PLUS BAS (peu de m par pt = efficace)
  const topEfficiency = [...ratioList].sort((a, b) => a.value - b.value).slice(0, 3);
  // Flop = ratio le PLUS HAUT (beaucoup de m pour peu de pts)
  const flopEfficiency = [...ratioList].sort((a, b) => b.value - a.value).slice(0, 3);

  // ===== 9. D+ LIGUE SAISON (absolu + normalisé par jour) =====
  // D+ réel du principal (classement de chaque round) : pas stats.totalElevation,
  // qui compte les sorties volées plusieurs fois et, après la finale, le D+ des
  // éliminés déjà compté dans leur challenge.
  let totalLeagueElev = 0;
  for (const r of seasonRounds) {
    totalLeagueElev += roundRealElevation(r);
  }
  // Ajouter les D+ challenge éliminés (rawElevation = sans bonus, pour éviter double-comptage)
  let totalEliminatedElev = 0;
  for (const entry of (elimSeason.ranking || [])) {
    totalEliminatedElev += entry.rawElevation || 0;
  }
  const leagueTotal = totalLeagueElev + totalEliminatedElev;
  // Nombre de jours de la saison
  const firstRound = seasonRounds[0];
  const lastRound = seasonRounds[seasonRounds.length - 1];
  let daysInSeason = 0;
  if (firstRound?.dates?.start && lastRound?.dates?.end) {
    const startMs = new Date(firstRound.dates.start).getTime();
    const endMs = new Date(lastRound.dates.end).getTime();
    daysInSeason = Math.max(1, Math.round((endMs - startMs) / 86400000));
  } else {
    daysInSeason = seasonRounds.length * 5;
  }
  const leagueDPerDay = Math.round(leagueTotal / daysInSeason);

  // Comparaison saison précédente
  let leagueComparison = null;
  if (seasonNumber > 1) {
    const prevSeasonRounds = Object.values(frozen.rounds || {}).filter(r => r.seasonNumber === seasonNumber - 1);
    if (prevSeasonRounds.length > 0) {
      let prevTotal = 0;
      for (const r of prevSeasonRounds) prevTotal += roundRealElevation(r);
      const prevElim = frozen.eliminatedChallengeRankings?.[String(seasonNumber - 1)];
      if (prevElim) {
        for (const e of (prevElim.ranking || [])) prevTotal += e.rawElevation || 0;
      }
      const prevFirst = prevSeasonRounds[0];
      const prevLast = prevSeasonRounds[prevSeasonRounds.length - 1];
      let prevDays = prevSeasonRounds.length * 5;
      if (prevFirst?.dates?.start && prevLast?.dates?.end) {
        prevDays = Math.max(1, Math.round((new Date(prevLast.dates.end).getTime() - new Date(prevFirst.dates.start).getTime()) / 86400000));
      }
      const prevPerDay = Math.round(prevTotal / prevDays);
      leagueComparison = {
        previousSeason: seasonNumber - 1,
        previousTotal: Math.round(prevTotal),
        previousPerDay: prevPerDay,
        deltaTotal: Math.round(leagueTotal - prevTotal),
        deltaPerDay: leagueDPerDay - prevPerDay,
        deltaTotalPercent: prevTotal > 0 ? Math.round((leagueTotal - prevTotal) / prevTotal * 100) : 0,
        deltaPerDayPercent: prevPerDay > 0 ? Math.round((leagueDPerDay - prevPerDay) / prevPerDay * 100) : 0
      };
    }
  }
  const leagueStats = {
    total: Math.round(leagueTotal),
    perDay: leagueDPerDay,
    daysInSeason,
    comparison: leagueComparison
  };

  // ===== 10. ROUND LE PLUS CHAUD (= plus de D+ ou plus d'activités) =====
  const roundsHeat = seasonRounds.map(r => ({
    roundNumber: r.roundNumber,
    roundInSeason: r.roundInSeason,
    totalElevation: roundRealElevation(r),
    totalActivities: r.stats?.totalActivities || 0
  }));
  // D+ : rounds du principal seulement (après la finale, plus de classement)
  const hottestByElev = [...roundsHeat].filter(r => r.totalElevation > 0).sort((a, b) => b.totalElevation - a.totalElevation)[0];
  const hottestByActs = [...roundsHeat].sort((a, b) => b.totalActivities - a.totalActivities)[0];

  // ===== 11. SPORT LE PLUS PRATIQUÉ + 12. PLUS GROSSE ACTIVITÉ SOLO =====
  // Nécessite l'accès à allActivities. Filtrer celles qui sont dans la fenêtre saison.
  const sportCounts = {};
  let biggestActivity = null;
  if (firstRound?.dates?.start && lastRound?.dates?.end && Array.isArray(allActivities)) {
    const startMs = new Date(firstRound.dates.start).getTime();
    const endMs = new Date(lastRound.dates.end).getTime();
    for (const a of allActivities) {
      const ts = new Date(a.start_date).getTime();
      if (isNaN(ts) || ts < startMs || ts > endMs) continue;
      if (a.excluded) continue;
      const sport = a.sport_type || a.type || 'Other';
      sportCounts[sport] = (sportCounts[sport] || 0) + 1;
      // Plus grosse activité
      const elev = a.total_elevation_gain || 0;
      if (!biggestActivity || elev > biggestActivity.elevation) {
        biggestActivity = {
          name: a.name || 'Activité',
          athleteName: a.athlete?.firstname ? `${a.athlete.firstname} ${a.athlete.lastname || ''}`.trim() : (a.athlete_name || 'Inconnu'),
          elevation: Math.round(elev),
          sport,
          date: a.start_date
        };
      }
    }
  }
  const topSports = Object.entries(sportCounts)
    .map(([sport, count]) => ({ name: sport, value: count }))
    .sort((a, b) => b.value - a.value);

  return {
    seasonType: isTeamSeason ? 'team' : 'standard',
    seasonNumber,
    finalePodium,
    finaleTeams,
    eliminatedRanking,
    eliminatedTeams,
    topElevation,
    topJokerUsage,
    topTargeted,
    topSurperf,
    topSousperf,
    // Nouveaux insights
    topTotalPoints,
    topEfficiency,
    flopEfficiency,
    leagueStats,
    hottestByElev,
    hottestByActs,
    topSports,
    biggestActivity
  };
}

/**
 * Points gagnés PENDANT une saison, par athlète : principal (vainqueur inclus,
 * dont les mainPoints ne sont plus stockés dans le round figé), challenge des
 * éliminés, rescapé, jauge collective, marquage et duel réussis.
 * @returns {Object} id -> { id, name, value }
 */
function computeSeasonPointsByAthlete(seasonNumber, frozen) {
  const seasonRounds = Object.values(frozen?.rounds || {})
    .filter(r => r?.frozen && Number(r.seasonNumber) === Number(seasonNumber));
  const elimSeason = frozen?.eliminatedChallengeRankings?.[String(seasonNumber)] || {};

  const totalPointsByAthlete = {};
  const addPts = (id, name, n) => {
    if (!id || !n) return;
    const k = String(id);
    if (!totalPointsByAthlete[k]) totalPointsByAthlete[k] = { id: k, name, value: 0 };
    totalPointsByAthlete[k].value += n;
  };
  // Points principal
  for (const r of seasonRounds) {
    for (const entry of (r.ranking || [])) {
      addPts(entry.id, entry.name, entry.mainPoints || 0);
    }
    // Si winner détecté côté frontend (24 pts vainqueur), corriger
    if (r.ranking?.length) {
      const nonElim = r.ranking.filter(x => x.eliminatedPosition == null);
      if (nonElim.length === 1) {
        const w = nonElim[0];
        // Compléter jusqu'aux points du vainqueur sans double-compter
        const adjust = getMainChallengePoints(1) * getMainPointsMultiplier(seasonNumber) - (w.mainPoints || 0);
        if (adjust > 0) addPts(w.id, w.name, adjust);
      }
    }
  }
  // Points éliminés
  for (const entry of (elimSeason.ranking || [])) {
    addPts(entry.id || entry.participant?.id, entry.name || entry.participant?.name, entry.points || 0);
  }
  // Points rescapé et jauge collective : même calcul que le classement général
  // (rescapeInfo.points n'est pas toujours renseigné dans les rounds figés)
  const rescapeData = calculateRescapePointsForSeason(seasonNumber, frozen);
  const gaugeData = calculateGaugePointsForSeason(seasonNumber, frozen);
  for (const [id, info] of Object.entries(rescapeData)) {
    addPts(id, getParticipantById(id)?.name || id, info.totalPoints);
  }
  for (const [id, pts] of Object.entries(gaugeData)) {
    addPts(id, getParticipantById(id)?.name || id, pts);
  }
  // Bonus éphémères réussis (marquage, duel) : même calcul que le classement général
  const bonusData = calculateBonusPointsForSeason(seasonNumber, frozen, bonusesCache);
  for (const [id, pts] of Object.entries(bonusData)) {
    addPts(id, getParticipantById(id)?.name || id, pts);
  }
  return totalPointsByAthlete;
}

/**
 * Rangs « compétition » : à points égaux, même rang (1, 2, 2, 4…).
 */
function competitionRanks(entries) {
  const sorted = [...entries].sort((a, b) => b.value - a.value);
  const ranks = {};
  sorted.forEach((e, i) => {
    ranks[e.id] = i > 0 && e.value === sorted[i - 1].value ? ranks[sorted[i - 1].id] : i + 1;
  });
  return ranks;
}

/**
 * Classement des performances de la saison, parmi ses participants :
 * - positionBefore = rang au classement général AVANT la saison (toutes les
 *   saisons précédentes, mêmes catégories de points)
 * - positionAfter  = rang aux points gagnés CETTE saison uniquement
 * - value = positionBefore - positionAfter (positif = surperf)
 */
function computePerformanceLeaderboard(seasonNumber, frozen, seasonRounds) {
  const seasonPoints = computeSeasonPointsByAthlete(seasonNumber, frozen);

  // Participants de la saison : tous ceux classés dans au moins un de ses rounds
  const participants = {};
  for (const r of seasonRounds) {
    for (const entry of (r.ranking || [])) {
      participants[String(entry.id)] = entry.name;
    }
  }
  const ids = Object.keys(participants);
  if (ids.length === 0) return [];

  const before = {};
  const previousSeasons = new Set(
    Object.values(frozen.rounds || {})
      .map(r => Number(r?.seasonNumber))
      .filter(n => n && n < Number(seasonNumber))
  );
  for (const s of previousSeasons) {
    const pts = computeSeasonPointsByAthlete(s, frozen);
    for (const id of ids) before[id] = (before[id] || 0) + (pts[id]?.value || 0);
  }

  const positionBefore = competitionRanks(ids.map(id => ({ id, value: before[id] || 0 })));
  const positionAfter = competitionRanks(ids.map(id => ({ id, value: seasonPoints[id]?.value || 0 })));

  return ids.map(id => ({
    id,
    name: participants[id],
    value: positionBefore[id] - positionAfter[id], // positif = surperf
    positionBefore: positionBefore[id],
    positionAfter: positionAfter[id],
    pointsSeason: seasonPoints[id]?.value || 0
  }));
}

// ============================================
// API PUBLIQUE
// ============================================

export function setAdminMode(enabled) {
  isAdminMode = enabled;
}

// Fonction pour toggle le dropdown du classement d'un round
function toggleRoundDetails(globalRound) {
  const dropdown = document.getElementById(`ranking-${globalRound}`);
  const historyItem = dropdown?.closest('.history-item');
  const toggleIcon = historyItem?.querySelector('.history-toggle-icon');

  if (dropdown) {
    const isVisible = dropdown.style.display !== 'none';
    dropdown.style.display = isVisible ? 'none' : 'block';

    if (toggleIcon) {
      toggleIcon.textContent = isVisible ? '▼' : '▲';
      toggleIcon.style.transform = isVisible ? 'rotate(0deg)' : 'rotate(180deg)';
    }
  }
}

// Exposer globalement pour les onclick dans le HTML
window.toggleRoundDetails = toggleRoundDetails;

window.versant = {
  getCurrentDate,
  setSimulatedDate,
  refresh: renderAll,
  useJoker: jokerUse,
  addJoker,
  removeJoker,
  getJokerStock,
  setAdminMode,
  getActiveJokersForRound,
  toggleRoundDetails
};