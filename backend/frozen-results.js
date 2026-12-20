/**
 * ============================================
 * VERSANT - GESTION DES RÉSULTATS FIGÉS
 * ============================================
 *
 * Ce module stocke les résultats de chaque round de façon DÉFINITIVE.
 * Une fois un round terminé, ses résultats ne changent JAMAIS.
 *
 * Point d'entrée du gel : freezeRoundResults() — recalcule les résultats du
 * round côté serveur (source de vérité), puis, s'il s'agit de la finale d'une
 * saison, fige le classement du challenge des éliminés via
 * freezeEliminatedChallengeForSeason(). Déclenché par le bouton admin et par
 * l'auto-freeze quotidien (autoFreezeCompletedRounds).
 */

const fs = require('fs').promises;
const path = require('path');
const roundConfigs = require('./round-configs');
const { safeModifyJSON } = require('./json-io');

// Import configuration partagée (source unique de vérité)
const {
  VALID_SPORTS, isValidSport,
  WEATHER_RULE, isRainyActivity, getActivityElevation,
  MAIN_CHALLENGE_POINTS, ELIMINATED_CHALLENGE_POINTS,
  getMainPoints, getEliminatedPoints,
  EditionRules, mainPointsForEdition, bonusIdsForEdition,
  getGaugeObjectivePerPlayer, getGaugeTier,
  BONUS_IDS,
  getRoundDates, getSeasonNumber, getRoundInSeason, getSeasonRoundCount, isRoundAfterEditionEnd,
  isTeamSeason, getSeasonType, getTeamSettings, getTeamEliminatedPoints, getRoundsForTeamSeason,
  isDeadlineSeason, getMainPointsMultiplier
} = require('./shared-config');

// Import de la fonction d'application des bonus
let applyBonusEffectsForRound = null;
try {
  const bonusesRoutes = require('./bonuses-routes.js');
  applyBonusEffectsForRound = bonusesRoutes.applyBonusEffectsForRound;
} catch (e) {
  console.warn('Impossible de charger bonuses-routes pour auto-apply');
}

// Import du moteur de challenge éliminés (CommonJS)
const elimChallenge = require('./elim-challenge');

// Fichiers de l'édition en cours (cf. edition-context.js)
const { currentEdition } = require('./edition-context');


// Définition des règles spéciales (miroir de config.js frontend)
const ROUND_RULES_BACKEND = {
  handicap: {
    id: 'handicap',
    parameters: {
      malusPerPosition: { 1: 50, 2: 40, 3: 35, 4: 30, 5: 25, 6: 20, 7: 15, 8: 10, 9: 7, 10: 5 },
      bonusLastCount: 5,
      bonusLastPercent: 10,
      eliminationsOverride: 4
    }
  },
  no_bonus: {
    id: 'no_bonus',
    // Aucun paramètre : la règle désactive simplement tous les jokers, bonus éphémères
    // et bonus saisonniers sur ce round, ET empêche la génération d'un nouveau bonus
    // éphémère pour le meilleur éliminé. Round au D+ pur.
    parameters: {}
  },
  pluie_qui_mouille: {
    id: 'pluie_qui_mouille',
    // Contrairement à handicap (qui ajuste le D+ agrégé par athlète), cette règle
    // pondère CHAQUE ACTIVITÉ avant la somme — cf. getActivityElevation() dans
    // shared-config.js. Les paramètres effectifs vivent dans WEATHER_RULE.
    parameters: {
      multiplier: WEATHER_RULE.multiplier,
      minRainMinutes: WEATHER_RULE.minRainMinutes
    }
  }
};

async function getSpecialRuleForRound(roundNumber) {
  // Lire depuis round_configs.json (visualisateur admin, source de vérité unique)
  // La migration special_rules.json → round_configs.json a été effectuée
  try {
    const config = await roundConfigs.getRoundConfig(roundNumber);
    if (config?.specialRule && config.specialRule !== 'standard') {
      return { id: config.specialRule, ...(ROUND_RULES_BACKEND[config.specialRule] || {}) };
    }
  } catch (e) {
    console.warn(`Erreur lecture round_configs pour round ${roundNumber}:`, e.message);
  }
  return null;
}


// ============================================
// APPARTENANCE D'UN ATHLÈTE À UN ROUND
// ============================================
//
// Règle globale : un athlète inscrit en cours de jeu ATTEND la saison suivante.
// Il n'est ni classé ni éliminé sur la saison en cours, il en est simplement
// absent. La règle est évaluée paresseusement round par round (rien n'est
// calculé à l'inscription) : on compare sa date d'inscription au DÉBUT de la
// saison qui contient le round examiné.
//
// Exception : `active_from_round` (numéro de round global) le fait entrer à un
// round précis, y compris en milieu de saison. Posé à la main via
// scripts/set-athlete-entry.js.
//
// Athlètes historiques (sans registered_at) : toujours actifs.

/**
 * Round de début de la saison, lu dans les rounds DÉJÀ FIGÉS.
 * Volontairement indépendant de toute formule `(s-1)*roundsPerSeason+1` : celle-ci
 * se trompe dès qu'une règle spéciale a multiplié les éliminations. Et comme on ne
 * lit que des données figées, aucune récursion n'est possible.
 */
function getSeasonStartRoundFromFrozen(seasonNumber, roundNumber, previousRounds) {
  let startRound = roundNumber;
  for (const key in previousRounds) {
    const r = previousRounds[key];
    if (r?.frozen && Number(r.seasonNumber) === Number(seasonNumber)) {
      const rn = Number(r.roundNumber);
      if (!isNaN(rn) && rn < startRound) startRound = rn;
    }
  }
  return startRound;
}

/**
 * L'athlète participe-t-il au round `roundNumber` ?
 * @param {number} seasonStartRound - premier round de la saison contenant roundNumber
 */
function isAthleteInRound(athlete, roundNumber, seasonStartRound, config) {
  if (athlete.active_from_round != null) {
    return Number(roundNumber) >= Number(athlete.active_from_round);
  }
  if (!athlete.registered_at) return true; // athlète historique
  return new Date(athlete.registered_at) < getRoundDates(seasonStartRound, config).start;
}

/**
 * Roster de DIMENSIONNEMENT d'une saison = les athlètes présents à son PREMIER round.
 * Sert à calculer roundsPerSeason, la position de la finale et le plafond de points.
 * Le lire au premier round (et non « maintenant ») est ce qui empêche un ajout en
 * cours de saison de décaler la finale.
 */
function getSeasonSizingRoster(athletes, seasonStartRound, config) {
  return athletes.filter(a => isAthleteInRound(a, seasonStartRound, seasonStartRound, config));
}

/**
 * Roster d'APPARTENANCE à un round donné.
 */
function getRoundRoster(athletes, roundNumber, seasonStartRound, config) {
  return athletes.filter(a => isAthleteInRound(a, roundNumber, seasonStartRound, config));
}


// ============================================
// UTILITAIRES DE FICHIER
// ============================================

async function loadFrozenResults() {
  try {
    const data = await fs.readFile(currentEdition().paths.frozen, 'utf8');
    return JSON.parse(data);
  } catch {
    return { version: "1.0", rounds: {}, lastUpdated: null };
  }
}

async function saveFrozenResults(data) {
  data.lastUpdated = new Date().toISOString();
  await fs.writeFile(currentEdition().paths.frozen, JSON.stringify(data, null, 2));
}

// ============================================
// ENRICHISSEMENT: bonusesUsed, jokersUsed, rescapeInfo
// ============================================

/**
 * Charge les bonus utilisés dans un round donné depuis bonuses.json.
 * Retourne une copie filtrée (status === 'used' && used_in_round === roundNumber).
 */
async function loadBonusesUsedInRound(roundNumber) {
  try {
    const raw = await fs.readFile(currentEdition().paths.bonuses, 'utf8');
    const all = JSON.parse(raw);
    if (!Array.isArray(all)) return [];
    return all
      .filter(b => b && b.status === 'used' && Number(b.used_in_round) === Number(roundNumber))
      // Clone chaque bonus pour ne pas partager la référence avec le fichier sur disque
      .map(b => JSON.parse(JSON.stringify(b)));
  } catch {
    return [];
  }
}

/**
 * Charge les jokers actifs (status === 'active') d'un round donné depuis jokers_usage.json.
 * Retourne une liste normalisée en camelCase (athleteId, jokerId, ...) avec `status` et `effect_result`.
 */
async function loadJokersUsedInRound(roundNumber) {
  const JOKERS_FILE = currentEdition().paths.jokers;
  try {
    const raw = await fs.readFile(JOKERS_FILE, 'utf8');
    const data = JSON.parse(raw);
    const usage = Array.isArray(data) ? data : (data && Array.isArray(data.usage) ? data.usage : []);
    return usage
      .filter(j => j && Number(j.round_number) === Number(roundNumber) && j.status === 'active')
      .map(j => ({
        athleteId: j.athlete_id != null ? String(j.athlete_id) : null,
        athleteName: j.athlete_name || null,
        jokerId: j.joker_id || null,
        targetId: j.target_athlete_id != null ? String(j.target_athlete_id) : null,
        targetName: j.target_athlete_name || null,
        status: j.status || 'active',
        effect_result: j.effect_result || null
      }));
  } catch {
    return [];
  }
}

/**
 * Calcule rescapeInfo pour un round : dernier survivant = dernier non-éliminé.
 * Ne s'applique PAS en finale de saison (tous éliminés sauf le gagnant).
 * `consecutive` est calculé en regardant les rounds précédents de la saison.
 *
 * @param {Object} roundData - Doit contenir ranking, eliminations, seasonNumber, roundInSeason
 * @param {Object} allRounds - Map roundKey -> roundData (pour consulter les rounds précédents)
 * @param {number} roundNumber - Numéro global du round
 * @param {number} totalParticipants - Nombre total de participants de l'année
 * @param {number} eliminationsPerRound - Config.eliminationsPerRound
 * @returns {Object|null} rescapeInfo ou null si pas applicable
 */
function computeRescapeInfo(roundData, allRounds, roundNumber, totalParticipants, eliminationsPerRound) {
  if (!roundData || !Array.isArray(roundData.ranking) || !Array.isArray(roundData.eliminations)) {
    return null;
  }

  // Pas de rescapé en saison team (règle métier validée)
  if (roundData.seasonType === 'team' || isTeamSeason(roundData.seasonNumber)) {
    return null;
  }

  // Rescapé retiré après CHALLENGE_CONFIG.rescapeLastSeason (L44 ; miroir de
  // isRescapeActive du front)
  const rescapeLastSeason = currentEdition().config.rescapeLastSeason;
  if (rescapeLastSeason != null && Number(roundData.seasonNumber) > rescapeLastSeason) return null;

  // Pas de rescapé en finale. La finale est celle réellement jouée (le nombre de
  // rounds d'une saison varie : règles spéciales, saisons Deadline…).
  if (roundData.isFinalePrincipale) return null;
  const seasonNumber = roundData.seasonNumber;

  // Dernier survivant = dernier du ranking parmi les non-éliminés
  // Règle : un joueur ayant utilisé un bouclier ce round est exclu de l'attribution
  // du rescapé (il a déjà bénéficié d'une protection forte ; cumuler bouclier +
  // bonus rescapé serait trop avantageux).
  const eliminatedIds = new Set(roundData.eliminations.map(e => String(e.id)));
  // Un seul joueur encore en lice : c'est le vainqueur de la saison, pas un rescapé
  if (roundData.ranking.filter(r => !eliminatedIds.has(String(r.id))).length <= 1) return null;
  const survivors = roundData.ranking.filter(r =>
    !eliminatedIds.has(String(r.id)) && !r.hasShield
  );
  if (survivors.length === 0) return null;

  // Les rankings sont déjà triés par position (1 = meilleur). Le dernier survivant = dernier du tableau.
  // On s'appuie sur `position` si elle est présente, sinon sur l'ordre.
  const sortedSurvivors = [...survivors].sort((a, b) => (a.position || 0) - (b.position || 0));
  const rescape = sortedSurvivors[sortedSurvivors.length - 1];
  if (!rescape) return null;

  // Compter les rescapés consécutifs dans la saison courante
  let consecutive = 1;
  for (let prevR = roundNumber - 1; prevR >= 1; prevR--) {
    const prev = allRounds[String(prevR)];
    if (Number(prev?.seasonNumber) !== Number(seasonNumber)) break;
    if (prev && prev.rescapeInfo && String(prev.rescapeInfo.athleteId) === String(rescape.id)) {
      consecutive++;
    } else {
      break;
    }
  }

  return {
    athleteId: String(rescape.id),
    athleteName: rescape.name,
    consecutive,
    points: consecutive >= 2 ? 2 : 0
  };
}

/**
 * Génère un choix de bonus pour le meilleur des 2 éliminés
 */
/**
 * @param {Object} [options] - règles L54 : { config, seasonNumber, roundInSeason, roundsInSeason }
 *   (mécanique débloquée ou non, tirage pondéré selon le moment de la saison)
 */
async function generateBonusChoiceForBestEliminated(eliminations, roundNumber, options = {}) {
  if (!eliminations || eliminations.length < 2) return null;
  const l54 = EditionRules.isActive(options.config);
  if (l54 && !EditionRules.mechanicActive(options.config, 'eliminatedBonuses', options.seasonNumber)) {
    console.log(`🎁 Pas de bonus pour round ${roundNumber}: bonus des éliminés pas encore débloqués (saison ${options.seasonNumber})`);
    return null;
  }

  // Ne pas générer de bonus si la saison de ce round est déjà close.
  // Cas typique : on défige/refige un round d'une saison passée pour réparer
  // des données (cf. restauration du fichier d'avril). Sans ce garde-fou, un
  // pending parasite est créé pour le "meilleur éliminé" d'une saison
  // terminée depuis longtemps, et s'affiche au mauvais utilisateur sur le
  // dashboard. Une saison est "close" si son challenge éliminés a été figé
  // (eliminatedChallengeRankings[seasonNumber] existe).
  try {
    const data = await loadFrozenResults();
    const frozenRound = data.rounds?.[String(roundNumber)];
    const seasonNumber = frozenRound?.seasonNumber;
    if (seasonNumber && data.eliminatedChallengeRankings?.[String(seasonNumber)]) {
      console.log(`🎁 Pas de bonus pour round ${roundNumber}: saison ${seasonNumber} déjà close (challenge éliminés figé)`);
      return null;
    }
  } catch (e) {
    console.warn(`Erreur lecture frozen_results pour check saison close:`, e.message);
    // En cas d'erreur, on continue (ne pas bloquer la génération par sécurité)
  }

  // Trier par D+ décroissant pour trouver le meilleur
  const sorted = [...eliminations].sort((a, b) => (b.elevation || 0) - (a.elevation || 0));
  const bestEliminated = sorted[0];

  // Ne pas donner de bonus si le meilleur a 0 D+
  if (!bestEliminated.elevation || bestEliminated.elevation === 0) {
    console.log(`🎁 Pas de bonus pour round ${roundNumber}: meilleur éliminé à 0 D+`);
    return null;
  }

  // Charger les choix en attente
  const pendingFile = currentEdition().paths.pendingBonusChoices;
  let pendingChoices = {};
  try {
    const content = await fs.readFile(pendingFile, 'utf8');
    pendingChoices = JSON.parse(content);
  } catch (e) {
    // Fichier n'existe pas encore
  }

  // Vérifier si déjà généré pour ce round précis.
  // Un pending d'un round antérieur (saison précédente non utilisée) ne doit
  // pas bloquer la génération d'un nouveau bonus pour un round ultérieur.
  const playerId = String(bestEliminated.id);
  const existing = pendingChoices[playerId];
  if (existing && Number(existing.elimination_round) === Number(roundNumber)) {
    console.log(`🎁 Choix bonus déjà existant pour ${bestEliminated.name} au round ${roundNumber}`);
    return null;
  }
  if (existing) {
    console.log(`🎁 Ancien pending de ${bestEliminated.name} (R${existing.elimination_round}) remplacé par nouveau choix R${roundNumber}`);
  }

  // Tirer 2 bonus au hasard parmi les bonus que l'athlète n'a pas déjà.
  // Évite de proposer un second_souffle à quelqu'un qui en a déjà reçu un
  // dans une saison précédente (puisque les saisonniers restent dans
  // bonuses.json même après usage et clôture).
  let alreadyOwnedBonusIds = new Set();
  try {
    const allBonuses = await loadAllBonuses();
    alreadyOwnedBonusIds = new Set(
      allBonuses
        .filter(b => String(b.athlete_id) === String(bestEliminated.id))
        .map(b => b.bonus_id)
    );
  } catch (e) {
    // Si on n'arrive pas à lire bonuses.json, on continue sans filtrage
  }

  const bonusIds = l54 ? bonusIdsForEdition(options.config) : BONUS_IDS;
  const eligibleBonuses = bonusIds.filter(id => !alreadyOwnedBonusIds.has(id));
  // Si moins de 2 bonus éligibles (cas extrême), on retombe sur tous
  const pool = eligibleBonuses.length >= 2 ? eligibleBonuses : bonusIds;
  // Règles L54 : tirage pondéré par le moment de la saison ; sinon tirage d'origine
  const choices = l54
    ? EditionRules.drawBonuses(pool, options.roundInSeason, options.roundsInSeason, 2)
    : [...pool].sort(() => Math.random() - 0.5).slice(0, 2);

  // Ajouter le choix
  pendingChoices[playerId] = {
    choices,
    elimination_round: roundNumber,
    athlete_name: bestEliminated.name,
    created_at: new Date().toISOString(),
    expires_at: `${new Date().getFullYear()}-12-31T23:59:59.999Z`
  };

  // Sauvegarder
  await fs.writeFile(pendingFile, JSON.stringify(pendingChoices, null, 2));

  console.log(`🎁 Choix bonus généré pour ${bestEliminated.name} (round ${roundNumber}): ${choices.join(', ')}`);

  return {
    athleteId: playerId,
    athleteName: bestEliminated.name,
    choices,
    eliminationRound: roundNumber
  };
}

/**
 * Importe plusieurs rounds depuis un fichier JSON complet
 * Utile pour restaurer ou corriger les données
 *
 * @param {Object} importData - Données à importer (format frozen_results.json)
 * @param {Object} options - Options (merge: true pour fusionner, false pour remplacer)
 */
async function importFrozenResults(importData, options = { merge: true }) {
  const currentData = await loadFrozenResults();

  if (!importData.rounds) {
    return { success: false, error: 'invalid_format' };
  }

  let imported = 0;
  let skipped = 0;

  for (const [roundKey, roundData] of Object.entries(importData.rounds)) {
    // En mode merge, ne pas remplacer les rounds existants
    if (options.merge && currentData.rounds[roundKey]?.frozen) {
      skipped++;
      continue;
    }

    // Ajouter les métadonnées d'import
    roundData.importedAt = new Date().toISOString();
    roundData.frozen = true;

    currentData.rounds[roundKey] = roundData;
    imported++;
  }

  await saveFrozenResults(currentData);

  console.log(`Import: ${imported} round(s) importé(s), ${skipped} ignoré(s)`);

  return {
    success: true,
    imported,
    skipped,
    totalRounds: Object.keys(currentData.rounds).length
  };
}

// ============================================
// HELPERS DÉTECTION SAISON (ROBUSTE)
// ============================================

/**
 * La saison est-elle terminée après ce round figé ?
 * Règle unique, partagée avec server.js (jokers, équipes du round).
 *  - round final des éliminés d'une saison Équipes (teamFinalRound) : oui ;
 *  - finale forcée par le configurateur admin (configForcedFinale) : oui ;
 *  - finale d'une saison Équipes (isFinalePrincipale) : NON, même si elle
 *    élimine tout le monde : elle est suivie du round final des éliminés,
 *    qui pose teamFinalRound et clôt la saison ;
 *  - sinon : oui s'il reste 1 actif ou moins après les éliminations.
 */
function seasonEndedAfter(round) {
  if (!round) return false;
  if (round.teamFinalRound === true || round.configForcedFinale === true) return true;
  if (round.seasonType === 'team' && round.isFinalePrincipale === true) return false;
  const survivors = (round.activeParticipants?.length || 0) - (round.eliminations?.length || 0);
  return survivors <= 1;
}

/**
 * Détecte la saison/round-in-season pour un round donné en s'appuyant
 * sur les rounds précédents déjà figés. Plus robuste que le calcul naïf
 * `Math.ceil((totalParticipants - 1) / 2)` qui se trompe quand des règles
 * spéciales ont multiplié les éliminations.
 *
 * @returns {{ seasonNumber, roundInSeason }}
 */
function detectSeasonContext(roundNumber, previousRounds) {
  // Trouver le dernier round figé < roundNumber
  let lastFrozen = null;
  for (let r = roundNumber - 1; r >= 1; r--) {
    const prev = previousRounds[String(r)];
    if (prev && prev.frozen) {
      lastFrozen = { round: r, ...prev };
      break;
    }
  }

  if (!lastFrozen) {
    // Tout premier round → saison 1, round 1
    return { seasonNumber: 1, roundInSeason: 1 };
  }

  // Détecter si la saison du dernier round figé est terminée
  // Cas 1 : le round précédent a marqué la saison comme terminée (séason team R5
  //         a aucun éliminé mais a un teamFinalRound: true ; saison standard
  //         finale a 1 actif restant à la fin).
  // Cas 2 : le round précédent était une finale FORCÉE par le configurateur admin
  //         (round_configs.json, type: 'finale') — ex: finale à plusieurs joueurs
  //         sans élimination (R31 saison 5). Dans ce cas la saison est terminée
  //         dès ce round, même s'il reste plusieurs finalistes actifs : le round
  //         suivant doit repartir sur une saison neuve avec le roster complet,
  //         sinon il continue à tort d'éliminer les finalistes restants (cf. bug
  //         round 32 qui a hérité des 4 finalistes de R31 et les a réduits à 1).
  // Cas 3 : on regarde si des actifs restent.
  // Exception : la finale d'une saison Équipes (isFinalePrincipale) élimine
  // tout le monde, mais la saison continue avec le round final des éliminés.
  const prevSeasonNumber = lastFrozen.seasonNumber;

  if (seasonEndedAfter(lastFrozen)) {
    // Saison terminée → on commence une nouvelle saison
    return { seasonNumber: prevSeasonNumber + 1, roundInSeason: 1 };
  }
  return {
    seasonNumber: prevSeasonNumber,
    roundInSeason: (lastFrozen.roundInSeason || 0) + 1
  };
}

// ============================================
// CALCUL SAISON TEAM
// ============================================

/**
 * Récupère les équipes existantes (figées) d'une saison team.
 * Utilisé pour préserver la composition d'équipes éliminées entre rounds.
 *
 * @param {number} seasonNumber
 * @param {Object} previousRounds
 * @returns {Object} { eliminatedTeams: [...], usedAnimalIds: Set }
 *   eliminatedTeams = équipes éliminées dans la saison (composition figée)
 */
function gatherTeamSeasonHistory(seasonNumber, previousRounds) {
  const eliminatedTeams = []; // [{ animal, color, members: [{id, name}], eliminatedRound }]
  const usedAnimalIds = new Set();

  for (const [k, r] of Object.entries(previousRounds || {})) {
    if (!r?.frozen) continue;
    if (Number(r.seasonNumber) !== Number(seasonNumber)) continue;
    if (!Array.isArray(r.teams)) continue;

    for (const t of r.teams) {
      if (t.animal?.id) usedAnimalIds.add(t.animal.id);
    }
    if (r.eliminatedTeam) {
      eliminatedTeams.push({
        ...r.eliminatedTeam,
        eliminatedRound: Number(k),
        roundInSeason: r.roundInSeason
      });
    }
  }

  return { eliminatedTeams, usedAnimalIds };
}

// ============================================
// JAUGE DE D+ COLLECTIVE
// ============================================

/**
 * Calcule la jauge de D+ d'un round (cf. ELEVATION_GAUGE dans shared-config).
 *
 * - Remplissage : D+ RÉEL (total_elevation_gain, sans règle ni joker/bonus) des
 *   joueurs du challenge principal au début du round.
 * - Objectif : D+ moyen visé par joueur (selon le nb de joueurs en lice) × nb joueurs.
 * - Bénéficiaires : tous les joueurs du principal (réussite) OU les éliminés de la
 *   saison ayant au moins une activité valide pendant le round (échec).
 *
 * @param {string[]} activeIds - joueurs du principal au début du round
 * @param {Array} roundActivities - activités valides du round (déjà filtrées)
 * @returns {Object|null} null si l'édition n'a pas de jauge ou si le round est
 *   antérieur à son premier round de jauge (config.elevationGaugeStartRound)
 */
function computeElevationGauge(roundNumber, seasonNumber, activeIds, roundActivities, previousRounds) {
  const editionConfig = currentEdition().config;
  if (EditionRules.isActive(editionConfig)) {
    // Règles L54 : la jauge suit le calendrier des mécaniques (saison de déblocage)
    if (!EditionRules.mechanicActive(editionConfig, 'gauge', seasonNumber) || activeIds.length === 0) return null;
  } else {
    const gaugeStartRound = editionConfig.elevationGaugeStartRound;
    if (gaugeStartRound == null || roundNumber < gaugeStartRound || activeIds.length === 0) return null;
  }

  const activeSet = new Set(activeIds.map(String));
  const athleteOf = a => String(a.athlete?.id || a.athlete_id);

  const total = Math.round(roundActivities
    .filter(a => activeSet.has(athleteOf(a)))
    .reduce((sum, a) => sum + (a.total_elevation_gain || 0), 0));
  const objectivePerPlayer = getGaugeObjectivePerPlayer(activeIds.length);
  const objective = objectivePerPlayer * activeIds.length;
  const ratio = objective > 0 ? total / objective : 0;
  const tier = getGaugeTier(ratio);

  let beneficiaries = [];
  if (tier.beneficiary === 'main') {
    beneficiaries = [...activeSet];
  } else if (tier.beneficiary === 'eliminated') {
    // Éliminés des rounds précédents de CETTE saison, actifs pendant le round
    const eliminatedIds = new Set();
    for (let r = roundNumber - 1; r >= 1; r--) {
      const prev = previousRounds[String(r)];
      if (!prev?.frozen) continue;
      if (Number(prev.seasonNumber) !== Number(seasonNumber)) break;
      (prev.eliminations || []).forEach(e => eliminatedIds.add(String(e.id)));
    }
    const athletesWithActivity = new Set(roundActivities.map(athleteOf));
    beneficiaries = [...eliminatedIds].filter(id => !activeSet.has(id) && athletesWithActivity.has(id));
  }

  return {
    total,
    nbPlayers: activeIds.length,
    objectivePerPlayer,
    objective,
    ratio: Math.round(ratio * 1000) / 1000,
    tier: tier.id,
    points: tier.points,
    beneficiary: tier.beneficiary,
    beneficiaries
  };
}

/**
 * Calcule un round de saison team (saison 4 par défaut).
 * Modes :
 *   - Round normal (R1 à R(N-2)) : forme les équipes, calcule D+, élimine la pire.
 *   - Round finale principale (R(N-1)) : 2 équipes restantes, toutes éliminées,
 *     positions 1-6 réparties selon le D+ équipe puis individuel.
 *   - Round finale éliminés (R(N) = dernier round) : aucun joueur actif, calcule
 *     simplement les D+ R5 par équipe d'éliminés. Le ranking final du challenge
 *     éliminés est calculé séparément par freezeTeamEliminatedChallengeForSeason.
 */
async function calculateTeamRoundResults(roundNumber, seasonNumber, roundInSeason, activities, athletes, jokerUsage, config, previousRounds) {
  const teamUtils = require('./team-utils');
  const { getTeamSettings } = require('./shared-config');

  const teamSettings = getTeamSettings(seasonNumber);
  const teamSize = teamSettings.teamSize;

  const roundDates = getRoundDates(roundNumber, config);
  const roundStart = roundDates.start.getTime();
  const roundEnd = roundDates.end.getTime();

  // Activités du round
  const roundActivities = activities.filter(a => {
    const start = new Date(a.start_date).getTime();
    const elapsedMs = (a.elapsed_time || 0) * 1000;
    const actEnd = start + elapsedMs;
    if (actEnd < roundStart || actEnd > roundEnd) return false;
    if (a.excluded) return false;
    const sport = a.sport_type || a.type;
    if (!isValidSport(sport)) return false;
    return true;
  });

  // Déterminer les actifs (non éliminés dans les rounds précédents de cette saison).
  // On part du roster du round : un athlète inscrit après coup n'apparaît pas
  // rétroactivement dans les rounds antérieurs à son entrée.
  const seasonStartRound = getSeasonStartRoundFromFrozen(seasonNumber, roundNumber, previousRounds);
  let activeIds = getRoundRoster(athletes, roundNumber, seasonStartRound, config).map(a => String(a.id));
  // Barème L54 : points selon la taille de la saison ; barème d'origine sinon (inchangé)
  const teamMainPoints = EditionRules.isActive(config)
    ? (position) => mainPointsForEdition(position, getSeasonSizingRoster(athletes, seasonStartRound, config).length, config)
    : (position) => MAIN_CHALLENGE_POINTS[position] || 0;
  for (let r = roundNumber - 1; r >= 1; r--) {
    const prev = previousRounds[String(r)];
    if (!prev?.frozen) continue;
    if (Number(prev.seasonNumber) !== Number(seasonNumber)) break;
    if (Array.isArray(prev.eliminations)) {
      const elimIds = prev.eliminations.map(e => String(e.id));
      activeIds = activeIds.filter(id => !elimIds.includes(id));
    }
  }

  // Récupérer l'historique de la saison team (équipes éliminées + animaux utilisés)
  const history = gatherTeamSeasonHistory(seasonNumber, previousRounds);

  // ============================================
  // CAS A : FINALE ÉLIMINÉS (dernier round, 0 actifs OU R après finale principale)
  // ============================================
  // On détecte ce cas par : aucun actif restant ET au moins 1 équipe éliminée.
  // Dans ce round, AUCUN joueur n'est actif donc pas d'élimination, on calcule
  // juste les D+ R par équipe d'éliminés (composition figée à leur élimination).
  if (activeIds.length === 0 && history.eliminatedTeams.length > 0) {
    const teamsForRound = history.eliminatedTeams.map(t => {
      const membersWithElev = t.members.map(m => {
        const acts = roundActivities.filter(a => String(a.athlete?.id || a.athlete_id) === String(m.id));
        const elev = acts.reduce((s, a) => s + (a.total_elevation_gain || 0), 0);
        return { id: String(m.id), name: m.name, elevation: Math.round(elev), activitiesCount: acts.length };
      }).sort((a, b) => b.elevation - a.elevation);
      return {
        ...t,
        members: membersWithElev,
        totalElevation: membersWithElev.reduce((s, m) => s + m.elevation, 0)
      };
    }).sort((a, b) => b.totalElevation - a.totalElevation);

    return {
      roundNumber,
      seasonNumber,
      roundInSeason,
      seasonType: 'team',
      teamFinalRound: true,             // marqueur pour detectSeasonContext
      isFinaleEliminated: true,
      dates: { start: roundDates.start, end: roundDates.end },
      frozen: true,
      frozenAt: new Date().toISOString(),
      frozenMethod: 'calculated',
      specialRule: null,
      activeParticipants: [],
      ranking: [],
      eliminations: [],
      teams: teamsForRound,
      jokersUsed: [],
      bonusesUsed: [],
      rescapeInfo: null,
      stats: {
        totalActivities: roundActivities.length,
        totalElevation: teamsForRound.reduce((s, t) => s + t.totalElevation, 0),
        eliminationsCount: 0
      }
    };
  }

  // ============================================
  // CAS B : ROUND NORMAL OU FINALE PRINCIPALE
  // ============================================
  // Former équipes équilibrées sur le round courant
  const activeAthletes = activeIds.map(id => {
    const a = athletes.find(x => String(x.id) === id);
    return { id, name: a?.name || `Athlète ${id}` };
  });

  // pointsMap pour équilibrage : on lit le classement annuel calculé par le serveur
  // (moteur du front exécuté côté serveur, recalculé après chaque gel, synchro, etc.).
  // Si le snapshot n'existe pas (cas test ou ancien serveur), tous les
  // joueurs sont à 0 → équilibrage purement aléatoire mais reproductible
  // via le seed = roundNumber.
  // Saison réglée sur balanceBy 'elevation' : on équilibre sur le D+ cumulé
  // depuis le 1er janvier jusqu'au début du round (+ corrections manuelles).
  let pointsMap = {};
  activeAthletes.forEach(a => { pointsMap[a.id] = 0; });

  if (teamSettings.balanceBy === 'elevation') {
    pointsMap = teamUtils.buildElevationBalanceMap(activeAthletes, activities, roundDates.start, {
      adjustments: teamSettings.elevationAdjustments,
      isValidSport
    });
  } else {
    try {
      const dataForSnapshot = await loadFrozenResults();
      const snap = dataForSnapshot.yearlyStandingsSnapshot?.standings;
      if (Array.isArray(snap)) {
        snap.forEach(s => {
          if (s.id != null) pointsMap[String(s.id)] = s.totalPoints || 0;
        });
      }
    } catch (e) {
      console.warn('Snapshot yearlyStandings indisponible:', e.message);
    }
  }

// === Lecture prioritaire des équipes verrouillées dans season_teams.json ===
  // Évite que le freeze nocturne tire une nouvelle compo différente de celle
  // affichée aux joueurs pendant la semaine.
  // Priorité :
  //   1. season_teams.json["<season>"]["rounds"]["<round>"]["teams"]
  //   2. season_teams.json["<season>"]["teams"] uniquement si R1 de la saison team
  //   3. fallback : tirage normal via formBalancedTeams
  let teamsWithAnimal = null;
  let teamsLockedSource = null;
  try {
    const path = require('path');
    const fs = require('fs').promises;
    const SEASON_TEAMS_FILE = currentEdition().paths.seasonTeams;
    const raw = await fs.readFile(SEASON_TEAMS_FILE, 'utf8').catch(() => null);
    if (raw) {
      const stored = JSON.parse(raw);
      const seasonEntry = stored[String(seasonNumber)];
      if (seasonEntry) {
        // 1. Round spécifique
        const roundEntry = seasonEntry.rounds?.[String(roundNumber)];
        if (roundEntry && Array.isArray(roundEntry.teams) && roundEntry.teams.length > 0) {
          teamsWithAnimal = roundEntry.teams;
          teamsLockedSource = `rounds["${roundNumber}"]`;
        }
        // 2. Compo "racine" uniquement pour R1 de saison team
        else if (Array.isArray(seasonEntry.teams) && seasonEntry.teams.length > 0) {
          const isFirstRoundOfSeason = !Object.values(previousRounds || {}).some(r =>
            Number(r?.seasonNumber) === Number(seasonNumber) && Number(r?.roundNumber) < Number(roundNumber)
          );
          if (isFirstRoundOfSeason) {
            teamsWithAnimal = seasonEntry.teams;
            teamsLockedSource = 'teams (root, legacy)';
          }
        }
      }
    }
  } catch (e) {
    console.warn('Lecture season_teams.json échouée:', e.message);
  }

  // 3. Fallback : tirage normal
  if (!teamsWithAnimal) {
    const teams = teamUtils.formBalancedTeams(activeAthletes, pointsMap, roundNumber, teamSize);
    teamsWithAnimal = teamUtils.assignTeamAnimals(teams, history.usedAnimalIds, roundNumber);
    teamsLockedSource = 'computed (formBalancedTeams)';
  }

  console.log(`R${roundNumber} équipes : source = ${teamsLockedSource}`);

  // Calcul des D+ par membre puis par équipe.
  // ÉTAPE 1 : construire un ranking individuel temporaire pour pouvoir
  // appliquer les jokers (voleur, sabotage, multiplicateur) et les bonus
  // éphémères avant la sommation par équipe (puisque ces effets ciblent
  // un joueur spécifique).
  const tmpRanking = [];
  for (const team of teamsWithAnimal) {
    for (const m of team.members) {
      const acts = roundActivities.filter(a => String(a.athlete?.id || a.athlete_id) === String(m.id));
      const elev = acts.reduce((s, a) => s + (a.total_elevation_gain || 0), 0);
      tmpRanking.push({
        id: String(m.id),
        name: m.name,
        elevation: Math.round(elev),
        activitiesCount: acts.length,
        originalElevation: Math.round(elev),
        bonusPoints: 0,
        teamIndex: team.index
      });
    }
  }

  // Appliquer les effets des jokers actifs ce round
  const activeJokers = (jokerUsage || []).filter(j =>
    j.round_number === roundNumber && j.status === 'active'
  );
  if (activeJokers.length > 0) {
    applyJokerEffects(tmpRanking, activeJokers, roundActivities, athletes, config);
  }

  // Appliquer les effets des bonus éphémères (ravitaillement, embuscade, etc.)
  await applyEphemeralBonusEffects(tmpRanking, roundNumber, roundActivities, { config, seasonNumber });

  // ÉTAPE 2 : reconstruire les équipes avec les D+ corrigés post-jokers/bonus
  const elevById = {};
  const activitiesById = {};
  tmpRanking.forEach(r => {
    elevById[r.id] = r.elevation;
    activitiesById[r.id] = r.activitiesCount;
  });

  // Calcul des D+ par membre puis par équipe
  const teamsWithElevation = teamsWithAnimal.map(team => {
    const teamActs = []; // pour tie-break temporel
    const membersWithElev = team.members.map(m => {
      const acts = roundActivities.filter(a => String(a.athlete?.id || a.athlete_id) === String(m.id));
      teamActs.push(...acts);
      return {
        id: String(m.id),
        name: m.name,
        elevation: elevById[String(m.id)] ?? 0,
        activitiesCount: activitiesById[String(m.id)] ?? acts.length,
        originalElevation: Math.round(acts.reduce((s, a) => s + (a.total_elevation_gain || 0), 0)),
        bonusPoints: 0
      };
    }).sort((a, b) => b.elevation - a.elevation);

    // Timestamp de la dernière activité de l'équipe (pour tie-break temporel).
    let lastActivityTime = 0;
    for (const a of teamActs) {
      const start = new Date(a.start_date_local || a.start_date).getTime();
      const elapsed = (a.elapsed_time || 0) * 1000;
      const t = start + elapsed;
      if (t > lastActivityTime) lastActivityTime = t;
    }

    return {
      ...team,
      members: membersWithElev,
      totalElevation: membersWithElev.reduce((s, m) => s + m.elevation, 0),
      lastActivityTime
    };
  });

  // Trier les équipes par D+ total décroissant
  // Tie-break : en cas d'égalité, l'équipe avec l'activité la plus récente
  // est classée DERNIÈRE (= éliminée en priorité). Logique : on récompense
  // l'équipe qui a "fini" plus tôt sa contribution.
  teamsWithElevation.sort((a, b) => {
    if (b.totalElevation !== a.totalElevation) {
      return b.totalElevation - a.totalElevation;
    }
    // Égalité de D+ : celle qui a posté son activité la plus récente perd
    // (rang plus bas = activité plus récente = perdant).
    return a.lastActivityTime - b.lastActivityTime;
  });

  // ============================================
  // Ranking individuel (positions selon D+ équipe puis D+ individuel)
  // ============================================
  // Position 1 = meilleur contributeur de la meilleure équipe
  // Position N = dernier contributeur de la pire équipe
  const ranking = [];
  let pos = 1;
  for (const team of teamsWithElevation) {
    for (const member of team.members) {
      ranking.push({
        ...member,
        position: pos++,
        teamIndex: team.index,
        teamAnimal: team.animal,
        teamColor: team.color,
        mainPoints: 0  // sera défini ci-dessous
      });
    }
  }

  // ============================================
  // Détecter type de round : finale principale ou round normal
  // ============================================
  // Finale principale = il ne reste que 2 équipes au début du round
  const isFinalePrincipale = teamsWithElevation.length === 2;

  let eliminations = [];
  let eliminatedTeam = null;

  if (isFinalePrincipale) {
    // FINALE PRINCIPALE : toutes les équipes (les 2) sont éliminées
    // Positions 1-3 → équipe 1 (24/21/18), 4-6 → équipe 2 (15/12/10)
    // Les mainPoints sont définis sur leur position absolue
    for (const entry of ranking) {
      entry.mainPoints = teamMainPoints(entry.position);
    }
    // Couronne de la saison : le meilleur D+ de l'équipe gagnante sur la finale
    // (règle actée en nov. 2026, S4 : Baptiste I, 1er de Marmotte). Le ranking
    // est trié équipe gagnante d'abord, puis D+ individuel : c'est la position 1.
    if (ranking[0]) ranking[0].isWinner = true;
    // Tous les joueurs sont éliminés
    for (const team of teamsWithElevation) {
      for (const m of team.members) {
        const r = ranking.find(x => x.id === m.id);
        eliminations.push({
          id: m.id,
          name: m.name,
          elevation: m.elevation,
          reason: 'team_finale',
          position: r?.position,
          teamIndex: team.index,
          teamAnimal: team.animal,
          teamColor: team.color
        });
      }
    }
    // L'équipe vaincue (dernière) sert d'eliminatedTeam pour archive
    eliminatedTeam = {
      ...teamsWithElevation[teamsWithElevation.length - 1],
      eliminationReason: 'team_finale_loser'
    };
  } else {
    // ROUND NORMAL : la pire équipe est éliminée
    const pireTeam = teamsWithElevation[teamsWithElevation.length - 1];

    // Positions des éliminés selon le D+ croissant dans l'équipe (le pire en dernier)
    const elimMembersSorted = [...pireTeam.members].sort((a, b) => a.elevation - b.elevation);
    const totalActiveAtStart = activeIds.length;

    elimMembersSorted.forEach((m, idx) => {
      // position absolue = total_actifs - idx (le pire = position max)
      const elimPosition = totalActiveAtStart - idx;
      const r = ranking.find(x => x.id === m.id);
      if (r) {
        r.position = elimPosition;
        r.mainPoints = teamMainPoints(elimPosition);
      }
      eliminations.push({
        id: m.id,
        name: m.name,
        elevation: m.elevation,
        reason: 'team_elimination',
        position: elimPosition,
        teamIndex: pireTeam.index,
        teamAnimal: pireTeam.animal,
        teamColor: pireTeam.color
      });
    });

    eliminatedTeam = {
      ...pireTeam,
      eliminationReason: 'team_elimination'
    };
  }

  // Résultat
  const frozen = {
    roundNumber,
    seasonNumber,
    roundInSeason,
    seasonType: 'team',
    isTeamSeasonRound: true,
    isFinalePrincipale,
    dates: { start: roundDates.start, end: roundDates.end },
    frozen: true,
    frozenAt: new Date().toISOString(),
    frozenMethod: 'calculated',
    specialRule: null,
    activeParticipants: activeIds,
    ranking,
    eliminations,
    teams: teamsWithElevation,
    eliminatedTeam,
    jokersUsed: activeJokers,
    bonusesUsed: [],  // les bonus utilisés sont logés dans bonuses.json (pas dupliqués ici)
    rescapeInfo: null, // pas de rescapé en saison team
    elevationGauge: null, // pas de jauge collective de D+ en saison team
    stats: {
      totalActivities: roundActivities.length,
      totalElevation: teamsWithElevation.reduce((s, t) => s + t.totalElevation, 0),
      eliminationsCount: eliminations.length
    }
  };

  return frozen;
}

// ============================================
// ANCIENNE MÉTHODE: CALCUL DES RÉSULTATS
// ============================================

/**
 * Calcule les résultats d'un round terminé (recalcul intégral côté serveur).
 * C'est la source de vérité : appelée par freezeRoundResults().
 */
async function calculateRoundResults(roundNumber, activities, athletes, jokerUsage, config, previousRounds) {
  // Détection robuste de la saison & du round-in-season à partir des rounds figés.
  // Fallback sur le calcul naïf si aucun round précédent n'est figé (cas des tests).
  const ctx = detectSeasonContext(roundNumber, previousRounds || {});
  const seasonNumber = ctx.seasonNumber;
  const roundInSeason = ctx.roundInSeason;
  const roundCustomConfig = await roundConfigs.getRoundConfig(roundNumber);
 const isCustomFinale = roundCustomConfig?.type === 'finale';
 const customNbEliminations = roundCustomConfig?.nbEliminations;

  // BRANCHING SAISON TEAM
  // ====================
  // Si la saison de ce round est de type "team", on délègue à un calculateur spécifique.
  if (isTeamSeason(seasonNumber)) {
    return calculateTeamRoundResults(
      roundNumber, seasonNumber, roundInSeason,
      activities, athletes, jokerUsage, config, previousRounds
    );
  }

  // ============================================
  // CALCUL STANDARD (saisons individuelles)
  // ============================================
  const roundDates = getRoundDates(roundNumber, config);

  // Le dimensionnement de la saison (nombre de rounds, position de la finale,
  // plafond de points) se lit sur le roster de son PREMIER round : un athlète
  // ajouté en cours de saison ne doit pas décaler la finale.
  const seasonStartRound = getSeasonStartRoundFromFrozen(seasonNumber, roundNumber, previousRounds);
  const totalParticipants = getSeasonSizingRoster(athletes, seasonStartRound, config).length;
  const roundsPerSeason = getSeasonRoundCount(totalParticipants, config.eliminationsPerRound, config.finalistsCount);
  // Saison « points doublés » : multiplie les points du challenge principal
  const pointsMultiplier = getMainPointsMultiplier(seasonNumber);
  // Barème L54 si l'édition le porte (taille de la saison), sinon barème d'origine
  const mainPointsFor = (position) => mainPointsForEdition(position, totalParticipants, config) * pointsMultiplier;

  // Déterminer les participants actifs (non éliminés dans les rounds précédents de cette saison).
  // On part du roster du round : un athlète entré après coup n'apparaît pas
  // rétroactivement dans les rounds antérieurs à son entrée (protège notamment
  // l'auto-freeze de rattrapage au démarrage, qui fige des rounds déjà terminés).
  let activeParticipants = getRoundRoster(athletes, roundNumber, seasonStartRound, config).map(a => String(a.id));

  // Trouver les éliminés des rounds précédents de CETTE saison.
  // On s'appuie sur seasonNumber détecté pour identifier les bornes de la saison
  // dans les rounds figés (plus robuste que le calcul (s-1)*roundsPerSeason+1
  // qui se trompe quand des règles spéciales ont multiplié les éliminations).
  for (let r = roundNumber - 1; r >= 1; r--) {
    const prevRound = previousRounds[String(r)];
    if (!prevRound?.frozen) continue;
    if (Number(prevRound.seasonNumber) !== Number(seasonNumber)) break;
    if (prevRound.eliminations) {
      const eliminatedIds = prevRound.eliminations.map(e => String(e.id));
      activeParticipants = activeParticipants.filter(id => !eliminatedIds.includes(id));
    }
  }

  // Finale : le dernier round prévu de la saison, ou plus tôt dès qu'il ne
  // reste que finalistsCount joueurs en lice (éliminations en plus : règle des
  // 0 m, handicap…). Sans ce second critère, un round ordinaire à 2 joueurs
  // pouvait les éliminer tous les deux.
  // Saison Deadline : la finale est posée par le planificateur (type 'finale'
  // dans round_configs), pas par ces critères.
  const finalistsCount = Number(config.finalistsCount) || 1;
  const isFinale = !isDeadlineSeason(seasonNumber)
    && (roundInSeason === roundsPerSeason || activeParticipants.length <= finalistsCount);

  // Filtrer les activités du round (date ET type de sport valide)
  const roundStart = roundDates.start.getTime();
  const roundEnd = roundDates.end.getTime();

  const roundActivities = activities.filter(a => {
    // Utiliser l'heure de FIN de l'activité (start + elapsed_time)
    // pour rattacher l'activité au round où elle se termine
    const start = new Date(a.start_date).getTime();
    const elapsedMs = (a.elapsed_time || 0) * 1000;
    const actEndDate = start + elapsedMs;
    if (actEndDate < roundStart || actEndDate > roundEnd) return false;

    // Ignorer les activités exclues par l'admin
    if (a.excluded) return false;

    // Vérifier le type de sport (AlpineSki, Snowboard, etc. sont exclus)
    const sportType = a.sport_type || a.type;
    if (!isValidSport(sportType)) return false;

    return true;
  });

  // Vérifier si ce round a une règle spéciale.
  // Chargée AVANT la construction du classement, pour deux raisons :
  //  - 'pluie_qui_mouille' pondère chaque activité AVANT la somme des D+ ;
  //  - 'no_bonus' doit pouvoir désactiver jokers et bonus éphémères.
  // Règles L54 : pas de règle spéciale avant sa saison de déblocage
  const specialRule = EditionRules.isActive(config) && !EditionRules.mechanicActive(config, 'specialRules', seasonNumber)
    ? null
    : await getSpecialRuleForRound(roundNumber);
  const isNoBonusRound = specialRule?.id === 'no_bonus';

  // Calculer le D+ de chaque participant actif
  const ranking = activeParticipants.map(participantId => {
    const pActivities = roundActivities.filter(a => {
      const athleteId = String(a.athlete?.id || a.athlete_id);
      return athleteId === participantId;
    });

    // D+ brut (sans règle) vs D+ pondéré par la règle spéciale du round
    const rawElevation = pActivities.reduce((sum, a) => sum + (a.total_elevation_gain || 0), 0);
    const elevation = pActivities.reduce((sum, a) => sum + getActivityElevation(a, specialRule?.id), 0);
    const athlete = athletes.find(a => String(a.id) === participantId);

    const entry = {
      id: participantId,
      name: athlete?.name || `Athlète ${participantId}`,
      elevation: Math.round(elevation),
      activitiesCount: pActivities.length,
      originalElevation: Math.round(elevation),
      bonusPoints: 0
    };

    // Traçabilité de la règle météo, pour l'affichage et l'audit
    if (specialRule?.id === 'pluie_qui_mouille') {
      const rainy = pActivities.filter(isRainyActivity);
      entry.rawElevation = Math.round(rawElevation);
      entry.rainyActivities = rainy.length;
      entry.rainBonusElevation = Math.round(elevation - rawElevation);
      entry.rainMinutes = rainy.reduce((sum, a) => sum + (a.weather?.rain_minutes || 0), 0);
      entry.weatherUnknown = pActivities.filter(a => a.weather?.status !== 'ok').length;
    }

    return entry;
  });

  if (specialRule?.id === 'pluie_qui_mouille') {
    const rainyCount = ranking.reduce((s, e) => s + (e.rainyActivities || 0), 0);
    const unknown = ranking.reduce((s, e) => s + (e.weatherUnknown || 0), 0);
    console.log(
      `Round ${roundNumber}: règle 'pluie qui mouille' (×${WEATHER_RULE.multiplier} ` +
      `si ≥${WEATHER_RULE.minRainMinutes} min de pluie) — ${rainyCount} activité(s) ` +
      `sous la pluie, ${unknown} sans météo exploitable`
    );
  }

  // Appliquer les effets des jokers actifs ce round (sauf si round no_bonus)
  const activeJokers = jokerUsage.filter(j =>
    j.round_number === roundNumber && j.status === 'active'
  );

  if (!isNoBonusRound) {
    applyJokerEffects(ranking, activeJokers, roundActivities, athletes, config);

    // Appliquer les effets des bonus éphémères (ravitaillement, embuscade, etc.)
    await applyEphemeralBonusEffects(ranking, roundNumber, roundActivities, { config, seasonNumber });
  } else {
    console.log(`Round ${roundNumber}: règle 'no_bonus' - jokers et bonus éphémères désactivés`);
  }

  // Appliquer le handicap si actif (malus/bonus sur le D+)
  if (specialRule?.id === 'handicap' && specialRule.parameters) {
    const { malusPerPosition, bonusLastCount, bonusLastPercent } = specialRule.parameters;

    // Calculer le classement général pour déterminer les rangs
    // On utilise les rounds précédents figés pour construire un classement partiel
    // Roster du round (éliminés inclus, entrants futurs exclus) : un athlète pas
    // encore entré ne doit pas gonfler totalInGeneral et décaler la bande des
    // « 5 derniers » qui reçoit le bonus.
    const generalStandings = {};
    getRoundRoster(athletes, roundNumber, seasonStartRound, config)
      .forEach(a => { generalStandings[String(a.id)] = { points: 0 }; });
    Object.values(previousRounds).forEach(r => {
      if (!r.frozen || !r.ranking) return;
      r.ranking.forEach(e => {
        if (generalStandings[e.id]) {
          generalStandings[e.id].points += (e.mainPoints || 0);
        }
      });
    });

    // Trier pour obtenir les rangs
    const sortedGeneral = Object.entries(generalStandings)
      .sort((a, b) => b[1].points - a[1].points);
    const generalRankMap = {};
    sortedGeneral.forEach(([id], idx) => { generalRankMap[id] = idx + 1; });
    const totalInGeneral = sortedGeneral.length;

    ranking.forEach(entry => {
      const rank = generalRankMap[entry.id];
      if (!rank) return;

      entry.rawElevation = entry.elevation;
      let adjustPercent = 0;

      if (malusPerPosition[rank]) {
        adjustPercent = -malusPerPosition[rank];
      } else if (totalInGeneral - rank < bonusLastCount) {
        adjustPercent = bonusLastPercent;
      }

      if (adjustPercent !== 0) {
        entry.elevation = Math.round(entry.elevation * (1 + adjustPercent / 100));
        entry.handicapAdjustment = adjustPercent;
        entry.generalRank = rank;
      }
    });

    console.log(`Round ${roundNumber}: Handicap appliqué (${Object.keys(malusPerPosition).length} malus, ${bonusLastCount} bonus)`);
  }

  // Trier par D+ décroissant (après handicap)
  ranking.sort((a, b) => b.elevation - a.elevation);

  // Attribuer les positions
  ranking.forEach((entry, index) => {
    entry.position = index + 1;
  });

  // ============================================
  // RÈGLES D'ÉLIMINATION
  // ============================================
  // Prend en compte l'override d'éliminations des règles spéciales (ex: handicap → 4)

  const eliminations = [];

// Nombre d'éliminations (peut être overridé par la règle spéciale ou la config admin du round)
  // Priorité : config admin > règle spéciale > config par défaut
  const eliminationsForThisRound = customNbEliminations
    ?? specialRule?.parameters?.eliminationsOverride
    ?? config.eliminationsPerRound;

  // Forcer le statut finale si configuré par l'admin
  // (override le calcul automatique basé sur le nombre de rounds)
  const effectiveIsFinale = isFinale || isCustomFinale;

  // Joueurs éligibles (sans bouclier)
  // Pas de bouclier en finale : il est ignoré ici et rendu au joueur au gel du round
  if (effectiveIsFinale) {
    ranking.forEach(e => { if (e.hasShield) { delete e.hasShield; e.shieldIgnoredInFinale = true; } });
  }
  const eligibleForElimination = ranking.filter(e => !e.hasShield);

  // Joueurs à 0 D+ (éligibles uniquement)
  const zeroElevationPlayers = eligibleForElimination.filter(e => e.elevation === 0);

  // Déterminer qui éliminer
  let toEliminate = [];

  // Appliquer les nouvelles règles seulement à partir du round fixé par l'édition (R7)
  const useNewRules = roundNumber >= config.zeroElevationRuleFromRound;

  if (effectiveIsFinale) {
    // FINALE: éliminer tous sauf 1
    // Sauf si la config admin force nbEliminations: 0 (cas finale à plusieurs joueurs sans élimination)
    if (customNbEliminations === 0) {
      toEliminate = [];
      console.log(`Round ${roundNumber}: finale sans élimination (${eligibleForElimination.length} finalistes)`);
    } else {
      toEliminate = eligibleForElimination.slice(1);
    }
  } else if (eliminationsForThisRound <= 0) {
    // Round sans élimination (config admin nbEliminations: 0 ou type
    // no_eliminations). Garde-fou : slice(-0) renverrait TOUT le classement.
    toEliminate = [];
  } else if (useNewRules && zeroElevationPlayers.length >= 2 && zeroElevationPlayers.length >= eliminationsForThisRound) {
    // Si le nombre de joueurs à 0 D+ dépasse le nombre d'éliminations prévues → tous éliminés
    toEliminate = zeroElevationPlayers;
    console.log(`Round ${roundNumber}: ${zeroElevationPlayers.length} joueurs à 0 D+ (≥${eliminationsForThisRound}) → tous éliminés`);
  } else {
    // RÈGLE NORMALE: éliminer les N derniers (2 par défaut, 4 pour handicap, ou config admin)
    toEliminate = eligibleForElimination.slice(-eliminationsForThisRound);
  }

  // Trier par position (du pire au meilleur) pour l'attribution des points
  // Le dernier du classement doit être en premier dans eliminations
  toEliminate.sort((a, b) => b.position - a.position);

  toEliminate.forEach(entry => {
    eliminations.push({
      id: entry.id,
      name: entry.name,
      elevation: entry.elevation,
      reason: entry.elevation === 0 ? 'zero_elevation' : 'last_position',
      position: entry.position
    });
  });

// Calculer les points pour chaque participant
  const activeAtRoundStart = activeParticipants.length;

  // Règle "inactifs ex-aequo" : tous les inactifs éliminés sont ex-aequo et
  // reçoivent les points de la dernière position inactive du round (= position
  // la plus basse). Exemple : 9 actifs, 4 inactifs éliminés en positions 9/8/7/6,
  // tous les 4 reçoivent les points de la position 9 (= MAIN_CHALLENGE_POINTS[9]).
  // Justification : ils n'ont rien fait, donc indissociables — pas de gradation.
  const nbInactiveElims = eliminations.filter(e => e.reason === 'zero_elevation').length;
  const lastInactivePosition = nbInactiveElims > 0 ? activeAtRoundStart : null;

  const survivorsAfterRound = ranking.filter(e => !eliminations.some(el => el.id === e.id)).length;
  const endsSeasonNaturally = !effectiveIsFinale && eliminations.length > 0 && survivorsAfterRound === 1;

  ranking.forEach(entry => {
    const eliminationEntry = eliminations.find(e => e.id === entry.id);
    if (eliminationEntry) {
      const indexInElims = eliminations.findIndex(e => e.id === entry.id);
      // Position: dernier = activeAtRoundStart, avant-dernier = activeAtRoundStart - 1
      const position = activeAtRoundStart - indexInElims;

      if (eliminationEntry.reason === 'zero_elevation' && lastInactivePosition !== null) {
        // Inactif éliminé : ex-aequo avec les autres inactifs, points de la dernière position inactive
        entry.mainPoints = mainPointsFor(Math.max(1, Math.min(lastInactivePosition, totalParticipants)));
      } else {
        // Actif éliminé : points selon sa position absolue dans le classement
        entry.mainPoints = mainPointsFor(Math.max(1, Math.min(position, totalParticipants)));
      }
      entry.eliminatedPosition = position;
    } else if ((effectiveIsFinale || endsSeasonNaturally) && survivorsAfterRound === 1) {
      // Vainqueur : finale prévue, ou saison terminée par les éliminations d'un
      // round ordinaire (S7 : 3 joueurs, 2 éliminés au R44 → vainqueur sans points)
      entry.mainPoints = mainPointsFor(1);
      entry.isWinner = true;
    } else if (effectiveIsFinale) {
      // Finale sans élimination (customNbEliminations === 0) : chaque finaliste reçoit
      // les points correspondant à sa position dans le classement final
      entry.mainPoints = mainPointsFor(Math.max(1, Math.min(entry.position, totalParticipants)));
      // Le vainqueur de la finale (pos=1) reçoit aussi le flag isWinner
      // pour être détecté comme champion de saison par le frontend
      if (entry.position === 1) {
        entry.isWinner = true;
      }
    }
  });

  const jokersUsedEnriched = activeJokers.map(j => ({
    athleteId: j.athlete_id != null ? String(j.athlete_id) : null,
    athleteName: j.athlete_name,
    jokerId: j.joker_id,
    targetId: j.target_athlete_id != null ? String(j.target_athlete_id) : null,
    targetName: j.target_athlete_name,
    status: j.status || 'active',
    effect_result: j.effect_result || null
  }));

  const bonusesUsed = await loadBonusesUsedInRound(roundNumber);

  const result = {
    roundNumber,
    seasonNumber,
    roundInSeason,
    dates: {
      start: roundDates.start.toISOString(),
      end: roundDates.end.toISOString()
    },
    frozen: true,
    frozenAt: new Date().toISOString(),
    frozenMethod: 'calculated',
    specialRule: specialRule?.id || null,
    // Propager le statut de finale (utile pour les snapshots et le calcul des bonus)
    // En saison individuelle, on utilise le même flag que la saison team pour cohérence.
    isFinalePrincipale: effectiveIsFinale,
    // Distinct de isFinalePrincipale : uniquement vrai si la finale a été explicitement
    // configurée par l'admin (round_configs.json), pas si elle a été auto-détectée par
    // la formule théorique roundInSeason === roundsPerSeason. Lu par detectSeasonContext()
    // pour terminer la saison au bon round, même quand plusieurs finalistes restent actifs.
    configForcedFinale: isCustomFinale === true,
    // Règles L54 : longueur prévue de la saison (tirage des bonus selon le moment de la saison)
    ...(EditionRules.isActive(config) ? { roundsInSeason: roundsPerSeason } : {}),
    activeParticipants,
    ranking,
    eliminations,
    jokersUsed: jokersUsedEnriched,
    bonusesUsed,
    rescapeInfo: null,
    elevationGauge: computeElevationGauge(roundNumber, seasonNumber, activeParticipants, roundActivities, previousRounds),
    stats: {
      totalActivities: roundActivities.length,
      totalElevation: ranking.reduce((sum, e) => sum + e.elevation, 0),
      eliminationsCount: eliminations.length
    }
  };

  // Calculer rescapeInfo à partir du résultat construit.
  // Même roster de dimensionnement que ci-dessus : computeRescapeInfo en dérive
  // roundsPerSeason et la position de la finale.
  if (totalParticipants >= 2) {
    result.rescapeInfo = computeRescapeInfo(
      result,
      previousRounds,
      roundNumber,
      totalParticipants,
      config.eliminationsPerRound || 2
    );
  }

  return result;
}

/**
 * Applique les effets des bonus éphémères sur le classement
 * Doit être appelé AVANT le tri et le calcul des éliminations.
 *
 * Bonus qui affectent les joueurs actifs :
 * - ravitaillement : la meilleure activité du possesseur est donnée à la cible (D+ ajouté)
 * - embuscade : une activité aléatoire est volée à la cible (D+ retiré)
 */
async function applyEphemeralBonusEffects(ranking, roundNumber, roundActivities, options = {}) {
  // Règles L54 : embuscade hors meilleure activité, kamikaze et malédiction calculés
  const l54 = EditionRules.isActive(options.config);
  let bonuses = [];
  try {
    const raw = await fs.readFile(currentEdition().paths.bonuses, 'utf8');
    bonuses = JSON.parse(raw);
  } catch (e) {
    // Pas de fichier bonus ou erreur de lecture → rien à appliquer
    return;
  }

  if (!Array.isArray(bonuses) || bonuses.length === 0) return;

  const normalizeId = (id) => id === null || id === undefined ? null : String(id).trim();

  for (let i = 0; i < bonuses.length; i++) {
    const bonus = bonuses[i];

    // Seulement les bonus utilisés ce round
    if (bonus.used_in_round !== roundNumber) continue;

    switch (bonus.bonus_id) {
      case 'ravitaillement': {
        // La meilleure activité du possesseur est donnée à la cible
        const ownerActivities = roundActivities.filter(a =>
          normalizeId(a.athlete_id || a.athlete?.id) === normalizeId(bonus.athlete_id)
        );

        if (ownerActivities.length > 0) {
          const bestActivity = ownerActivities.reduce((best, curr) =>
            (curr.total_elevation_gain || 0) > (best.total_elevation_gain || 0) ? curr : best
          );
          const amount = Math.round(bestActivity.total_elevation_gain || 0);

          const target = ranking.find(e => e.id === normalizeId(bonus.target_athlete_id));
          if (target && amount > 0) {
            target.elevation += amount;
            target.ravitaillementReceived = { from: bonus.athlete_name, amount, activity: bestActivity.name };
            console.log(`🎁 Ravitaillement: +${amount} m pour ${target.name} (de ${bonus.athlete_name})`);
          }

          // Mettre à jour le résultat de l'effet dans bonuses.json
          bonuses[i].effect_applied = true;
          bonuses[i].effect_result = {
            bonusElevation: amount,
            activityId: bestActivity.id,
            activityName: bestActivity.name
          };
          bonuses[i].effect_applied_at = new Date().toISOString();
        } else {
          bonuses[i].effect_applied = true;
          bonuses[i].effect_result = { bonusElevation: 0, error: 'Aucune activité trouvée' };
          bonuses[i].effect_applied_at = new Date().toISOString();
        }
        break;
      }

      case 'embuscade': {
        // Une activité aléatoire est volée à la cible
        const targetActivities = roundActivities.filter(a =>
          normalizeId(a.athlete_id || a.athlete?.id) === normalizeId(bonus.target_athlete_id)
        );

        if (l54) {
          // Règles L54 : jamais la meilleure activité du round ; une seule activité → la moitié
          const pick = EditionRules.embuscadePick(targetActivities.map(a => ({
            id: a.id, name: a.name, elevation: a.total_elevation_gain || 0, movingTime: a.moving_time || 0
          })));
          const target = ranking.find(e => e.id === normalizeId(bonus.target_athlete_id));
          if (target && pick.amount > 0) {
            target.elevation = Math.max(0, target.elevation - pick.amount);
            target.embuscadeReceived = { by: bonus.athlete_name, amount: pick.amount, activity: pick.activity.name };
          }
          bonuses[i].effect_applied = true;
          bonuses[i].effect_result = pick.activity
            ? { stolenElevation: pick.amount, stolenActivityId: pick.activity.id, stolenActivityName: pick.activity.name, ...(pick.half ? { half: true } : {}) }
            : { stolenElevation: 0, error: 'Aucune activité éligible trouvée' };
          bonuses[i].effect_applied_at = new Date().toISOString();
          break;
        }

        if (targetActivities.length > 0) {
          const randomIndex = Math.floor(Math.random() * targetActivities.length);
          const stolenActivity = targetActivities[randomIndex];
          const amount = Math.round(stolenActivity.total_elevation_gain || 0);

          const target = ranking.find(e => e.id === normalizeId(bonus.target_athlete_id));
          if (target && amount > 0) {
            target.elevation = Math.max(0, target.elevation - amount);
            target.embuscadeReceived = { by: bonus.athlete_name, amount, activity: stolenActivity.name };
            console.log(`🏹 Embuscade: -${amount} m pour ${target.name} (par ${bonus.athlete_name})`);
          }

          bonuses[i].effect_applied = true;
          bonuses[i].effect_result = {
            stolenElevation: amount,
            stolenActivityId: stolenActivity.id,
            stolenActivityName: stolenActivity.name
          };
          bonuses[i].effect_applied_at = new Date().toISOString();
        } else {
          bonuses[i].effect_applied = true;
          bonuses[i].effect_result = { stolenElevation: 0, error: 'Aucune activité éligible trouvée' };
          bonuses[i].effect_applied_at = new Date().toISOString();
        }
        break;
      }
case 'marquage': {
        // Marquage : +1 pt classement général si la cible est éliminée ce round.
        // On regarde la liste 'eliminations' du round courant (plus fiable que
        // 'eliminatedPosition' dans le ranking qui peut être absent selon l'ordre
        // d'application des effets).
        const targetId = normalizeId(bonus.target_athlete_id);
        // Chercher la cible dans les éliminations actuelles
        // ATTENTION : ici on n'a pas accès direct à r.eliminations dans
        // applyEphemeralBonusEffects. On regarde le ranking : la cible est
        // éliminée si elle existe dans le ranking ET son D+ est dans les 2
        // derniers OU si eliminatedPosition est posé.
        const targetRanking = ranking.find(e => normalizeId(e.id) === targetId);
        // Détecter l'élimination : eliminatedPosition posé, OU position dans les
        // 2 dernières du ranking (= éliminé après tri final)
        const isEliminated = targetRanking && (
          targetRanking.eliminatedPosition != null ||
          // Fallback : compter les positions par D+ croissant
          (() => {
            const sorted = [...ranking].sort((a, b) => (a.elevation || 0) - (b.elevation || 0));
            const lastTwoIds = sorted.slice(0, 2).map(e => normalizeId(e.id));
            return lastTwoIds.includes(targetId);
          })()
        );

        bonuses[i].effect_applied = true;
        bonuses[i].effect_result = {
          targetId,
          targetName: bonus.target_athlete_name,
          targetEliminated: !!isEliminated,
          pointsAwarded: isEliminated ? 1 : 0,
          calculatedInRound: roundNumber
        };
        bonuses[i].effect_applied_at = new Date().toISOString();

        if (isEliminated) {
          console.log(`🎯 Marquage réussi: ${bonus.athlete_name} a marqué ${bonus.target_athlete_name} → +1 pt`);
        } else {
          console.log(`🎯 Marquage raté: ${bonus.target_athlete_name} a survécu`);
        }
        break;
      }
      case 'kamikaze': {
        // Règles L54 : la cible (en lice) perd 25 % de son D+ du round, le
        // lanceur 10 % du sien au challenge des éliminés (userPenalty). La perte
        // de la cible est notée targetPenaltyMain : elle ne compte qu'ici.
        if (!l54) break;
        const sum = id => roundActivities
          .filter(a => normalizeId(a.athlete_id || a.athlete?.id) === normalizeId(id))
          .reduce((s, a) => s + (a.total_elevation_gain || 0), 0);
        const targetPenaltyMain = Math.round(sum(bonus.target_athlete_id) * EditionRules.BONUSES.kamikazeTargetShare);
        const userPenalty = Math.round(sum(bonus.athlete_id) * EditionRules.BONUSES.kamikazeSelfShare);
        const target = ranking.find(e => e.id === normalizeId(bonus.target_athlete_id));
        if (target && targetPenaltyMain > 0) {
          target.elevation = Math.max(0, target.elevation - targetPenaltyMain);
          target.kamikazeReceived = { by: bonus.athlete_name, amount: targetPenaltyMain };
        }
        bonuses[i].effect_applied = true;
        bonuses[i].effect_result = { targetPenaltyMain, userPenalty };
        bonuses[i].effect_applied_at = new Date().toISOString();
        break;
      }
      default:
        // Les autres bonus (marquage, malediction, kamikaze, etc.) n'affectent pas
        // les joueurs actifs dans le challenge principal
        break;
    }
  }

  // Malédiction (règles L54) : à chaque round de la saison où la cible est
  // encore en lice, 15 % de son D+ du round lui est retiré ; le lanceur le gagne
  // au challenge des éliminés (effect_result.rounds, lu par maledictionGains).
  if (l54) {
    const data = await loadFrozenResults();
    for (let i = 0; i < bonuses.length; i++) {
      const bonus = bonuses[i];
      if (bonus.bonus_id !== 'malediction' || bonus.status !== 'used' || bonus.used_in_round == null) continue;
      if (Number(bonus.used_in_round) > Number(roundNumber)) continue;
      if (Number(data.rounds?.[String(bonus.elimination_round)]?.seasonNumber) !== Number(options.seasonNumber)) continue;
      const target = ranking.find(e => e.id === normalizeId(bonus.target_athlete_id));
      if (!target) continue;
      const raw = roundActivities
        .filter(a => normalizeId(a.athlete_id || a.athlete?.id) === target.id)
        .reduce((s, a) => s + (a.total_elevation_gain || 0), 0);
      const amount = Math.round(raw * EditionRules.BONUSES.maledictionShare);
      if (amount > 0) {
        target.elevation = Math.max(0, target.elevation - amount);
        target.maledictionReceived = { by: bonus.athlete_name, amount };
      }
      const rounds = { ...(bonus.effect_result?.rounds || {}), [String(roundNumber)]: amount };
      bonuses[i].effect_result = { rounds, total: Object.values(rounds).reduce((s, x) => s + x, 0) };
      bonuses[i].effect_applied_at = new Date().toISOString();
    }
  }

  // Sauvegarder les résultats d'effets dans bonuses.json
  try {
    await fs.writeFile(currentEdition().paths.bonuses, JSON.stringify(bonuses, null, 2), 'utf8');
  } catch (e) {
    console.warn('Impossible de sauvegarder bonuses.json après application:', e.message);
  }
}

/**
 * Applique les effets des jokers sur le classement.
 * Règles L54 (config.rules) : public/shared/edition-rules.js, mêmes effets que
 * les pages ; sinon règles d'origine ci-dessous, inchangées.
 */
function applyJokerEffects(ranking, activeJokers, activities, athletes, config = null) {
  if (EditionRules.isActive(config)) {
    applyJokerEffectsL54(ranking, activeJokers, activities);
    return;
  }
  // Sabotages (-30%)
  activeJokers.filter(j => j.joker_id === 'sabotage').forEach(joker => {
    const target = ranking.find(e => e.id === String(joker.target_athlete_id));
    if (target) {
      const penalty = Math.round(target.originalElevation * 0.3);
      target.elevation = Math.max(0, target.elevation - penalty);
      target.sabotageReceived = { by: joker.athlete_name, amount: penalty };
    }
  });

  // Vols (meilleure activité)
  activeJokers.filter(j => j.joker_id === 'voleur').forEach(joker => {
    const target = ranking.find(e => e.id === String(joker.target_athlete_id));
    const thief = ranking.find(e => e.id === String(joker.athlete_id));

    if (target && thief) {
      const targetActivities = activities.filter(a =>
        String(a.athlete?.id || a.athlete_id) === target.id
      );

      if (targetActivities.length > 0) {
        const bestActivity = targetActivities.reduce((best, curr) =>
          (curr.total_elevation_gain || 0) > (best.total_elevation_gain || 0) ? curr : best
        );

        const stolen = Math.round(bestActivity.total_elevation_gain || 0);
        target.elevation = Math.max(0, target.elevation - stolen);
        thief.elevation += stolen;

        target.theftReceived = { by: joker.athlete_name, amount: stolen, activity: bestActivity.name };
        thief.theftDone = { from: target.name, amount: stolen, activity: bestActivity.name };
      }
    }
  });

  // Multiplicateurs (x1.5)
  activeJokers.filter(j => j.joker_id === 'multiplicateur').forEach(joker => {
    const participant = ranking.find(e => e.id === String(joker.athlete_id));
    if (participant) {
      const bonus = Math.round(participant.elevation * 0.5);
      participant.elevation += bonus;
      participant.multiplierBonus = bonus;
    }
  });

  // Boucliers
  activeJokers.filter(j => j.joker_id === 'bouclier').forEach(joker => {
    const participant = ranking.find(e => e.id === String(joker.athlete_id));
    if (participant) {
      participant.hasShield = true;
    }
  });
}

/** Jokers aux règles L54 : effets calculés par EditionRules.applyJokers, notés comme avant. */
function applyJokerEffectsL54(ranking, activeJokers, activities) {
  const effects = EditionRules.applyJokers(
    ranking,
    activeJokers.map(j => ({ type: j.joker_id, userId: j.athlete_id, userName: j.athlete_name, targetId: j.target_athlete_id })),
    activities.map(a => ({ id: a.id, athleteId: String(a.athlete?.id || a.athlete_id), elevation: a.total_elevation_gain || 0, name: a.name }))
  );
  const entry = id => ranking.find(e => String(e.id) === String(id));
  for (const fx of effects) {
    if (fx.type === 'sabotage') {
      const t = entry(fx.toId);
      const prev = t.sabotageReceived;
      t.sabotageReceived = { by: prev ? `${prev.by}, ${fx.byName}` : fx.byName, amount: (prev?.amount || 0) + fx.amount };
    } else if (fx.type === 'voleur') {
      entry(fx.byId).theftDone = { from: fx.toName, amount: fx.amount, activity: fx.activity };
      if (fx.amount > 0) entry(fx.toId).theftReceived = { by: fx.byName, amount: fx.amount, activity: fx.activity };
    } else if (fx.type === 'multiplicateur') {
      entry(fx.byId).multiplierBonus = fx.amount;
    } else if (fx.type === 'bouclier') {
      entry(fx.byId).hasShield = true;
    }
  }
}

// ============================================
// API PUBLIQUE
// ============================================

/**
 * Récupère tous les résultats figés
 */
async function getAllFrozenResults() {
  return await loadFrozenResults();
}

/**
 * Récupère les résultats d'un round spécifique
 */
async function getFrozenRoundResult(roundNumber) {
  const data = await loadFrozenResults();
  return data.rounds[String(roundNumber)] || null;
}

/**
 * Fige les résultats d'un round (ANCIENNE MÉTHODE - recalcule)
 */
async function freezeRoundResults(roundNumber, activities, athletes, jokerUsage, config) {
  const data = await loadFrozenResults();

  if (data.rounds[String(roundNumber)]?.frozen) {
    console.log(`Round ${roundNumber} déjà figé`);
    return data.rounds[String(roundNumber)];
  }

  const results = await calculateRoundResults(
    roundNumber,
    activities,
    athletes,
    jokerUsage,
    config,
    data.rounds
  );

  await settleRoundJokersAndBonuses(roundNumber, results, activities, config, data.rounds);

  data.rounds[String(roundNumber)] = results;
  await saveFrozenResults(data);

  console.log(`Round ${roundNumber} figé (calculé): ${results.eliminations.length} éliminé(s)`);

  // Saison Deadline : recaler les rounds suivants sur les éliminations réelles
  try {
    await replanDeadlineSeason(athletes, config);
  } catch (e) {
    console.warn(`Replanification Deadline après R${roundNumber}:`, e.message);
  }

  // Générer automatiquement les choix de bonus pour le meilleur éliminé.
  // EXCEPTION saison team : pas de bonus éphémère pour les éliminés de la
  // finale principale R4 (règle métier : "Les 6 finalistes (R4) entrent au
  // R5 sans avoir reçu de bonus éphémère du R4"). On skip aussi pour le R5.
const isNoBonusRound = results.specialRule === 'no_bonus';
  const skipBonusGen = results.isFinalePrincipale === true
    || results.teamFinalRound === true
    || isNoBonusRound;
  if (!skipBonusGen && results.eliminations && results.eliminations.length >= 2) {
    try {
      const generated = await generateBonusChoiceForBestEliminated(results.eliminations, roundNumber, {
        config, seasonNumber: results.seasonNumber, roundInSeason: results.roundInSeason, roundsInSeason: results.roundsInSeason
      });
      if (generated) {
        // Persisté pour pouvoir vérifier après coup qui a reçu un choix
        results.bonusChoiceGenerated = generated;
        await saveFrozenResults(data);
      }
    } catch (e) {
      console.warn(`Erreur génération choix bonus round ${roundNumber}:`, e.message);
    }
  }

  // Si on vient de figer la finale d'une saison, figer le challenge éliminés.
  // Détection : il ne reste qu'1 athlète actif après les éliminations de ce round.
  // (le nombre de rounds par saison varie selon les éliminations cumulées —
  //  règles spéciales handicap, multi-éliminations pour inactivité, etc.)
  try {
    const isTeamRound = results.seasonType === 'team' || isTeamSeason(results.seasonNumber);
    let shouldFreezeSeason = false;

if (isTeamRound) {
      shouldFreezeSeason = results.teamFinalRound === true;
    } else {
      // Cas 1 : la saison se termine "naturellement" quand il reste ≤ 1 survivant
      const activeAtStart = results.activeParticipants?.length || 0;
      const eliminatedThisRound = results.eliminations?.length || 0;
      const survivors = activeAtStart - eliminatedThisRound;
      const naturalEnd = activeAtStart > 0 && survivors <= 1;

      // Cas 2 : la saison est forcée en finale par la config admin (round_configs.json)
      // Utile pour les finales à plusieurs joueurs sans élimination (ex: R31 saison 5).
      let forcedFinale = false;
      try {
        const roundConfig = await roundConfigs.getRoundConfig(results.roundNumber);
        forcedFinale = roundConfig?.type === 'finale';
      } catch (e) {
        console.warn(`Erreur lecture config round ${results.roundNumber}:`, e.message);
      }

      shouldFreezeSeason = naturalEnd || forcedFinale;
    }

    if (shouldFreezeSeason) {
      const elimChallengeFrozen = await freezeEliminatedChallengeForSeason(
        results.seasonNumber,
        {}
      );
      if (elimChallengeFrozen?.success) {
        console.log(
          `Auto-freeze challenge éliminés saison ${results.seasonNumber} ` +
          `(${elimChallengeFrozen.ranking.length} athlètes, ${elimChallengeFrozen.archivedBonuses || 0} bonus archivés)`
        );
        results.eliminatedChallengeFrozen = elimChallengeFrozen;
      }
    }
  } catch (e) {
    console.warn(`Erreur auto-freeze challenge éliminés saison ${results.seasonNumber}:`, e.message);
  }

  return results;
}

// ============================================
// JOKERS RENDUS, MARQUAGE, PIÈGE (au gel d'un round)
// ============================================

/**
 * Rend des jokers à leurs joueurs : l'utilisation est retirée de
 * jokers_usage.json, le stock se recalcule tout seul (serveur et pages).
 */
async function refundJokers(predicate, reason) {
  const removed = [];
  await safeModifyJSON(currentEdition().paths.jokers, raw => {
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.usage) ? raw.usage : []);
    const kept = list.filter(j => {
      if (j.status === 'active' && predicate(j)) { removed.push(j); return false; }
      return true;
    });
    return Array.isArray(raw) || !raw ? kept : { ...raw, usage: kept };
  });
  removed.forEach(j => console.log(`Joker rendu (${reason}) : ${j.joker_id} de ${j.athlete_name}, round ${j.round_number}`));
  return removed;
}

/**
 * La finale est-elle prévisible pour ce round ? Config admin 'finale', ou au
 * plus finalistsCount joueurs encore en lice (même règle que le calcul).
 * Sert à refuser un bouclier joué ou programmé sur une finale.
 */
async function isFinaleRoundPredicted(roundNumber, config) {
  const cfg = await roundConfigs.getRoundConfig(roundNumber);
  if (cfg?.type === 'finale') return true;
  const data = await loadFrozenResults();
  const prevKey = Object.keys(data.rounds || {}).map(Number)
    .filter(n => n < roundNumber && data.rounds[String(n)]?.frozen)
    .sort((a, b) => b - a)[0];
  if (prevKey == null) return false;
  const prev = data.rounds[String(prevKey)];
  if (seasonEndedAfter(prev)) return false;
  if (isTeamSeason(prev.seasonNumber) || isDeadlineSeason(prev.seasonNumber)) return false;
  const perRound = Number(config?.eliminationsPerRound) || 2;
  const remaining = (prev.activeParticipants?.length || 0) - (prev.eliminations?.length || 0)
    - perRound * (roundNumber - prevKey - 1);
  return remaining > 0 && remaining <= (Number(config?.finalistsCount) || 1);
}

/**
 * Après le calcul d'un round, avant son enregistrement :
 *  - jokers sans effet rendus : tous sur un round D+ pur, le bouclier en finale ;
 *  - Marquage : réussi si la cible est réellement éliminée à ce round ;
 *  - It's a TRAP ! : le prochain éliminé à la dernière place donne le D+ de sa
 *    dernière activité du round (copie). Sans activité, le piège reste posé.
 */
async function settleRoundJokersAndBonuses(roundNumber, results, activities, config, previousRounds) {
  const key = j => `${j.athleteId ?? j.athlete_id}|${j.jokerId ?? j.joker_id}`;

  // 1. Jokers rendus
  try {
    const noBonus = results.specialRule === 'no_bonus';
    const finale = results.isFinalePrincipale === true;
    if (noBonus || finale) {
      const reason = noBonus ? 'round D+ pur' : 'bouclier en finale';
      const refunded = await refundJokers(
        j => Number(j.round_number) === Number(roundNumber) && (noBonus || j.joker_id === 'bouclier'), reason);
      if (refunded.length) {
        const keys = new Set(refunded.map(key));
        results.jokersUsed = (results.jokersUsed || []).filter(j => !keys.has(key(j)));
        results.jokersRefunded = refunded.map(j => ({
          athleteId: String(j.athlete_id), athleteName: j.athlete_name, jokerId: j.joker_id, reason: noBonus ? 'no_bonus' : 'finale'
        }));
      }
    }
  } catch (e) {
    console.warn(`Round ${roundNumber} : jokers à rendre non traités :`, e.message);
  }

  // 2 et 3. Marquage et piège, dans bonuses.json
  try {
    const eliminated = results.isFinalePrincipale && results.eliminatedTeam?.members
      ? results.eliminatedTeam.members : (results.eliminations || []);
    const elimIds = new Set(eliminated.map(e => String(e.id)));
    (results.ranking || []).forEach(e => { if (e.isWinner) elimIds.delete(String(e.id)); });

    // Victime du piège : l'éliminé à la dernière place (pas en finale Équipes)
    let victim = null;
    if (!results.teamFinalRound && (results.eliminations || []).length) {
      victim = [...results.eliminations].sort((a, b) => (b.position || 0) - (a.position || 0))[0];
    }
    let victimActivity = null;
    if (victim) {
      const { start, end } = getRoundDates(roundNumber, config);
      const endOf = a => new Date(a.start_date).getTime() + (a.elapsed_time || 0) * 1000;
      const acts = (activities || []).filter(a =>
        String(a.athlete?.id || a.athlete_id) === String(victim.id) && !a.excluded
        && isValidSport(a.sport_type || a.type)
        && endOf(a) >= start.getTime() && endOf(a) <= end.getTime());
      victimActivity = acts.sort((a, b) => endOf(b) - endOf(a))[0] || null;
    }
    const seasonOf = b => b.season_number != null ? Number(b.season_number)
      : Number(previousRounds?.[String(b.elimination_round)]?.seasonNumber);

    const touched = [];
    await safeModifyJSON(currentEdition().paths.bonuses, list => {
      if (!Array.isArray(list)) return list;
      for (const b of list) {
        if (b.bonus_id === 'marquage' && Number(b.used_in_round) === Number(roundNumber)) {
          const hit = elimIds.has(String(b.target_athlete_id));
          b.effect_applied = true;
          b.effect_result = {
            targetId: String(b.target_athlete_id), targetName: b.target_athlete_name,
            targetEliminated: hit, pointsAwarded: hit ? 1 : 0, calculatedInRound: roundNumber
          };
          b.effect_applied_at = new Date().toISOString();
          touched.push(b);
        }
        if (b.bonus_id === 'trap' && victim && victimActivity
            && ['active', 'used'].includes(b.status)
            && !b.effect_result?.elevation_gained && !b.effect_result?.triggeredBy
            && Number(b.elimination_round) < Number(roundNumber)
            && seasonOf(b) === Number(results.seasonNumber)
            && String(b.athlete_id) !== String(victim.id)) {
          const amount = Math.round(victimActivity.total_elevation_gain || 0);
          if (amount <= 0) continue;
          b.status = 'used';
          b.used_in_round = roundNumber;
          b.target_athlete_id = String(victim.id);
          b.target_athlete_name = victim.name;
          b.effect_applied = true;
          b.effect_result = {
            trapSet: true, triggeredBy: victim.name, victim_name: victim.name,
            triggeredByActivity: victimActivity.name, stolenElevation: amount,
            elevation_gained: amount, triggeredInRound: roundNumber
          };
          b.effect_applied_at = new Date().toISOString();
          touched.push(b);
          console.log(`Piège de ${b.athlete_name} déclenché par ${victim.name} : +${amount} m`);
        }
      }
      return list;
    });

    // Le round enregistre la version à jour de ces bonus
    if (touched.length) {
      const same = (a, b) => (a.id && a.id === b.id)
        || (a.bonus_id === b.bonus_id && String(a.athlete_id) === String(b.athlete_id) && Number(a.elimination_round) === Number(b.elimination_round));
      const used = (results.bonusesUsed || []).filter(u => !touched.some(t => same(u, t)));
      results.bonusesUsed = [...used, ...touched.map(t => ({ ...t }))];
    }
  } catch (e) {
    console.warn(`Round ${roundNumber} : Marquage et piège non traités :`, e.message);
  }
}

/**
 * Vérifie et fige automatiquement les rounds terminés
 */
async function autoFreezeCompletedRounds(activities, athletes, jokerUsage, config) {
  const now = Date.now();
  const data = await loadFrozenResults();
  const frozenRounds = [];

  // Un round est "terminé" dès que l'instant présent dépasse sa borne de fin
  // (getRoundDates(r).end = 23:59:59.999 du dernier jour). On utilise EXACTEMENT
  // la même borne que le rattachement des activités : le trigger de freeze est
  // donc aligné sur la vraie fin du round, et non sur un floor-division ancré à
  // minuit UTC (qui décalait le déclenchement d'une heure côté Europe/Paris et
  // faisait attendre le lendemain matin).
  const MAX_ROUNDS = 500; // garde-fou (≈ 73 rounds/an)
  for (let r = 1; r <= MAX_ROUNDS; r++) {
    if (isRoundAfterEditionEnd(r, config)) break; // l'édition est finie : plus aucun round après sa date de fin
    const roundEnd = getRoundDates(r, config).end.getTime();
    if (roundEnd >= now) break; // ce round n'est pas encore terminé → les suivants non plus
    if (!data.rounds[String(r)]?.frozen) {
      const result = await freezeRoundResults(r, activities, athletes, jokerUsage, config);
      frozenRounds.push(result);
    }
  }

  return frozenRounds;
}

/**
 * Recalcule le classement annuel basé sur les résultats figés
 */
async function calculateYearlyStandings(athletes) {
  const data = await loadFrozenResults();
  const standings = {};

  athletes.forEach(a => {
    standings[String(a.id)] = {
      id: String(a.id),
      name: a.name,
      totalMainPoints: 0,
      totalEliminatedPoints: 0,
      totalPoints: 0,
      wins: 0,
      seasonsPlayed: 0
    };
  });

  Object.values(data.rounds).forEach(round => {
    if (!round.frozen) return;

    round.ranking.forEach(entry => {
      if (standings[entry.id]) {
        standings[entry.id].totalMainPoints += entry.mainPoints || 0;
        if (entry.isWinner) {
          standings[entry.id].wins++;
        }
      }
    });
  });

  const standingsArray = Object.values(standings);
  standingsArray.sort((a, b) => b.totalPoints - a.totalPoints || b.wins - a.wins);
  standingsArray.forEach((e, i) => e.rank = i + 1);

  return standingsArray;
}

/**
 * Réinitialise tous les résultats figés (ATTENTION!)
 */
async function resetAllFrozenResults() {
  await saveFrozenResults({ version: "1.0", rounds: {}, lastUpdated: null });
  console.log('Tous les résultats figés ont été supprimés');
}

/**
 * Vérifie si un round est figé
 */
async function isRoundFrozen(roundNumber) {
  const data = await loadFrozenResults();
  return !!data.rounds[String(roundNumber)]?.frozen;
}

/**
 * Défige un round spécifique (admin only)
 */
async function unfreezeRound(roundNumber) {
  const data = await loadFrozenResults();
  if (data.rounds[String(roundNumber)]) {
    delete data.rounds[String(roundNumber)];
    await saveFrozenResults(data);
    console.log(`Round ${roundNumber} défigé`);
    return true;
  }
  return false;
}

// ============================================
// PHASE 2 : CHALLENGE ÉLIMINÉS FIGÉ PAR SAISON
// ============================================

/**
 * Charge les activités d'une ligue depuis le fichier JSON.
 * Retourne [] si le fichier n'existe pas.
 */
async function loadLeagueActivities(leagueId) {
  try {
    const parsed = await require('./store').getStore().readActivities(leagueId);
    // Le fichier peut être soit un tableau direct, soit { activities: [...] }
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.activities)) return parsed.activities;
    return [];
  } catch (e) {
    return [];
  }
}

/**
 * Charge tous les bonus (status "used" ou autre) depuis bonuses.json.
 */
async function loadAllBonuses() {
  try {
    const raw = await fs.readFile(currentEdition().paths.bonuses, 'utf8');
    const all = JSON.parse(raw);
    return Array.isArray(all) ? all : [];
  } catch {
    return [];
  }
}

/**
 * Récupère la liste des éliminés d'une saison depuis les rounds figés.
 * Format de sortie compatible avec computeEliminatedChallengeRankingForSeason :
 *   [{ id, name, eliminatedRound (GLOBAL), eliminatedSeason }]
 */
function getEliminatedListFromFrozenRounds(frozenRoundsMap, seasonNumber) {
  const out = [];
  const seenIds = new Set();
  // Itérer dans l'ordre croissant des rounds pour avoir le bon elimination_round (le premier)
  const keys = Object.keys(frozenRoundsMap)
    .map(k => Number(k))
    .filter(n => !Number.isNaN(n))
    .sort((a, b) => a - b);

  for (const roundNumber of keys) {
    const round = frozenRoundsMap[String(roundNumber)];
    if (!round || !round.frozen) continue;
    if (Number(round.seasonNumber) !== Number(seasonNumber)) continue;
    if (!Array.isArray(round.eliminations)) continue;

    for (const elim of round.eliminations) {
      const id = String(elim.id);
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      out.push({
        id,
        name: elim.name,
        eliminatedRound: roundNumber,
        eliminatedSeason: seasonNumber
      });
    }
  }
  return out;
}

/**
 * Calcule la plage de dates d'une saison à partir des rounds figés.
 * Fallback si aucun round figé : renvoie les dates du 1er et dernier round
 * attendus pour la saison (basé sur CHALLENGE_CONFIG).
 */
function getSeasonDatesFromFrozen(frozenRoundsMap, seasonNumber) {
  const seasonRounds = Object.values(frozenRoundsMap || {})
    .filter(r => r && Number(r.seasonNumber) === Number(seasonNumber));

  if (seasonRounds.length > 0) {
    const starts = seasonRounds
      .map(r => r.dates?.start ? new Date(r.dates.start) : null)
      .filter(d => d && !Number.isNaN(d.getTime()));
    const ends = seasonRounds
      .map(r => r.dates?.end ? new Date(r.dates.end) : null)
      .filter(d => d && !Number.isNaN(d.getTime()));
    if (starts.length && ends.length) {
      return {
        start: new Date(Math.min(...starts.map(d => d.getTime()))),
        end: new Date(Math.max(...ends.map(d => d.getTime())))
      };
    }
  }
  // Fallback : rien de figé → on ne peut pas calculer
  return null;
}

// Bonus dont l'effet court sur toute la saison et se résout à sa clôture
// (par opposition aux éphémères ciblés, consommés dans un round précis).
const SEASONAL_BONUS_IDS = new Set(['second_souffle', 'trap', 'duel', 'brouillard']);

/**
 * Archive et purge les bonus d'une saison qu'on est en train de clôturer.
 *
 * Deux traitements, dans cet ordre :
 *
 *  1. ARCHIVAGE — les bonus saisonniers encore 'active'/'chosen' voient leur
 *     effet figé (`effect_result.frozenAtSeasonClose`) à partir du ranking qui
 *     vient d'être calculé, et passent en 'used'. C'est ce qui empêche leur
 *     recalcul lors des saisons suivantes.
 *  2. PURGE — règle : « si le bonus n'est pas choisi ou pas utilisé à la fin de
 *     la saison, il disparaît ».
 *       - Cas 1 : bonus 'available' (choisi mais jamais utilisé) → 'expired'.
 *       - Cas 2 : pending_bonus_choices jamais validé → entrée supprimée.
 *
 * Les bonus restent physiquement dans bonuses.json (registre « déjà reçu »,
 * cf. generateBonusChoiceForBestEliminated) : c'est leur statut + season_number
 * qui les neutralise, et les lecteurs filtrent dessus.
 *
 * Écrit bonuses.json et pending_bonus_choices.json.
 *
 * @param {number} seasonNumber
 * @param {Object} frozenRoundsMap - data.rounds, pour rattacher un bonus à la saison
 * @param {Array} ranking - classement calculé de la saison (peut être sans bonusEffects)
 * @param {Array} bonusesCache - contenu de bonuses.json
 * @returns {Promise<{archivedBonuses: Array, purgeLog: Object}>}
 */
async function archiveAndPurgeSeasonBonuses(seasonNumber, frozenRoundsMap, ranking, bonusesCache) {
  // Un bonus appartient à la saison N si son elimination_round tombe dans un
  // round dont seasonNumber === N.
  const elimRoundsBySeason = new Set();
  for (const [k, r] of Object.entries(frozenRoundsMap || {})) {
    if (r && Number(r.seasonNumber) === Number(seasonNumber)) {
      elimRoundsBySeason.add(Number(k));
    }
  }

  const updatedBonusesLive = [...(bonusesCache || [])];
  const archivedBonuses = []; // pour seasonBonuses[N]
  const purgeLog = { expiredBonuses: [], purgedPendingChoices: [] };
  const rankingList = Array.isArray(ranking) ? ranking : [];

  // ============================================================
  // 1. ARCHIVAGE DES BONUS DE LA SAISON
  // ============================================================
  for (let i = 0; i < updatedBonusesLive.length; i++) {
    const bonus = updatedBonusesLive[i];
    const elimRound = Number(bonus.elimination_round);
    if (!elimRoundsBySeason.has(elimRound)) continue; // pas de cette saison

    // Pour les bonus saisonniers (second_souffle / trap / duel / brouillard) qui sont
    // encore "active" ou "chosen" (pas encore résolus), on calcule leur effet final.
    let nextEffectResult = bonus.effect_result;
    let nextStatus = bonus.status;

    if (SEASONAL_BONUS_IDS.has(bonus.bonus_id) &&
        (bonus.status === 'active' || bonus.status === 'chosen')) {
      // Retrouver l'entrée de ranking pour cet athlète pour récupérer le détail calculé
      const entry = rankingList.find(e => String(e.id) === String(bonus.athlete_id));
      const detail = entry?.bonusEffects?.details?.find(d => {
        if (bonus.bonus_id === 'second_souffle') return d.type === 'second_souffle';
        if (bonus.bonus_id === 'trap') return d.type === 'trap_gain';
        if (bonus.bonus_id === 'duel') return d.type === 'duel';
        if (bonus.bonus_id === 'brouillard') return d.type === 'brouillard';
        return false;
      });
      if (bonus.bonus_id === 'duel') {
        // Duel : celui des deux co-éliminés qui a le plus de D+ depuis
        // l'élimination gagne +1 pt au classement général. Égalité = aucun point.
        const target = rankingList.find(e => String(e.id) === String(bonus.target_athlete_id));
        const mine = Number(entry?.totalElevation) || 0;
        const theirs = Number(target?.totalElevation) || 0;
        const won = !!target && mine > theirs;
        nextEffectResult = {
          amount: 0,
          myElevation: mine,
          targetElevation: theirs,
          won,
          pointsAwarded: won ? 1 : 0,
          appliedAt: new Date().toISOString(),
          frozenAtSeasonClose: true
        };
      } else if (detail) {
        nextEffectResult = {
          amount: detail.amount || 0,
          activityName: detail.activityName || null,
          appliedAt: new Date().toISOString(),
          frozenAtSeasonClose: true
        };
      } else {
        // Pas d'effet calculé (ex: l'athlète n'a pas eu d'activité dans la fenêtre,
        // ou saison équipes dont le ranking ne porte pas de bonusEffects)
        nextEffectResult = {
          amount: 0,
          activityName: null,
          appliedAt: new Date().toISOString(),
          frozenAtSeasonClose: true,
          noEffect: true
        };
      }
      nextStatus = 'used';
    }

    // Marquer le bonus à jour avec season_number et effet
    updatedBonusesLive[i] = {
      ...bonus,
      status: nextStatus,
      season_number: Number(seasonNumber),
      effect_result: nextEffectResult,
      effect_applied: true,
      effect_applied_at: bonus.effect_applied_at || new Date().toISOString()
    };

    // Copie pour archive
    archivedBonuses.push({ ...updatedBonusesLive[i] });
  }

  // ============================================================
  // 2. PURGE DES BONUS NON UTILISÉS À LA FIN DE LA SAISON
  // ============================================================

  // Cas 1 : expirer les bonus 'available' (choisis mais non utilisés).
  // Un saisonnier déjà passé en 'used' par l'archivage est ignoré ici, mais un
  // saisonnier resté 'available' (jamais auto-activé) doit bien être expiré :
  // le test porte donc sur le statut, pas sur l'appartenance à SEASONAL_BONUS_IDS.
  for (let i = 0; i < updatedBonusesLive.length; i++) {
    const b = updatedBonusesLive[i];
    if (!elimRoundsBySeason.has(Number(b.elimination_round))) continue;
    if (b.status === 'available') {
      updatedBonusesLive[i] = {
        ...b,
        status: 'expired',
        season_number: Number(seasonNumber),
        effect_applied: false,
        expired_at: new Date().toISOString(),
        expired_reason: 'season_closed_unused'
      };
      purgeLog.expiredBonuses.push({
        bonus_id: b.bonus_id,
        athlete_id: b.athlete_id,
        athlete_name: b.athlete_name,
        elimination_round: b.elimination_round
      });
      // Remplacer la copie archivée à l'étape 1 (sinon le bonus y figure deux fois)
      const archivedIdx = archivedBonuses.findIndex(x => x.id && x.id === b.id);
      if (archivedIdx >= 0) archivedBonuses[archivedIdx] = { ...updatedBonusesLive[i] };
      else archivedBonuses.push({ ...updatedBonusesLive[i] });
    }
  }

  // Cas 2 : purger les pending_bonus_choices non validés pour cette saison
  try {
    const PENDING_FILE = currentEdition().paths.pendingBonusChoices;
    const pendingRaw = await fs.readFile(PENDING_FILE, 'utf8').catch(() => '{}');
    const pending = JSON.parse(pendingRaw || '{}');
    let pendingChanged = false;

    for (const [athleteId, p] of Object.entries(pending)) {
      const elimRound = Number(p?.elimination_round);
      if (elimRoundsBySeason.has(elimRound)) {
        purgeLog.purgedPendingChoices.push({
          athlete_id: athleteId,
          athlete_name: p.athlete_name,
          elimination_round: elimRound,
          choices: p.choices
        });
        delete pending[athleteId];
        pendingChanged = true;
      }
    }

    if (pendingChanged) {
      await fs.writeFile(PENDING_FILE, JSON.stringify(pending, null, 2), 'utf8');
    }
  } catch (e) {
    console.warn(`Impossible de purger pending_bonus_choices pendant freeze saison ${seasonNumber}:`, e.message);
  }

  if (purgeLog.expiredBonuses.length || purgeLog.purgedPendingChoices.length) {
    console.log(
      `Purge saison ${seasonNumber}: ` +
      `${purgeLog.expiredBonuses.length} bonus expiré(s), ` +
      `${purgeLog.purgedPendingChoices.length} pending choice(s) supprimé(s)`
    );
  }

  // Sauvegarder bonuses.json (live) avec les nouveaux statuts
  try {
    await fs.writeFile(currentEdition().paths.bonuses, JSON.stringify(updatedBonusesLive, null, 2), 'utf8');
  } catch (e) {
    console.warn(`Impossible d'écrire ${currentEdition().paths.bonuses} pendant freeze saison ${seasonNumber}:`, e.message);
  }

  return { archivedBonuses, purgeLog };
}

/**
 * Fige le classement final du challenge des éliminés pour une saison donnée
 * et l'enregistre dans frozen_results.eliminatedChallengeRankings[seasonNumber].
 *
 * @param {number} seasonNumber - Numéro de la saison à figer
 * @param {Object} [options]
 * @param {string} [options.leagueId] - ID de ligue pour charger les activités (défaut : ligue de l'édition en cours)
 * @param {Date} [options.currentDate] - Borne sup du calcul (défaut : now)
 * @param {boolean} [options.force] - Écraser une valeur existante
 * @returns {Object} { success, ranking?, error? }
 */
async function freezeTeamEliminatedChallengeForSeason(seasonNumber, options = {}) {
  const data = await loadFrozenResults();

  // Récupérer tous les rounds de la saison
  const seasonRounds = [];
  for (const [k, r] of Object.entries(data.rounds || {})) {
    if (r && Number(r.seasonNumber) === Number(seasonNumber)) {
      seasonRounds.push({ roundNumber: Number(k), ...r });
    }
  }
  seasonRounds.sort((a, b) => a.roundNumber - b.roundNumber);

  if (seasonRounds.length === 0) {
    return { success: false, error: 'no_rounds_found', seasonNumber };
  }

  // Le ranking final s'appuie sur les D+ cumulés de chaque équipe d'éliminés
  // depuis leur élimination jusqu'à la fin de saison (= R5 inclus = round
  // marqué teamFinalRound: true ou le dernier round figé).
  const seasonStart = seasonRounds[0].dates?.start || seasonRounds[0].startDate;
  const seasonEnd = seasonRounds[seasonRounds.length - 1].dates?.end ||
                    seasonRounds[seasonRounds.length - 1].endDate;

  const leagueId = options.leagueId || currentEdition().leagueId;
  const allActivities = await loadLeagueActivities(leagueId);

  // Pour chaque équipe éliminée, calculer son D+ cumulé depuis l'élimination
  // jusqu'à la fin de saison.
  const eliminatedTeamsData = []; // [{ animal, color, eliminatedRound, members: [{id,name,elev,acts}] }]
  for (const round of seasonRounds) {
    if (!round.eliminatedTeam || round.isFinaleEliminated) continue;
    const team = round.eliminatedTeam;
    const elimEnd = round.dates?.end || round.endDate;
    const elimEndDate = new Date(elimEnd);
    const startMs = elimEndDate.getTime() + 1; // début de la fenêtre = juste après le round d'élimination

    const seasonEndDate = new Date(seasonEnd);
    const endMs = seasonEndDate.getTime();

    const members = team.members.map(m => {
      const acts = allActivities.filter(a => {
        if (String(a.athlete?.id || a.athlete_id) !== String(m.id)) return false;
        if (a.excluded) return false;
        const sport = a.sport_type || a.type;
        if (!isValidSport(sport)) return false;
        const start = new Date(a.start_date).getTime();
        const elapsedMs = (a.elapsed_time || 0) * 1000;
        const t = start + elapsedMs;
        return t >= startMs && t <= endMs;
      });
      const elev = acts.reduce((s, a) => s + (a.total_elevation_gain || 0), 0);
      return {
        id: String(m.id),
        name: m.name,
        elevation: Math.round(elev),
        activitiesCount: acts.length,
        rawElevation: Math.round(elev)
      };
    }).sort((a, b) => b.elevation - a.elevation);

    eliminatedTeamsData.push({
      animal: team.animal,
      color: team.color,
      eliminatedRound: round.roundNumber,
      eliminatedRoundInSeason: round.roundInSeason,
      members,
      totalElevation: members.reduce((s, m) => s + m.elevation, 0)
    });
  }

  // Les équipes finalistes (toutes éliminées au R(N-1)) :
  // Comme TOUTES les équipes ont été éliminées en finale principale, le R5
  // est la fenêtre commune où elles concourent. On ajoute aussi les équipes
  // finalistes à eliminatedTeamsData. Mais leur composition n'est pas dans
  // round.eliminatedTeam (un seul team y est stocké). On la récupère depuis
  // round.teams[*] du round finale principale.
  const finalRound = seasonRounds.find(r => r.isFinalePrincipale);
  if (finalRound && Array.isArray(finalRound.teams)) {
    for (const t of finalRound.teams) {
      // Ne pas re-traiter eliminatedTeam déjà ajouté ci-dessus
      if (eliminatedTeamsData.find(et =>
        et.animal?.id === t.animal?.id &&
        et.eliminatedRound === finalRound.roundNumber)) continue;

      const elimEnd = finalRound.dates?.end || finalRound.endDate;
      const startMs = new Date(elimEnd).getTime() + 1;
      const endMs = new Date(seasonEnd).getTime();

      const members = t.members.map(m => {
        const acts = allActivities.filter(a => {
          if (String(a.athlete?.id || a.athlete_id) !== String(m.id)) return false;
          if (a.excluded) return false;
          const sport = a.sport_type || a.type;
          if (!isValidSport(sport)) return false;
          const start = new Date(a.start_date).getTime();
          const elapsedMs = (a.elapsed_time || 0) * 1000;
          const at = start + elapsedMs;
          return at >= startMs && at <= endMs;
        });
        const elev = acts.reduce((s, a) => s + (a.total_elevation_gain || 0), 0);
        return {
          id: String(m.id),
          name: m.name,
          elevation: Math.round(elev),
          activitiesCount: acts.length,
          rawElevation: Math.round(elev)
        };
      }).sort((a, b) => b.elevation - a.elevation);

      eliminatedTeamsData.push({
        animal: t.animal,
        color: t.color,
        eliminatedRound: finalRound.roundNumber,
        eliminatedRoundInSeason: finalRound.roundInSeason,
        members,
        totalElevation: members.reduce((s, m) => s + m.elevation, 0)
      });
    }
  }

  // Trier les équipes par D+ total cumulé décroissant (la 1ère = meilleure équipe d'éliminés)
  eliminatedTeamsData.sort((a, b) => b.totalElevation - a.totalElevation);

  // Construire le ranking individuel selon le barème team éliminés
  const ranking = [];
  let position = 1;
  eliminatedTeamsData.forEach((team, teamIdx) => {
    const teamRank = teamIdx + 1; // 1 = meilleure
    team.members.forEach((m, posInTeam) => {
      const positionInTeam = posInTeam + 1; // 1 = meilleur contributeur de l'équipe
      const points = getTeamEliminatedPoints(teamRank, positionInTeam);
      ranking.push({
        participant: { id: m.id, name: m.name },
        id: m.id,
        name: m.name,
        teamRank,
        teamAnimal: team.animal,
        teamColor: team.color,
        positionInTeam,
        position: position++,
        totalElevation: m.elevation,
        rawElevation: m.rawElevation,
        activityCount: m.activitiesCount,
        eliminatedRound: team.eliminatedRound,
        eliminatedRoundInSeason: team.eliminatedRoundInSeason,
        points,
        bonusEffects: { gained: 0, lost: 0, details: [] }
      });
    });
  });

  // Archivage + purge des bonus de la saison, comme pour une saison standard.
  // Le ranking team ne porte pas de bonusEffects calculés : les saisonniers
  // encore actifs sont donc figés avec `noEffect: true`. L'essentiel est qu'ils
  // reçoivent un season_number et un statut terminal, sans quoi ils resteraient
  // 'active' indéfiniment et seraient réappliqués aux saisons suivantes.
  const teamBonusesCache = await loadAllBonuses();
  const { archivedBonuses, purgeLog } = await archiveAndPurgeSeasonBonuses(
    seasonNumber, data.rounds || {}, ranking, teamBonusesCache
  );

  data.eliminatedChallengeRankings[String(seasonNumber)] = {
    frozenAt: new Date().toISOString(),
    seasonNumber,
    seasonType: 'team',
    ranking,
    teams: eliminatedTeamsData,
    bonusesCount: archivedBonuses.length,
    purgeLog
  };

  if (!data.seasonBonuses) data.seasonBonuses = {};
  data.seasonBonuses[String(seasonNumber)] = archivedBonuses;
  data.lastUpdated = new Date().toISOString();
  await saveFrozenResults(data);

  console.log(`Challenge éliminés saison ${seasonNumber} (TEAM) figé : ${ranking.length} athlète(s) répartis en ${eliminatedTeamsData.length} équipes`);

  return {
    success: true,
    seasonNumber,
    seasonType: 'team',
    ranking,
    teams: eliminatedTeamsData,
    archivedBonuses: archivedBonuses.length,
    purgeLog,
    frozenAt: data.eliminatedChallengeRankings[String(seasonNumber)].frozenAt
  };
}

/**
 * Calcule et fige le classement final du challenge des éliminés pour une saison.
 * Cette fonction est appelée à la fin d'une saison (finale figée).
 * Les saisons team sont déléguées à freezeTeamEliminatedChallengeForSeason.
 *
 * @param {number} seasonNumber - Numéro de la saison à figer
 * @param {Object} [options]
 * @param {string} [options.leagueId] - ID de ligue pour charger les activités (défaut : ligue de l'édition en cours)
 * @param {Date} [options.currentDate] - Borne sup du calcul (défaut : now)
 * @param {boolean} [options.force] - Écraser une valeur existante
 * @returns {Object} { success, ranking?, error? }
 */
async function freezeEliminatedChallengeForSeason(seasonNumber, options = {}) {
  const data = await loadFrozenResults();

  // Vérifier si déjà figé
  if (!data.eliminatedChallengeRankings) data.eliminatedChallengeRankings = {};
  if (data.eliminatedChallengeRankings[String(seasonNumber)] && !options.force) {
    return {
      success: false,
      error: 'already_frozen',
      existing: data.eliminatedChallengeRankings[String(seasonNumber)]
    };
  }

  // BRANCHING SAISON TEAM
  if (isTeamSeason(seasonNumber)) {
    return freezeTeamEliminatedChallengeForSeason(seasonNumber, options);
  }

  // Récupérer la liste des éliminés
  const eliminatedList = getEliminatedListFromFrozenRounds(data.rounds || {}, seasonNumber);
  if (eliminatedList.length === 0) {
    return { success: false, error: 'no_eliminations_found', seasonNumber };
  }

  // Déterminer la plage de dates
  const seasonDates = getSeasonDatesFromFrozen(data.rounds || {}, seasonNumber);
  if (!seasonDates) {
    return { success: false, error: 'season_dates_unavailable', seasonNumber };
  }

  // Charger les activités et les bonus
  const leagueId = options.leagueId || currentEdition().leagueId;
  const activities = await loadLeagueActivities(leagueId);
  const bonusesCache = await loadAllBonuses();
  const seasonBonusesCache = data.seasonBonuses || {};

  // Date courante (par défaut : maintenant)
  const currentDate = options.currentDate || new Date();

  // Calculer le ranking
  const ranking = elimChallenge.computeEliminatedChallengeRankingForSeason({
    seasonNumber,
    activities,
    eliminatedList,
    seasonDates,
    currentDate,
    bonusesCache,
    seasonBonusesCache,
    frozenRoundsMap: data.rounds || {}
  });

  // Archiver (figer les effets saisonniers) puis purger les bonus non utilisés
  const { archivedBonuses, purgeLog } = await archiveAndPurgeSeasonBonuses(
    seasonNumber, data.rounds || {}, ranking, bonusesCache
  );

  // Stocker le ranking + archiver les bonus dans seasonBonuses[N]
  data.eliminatedChallengeRankings[String(seasonNumber)] = {
    frozenAt: new Date().toISOString(),
    seasonNumber,
    ranking,
    bonusesCount: archivedBonuses.length,
    purgeLog
  };

  if (!data.seasonBonuses) data.seasonBonuses = {};
  data.seasonBonuses[String(seasonNumber)] = archivedBonuses;
  data.lastUpdated = new Date().toISOString();

  await saveFrozenResults(data);

  console.log(`Challenge éliminés saison ${seasonNumber} figé : ${ranking.length} athlète(s), ${archivedBonuses.length} bonus archivé(s)`);

  return {
    success: true,
    seasonNumber,
    ranking,
    archivedBonuses: archivedBonuses.length,
    purgeLog,
    frozenAt: data.eliminatedChallengeRankings[String(seasonNumber)].frozenAt
  };
}

/**
 * Défige le classement challenge éliminés d'une saison (admin).
 */
async function unfreezeEliminatedChallengeForSeason(seasonNumber) {
  const data = await loadFrozenResults();
  if (data.eliminatedChallengeRankings && data.eliminatedChallengeRankings[String(seasonNumber)]) {
    delete data.eliminatedChallengeRankings[String(seasonNumber)];
    await saveFrozenResults(data);
    return true;
  }
  return false;
}

// ============================================
// RATTRAPAGE DE PURGE DES BONUS
// ============================================

/**
 * Archive les bonus et choix en attente restés rattachés à une saison déjà
 * close (challenge des éliminés figé) sans être passés par la purge — typiquement
 * une saison figée par script. Idempotent : sans effet si tout est déjà archivé.
 */
async function purgeClosedSeasonBonuses() {
  const data = await loadFrozenResults();
  const closedSeasons = new Set(Object.keys(data.eliminatedChallengeRankings || {}).map(Number));
  const seasonOfRound = (roundNumber) => {
    const season = Number(data.rounds?.[String(roundNumber)]?.seasonNumber);
    return closedSeasons.has(season) ? season : null;
  };

  const now = new Date().toISOString();
  const bonuses = await loadAllBonuses();
  let archived = 0;
  for (let i = 0; i < bonuses.length; i++) {
    const b = bonuses[i];
    if (b.season_number) continue;
    const season = seasonOfRound(b.elimination_round);
    if (!season) continue;

    const updated = { ...b, season_number: season };
    if (b.status === 'available') {
      Object.assign(updated, { status: 'expired', effect_applied: false, expired_at: now, expired_reason: 'season_closed_unused' });
    } else if (b.status === 'active' || b.status === 'chosen') {
      Object.assign(updated, {
        status: 'used',
        effect_applied: true,
        effect_result: b.effect_result || { amount: 0, noEffect: true, frozenAtSeasonClose: true, lateArchive: true }
      });
    }
    bonuses[i] = updated;

    if (!data.seasonBonuses) data.seasonBonuses = {};
    const archive = data.seasonBonuses[String(season)] || (data.seasonBonuses[String(season)] = []);
    if (!archive.some(x => x.id && x.id === updated.id)) archive.push({ ...updated });
    archived++;
  }

  const pendingFile = currentEdition().paths.pendingBonusChoices;
  let pending = {};
  try { pending = JSON.parse(await fs.readFile(pendingFile, 'utf8')); } catch (e) { /* aucun */ }
  let purgedPending = 0;
  for (const [athleteId, p] of Object.entries(pending)) {
    if (seasonOfRound(p?.elimination_round)) {
      delete pending[athleteId];
      purgedPending++;
    }
  }

  if (archived) {
    await fs.writeFile(currentEdition().paths.bonuses, JSON.stringify(bonuses, null, 2), 'utf8');
    await saveFrozenResults(data);
  }
  if (purgedPending) {
    await fs.writeFile(pendingFile, JSON.stringify(pending, null, 2), 'utf8');
  }
  if (archived || purgedPending) {
    console.log(`Rattrapage purge bonus : ${archived} bonus archivé(s), ${purgedPending} choix en attente supprimé(s)`);
  }
  return { archived, purgedPending };
}

// ============================================
// SAISONS DEADLINE : PLANIFICATION DES ROUNDS
// ============================================

/**
 * (Re)planifie les rounds restants de la saison en cours si elle est de type
 * Deadline : écrit durationDays / nbEliminations / type 'finale' dans
 * round_configs.json (source: 'deadline') à partir du prochain round à figer.
 * Appelé après chaque gel, au démarrage et quand l'admin modifie la deadline :
 * les éliminations réelles (règle des 0 D+…) sont ainsi absorbées en continu.
 * Les configs Deadline devenues sans objet (saison repassée en standard…) sont
 * retirées.
 */
async function replanDeadlineSeason(athletes, config, now = new Date()) {
  const { planDeadlineRounds } = require('./deadline-planner');
  const { getSeasonDeadline, getRoundDuration } = require('./shared-config');

  const data = await loadFrozenResults();
  const rounds = data.rounds || {};
  const frozenNumbers = Object.keys(rounds).filter(k => rounds[k]?.frozen).map(Number);
  const nextRound = (frozenNumbers.length ? Math.max(...frozenNumbers) : 0) + 1;
  const { seasonNumber } = detectSeasonContext(nextRound, rounds);

  const configs = await roundConfigs.loadRoundConfigs();
  const isDeadline = isDeadlineSeason(seasonNumber);
  const deadline = isDeadline ? getSeasonDeadline(seasonNumber) : null;

  // Retirer les anciennes configs du planificateur à partir du prochain round,
  // en gardant ce que l'admin y a mis (règle spéciale).
  let changed = false;
  for (const [key, cfg] of Object.entries(configs)) {
    if (cfg?.source !== 'deadline' || Number(key) < nextRound) continue;
    if (cfg.specialRule && cfg.specialRule !== 'standard') {
      configs[key] = { specialRule: cfg.specialRule };
    } else {
      delete configs[key];
    }
    changed = true;
  }

  if (!isDeadline || !deadline) {
    if (changed) await roundConfigs.writeConfigs(configs);
    return { seasonNumber, planned: false, reason: isDeadline ? 'no_deadline' : 'not_deadline_season' };
  }

  // Joueurs encore en course au prochain round
  const seasonStartRound = getSeasonStartRoundFromFrozen(seasonNumber, nextRound, rounds);
  const eliminated = new Set();
  for (const r of Object.values(rounds)) {
    if (r?.frozen && Number(r.seasonNumber) === Number(seasonNumber)) {
      (r.eliminations || []).forEach(e => eliminated.add(String(e.id)));
    }
  }
  const actives = getRoundRoster(athletes, nextRound, seasonStartRound, config)
    .filter(a => !eliminated.has(String(a.id))).length;

  // Le prochain round peut avoir déjà commencé : sa durée ne peut pas finir
  // avant aujourd'hui. Les durées sont lues AVANT réécriture des configs.
  const startDate = getRoundDates(nextRound, config).start;
  const type = getSeasonType(seasonNumber);
  const elapsedDays = Math.max(0, Math.floor((now - startDate) / (24 * 3600 * 1000)));
  const minFirstDuration = Math.min(type.durationRange.max, Math.max(type.durationRange.min, elapsedDays + 1));

  const plan = planDeadlineRounds({
    actives,
    startDate,
    deadline,
    finalists: config.finalistsCount,
    durationRange: type.durationRange,
    eliminationsRange: type.eliminationsRange,
    minFirstDuration
  });

  plan.rounds.forEach((r, i) => {
    const key = String(nextRound + i);
    const entry = { ...(configs[key]?.specialRule ? { specialRule: configs[key].specialRule } : {}) };
    entry.durationDays = r.durationDays;
    entry.type = r.isFinale ? 'finale' : 'standard';
    if (!r.isFinale) entry.nbEliminations = r.nbEliminations;
    entry.source = 'deadline';
    configs[key] = entry;
  });
  await roundConfigs.writeConfigs(configs);

  const lastRound = nextRound + plan.rounds.length - 1;
  console.log(`Saison Deadline ${seasonNumber} : ${plan.rounds.length} round(s) R${nextRound}→R${lastRound}, ` +
    `fin ${getRoundDates(lastRound, config).end.toLocaleDateString('fr-FR')} (deadline ${deadline})` +
    (plan.warning ? ` ${plan.warning}` : ''));

  return {
    seasonNumber, planned: true, deadline, actives,
    fromRound: nextRound, toRound: lastRound,
    endDate: getRoundDates(lastRound, config).end,
    rounds: plan.rounds.map((r, i) => ({ roundNumber: nextRound + i, ...r })),
    warning: plan.warning
  };
}

// ============================================
// PLAN DE LA SAISON EN COURS (visualisateur admin)
// ============================================

/**
 * Plan de la saison en cours, construit avec les MÊMES primitives que le gel
 * (detectSeasonContext, roster de dimensionnement, getSeasonRoundCount, config
 * admin du round, override des règles spéciales). Les rounds figés sont lus tels
 * quels ; les suivants sont projetés jusqu'à la finale.
 *
 * La projection est un minimum : la règle « ≥2 joueurs à 0 D+ → tous éliminés »
 * peut éliminer davantage, ce qui n'est connu qu'au gel.
 */
async function getSeasonPlan(athletes, config, now = new Date()) {
  const data = await loadFrozenResults();
  const rounds = data.rounds || {};
  const configs = await roundConfigs.loadRoundConfigs();

  const frozenNumbers = Object.keys(rounds)
    .filter(k => rounds[k]?.frozen)
    .map(Number)
    .filter(n => !isNaN(n));
  const nextRound = (frozenNumbers.length ? Math.max(...frozenNumbers) : 0) + 1;

  // Saison du prochain round à figer = saison en cours (une saison close par
  // une finale fait démarrer la suivante dès le round d'après).
  const { seasonNumber } = detectSeasonContext(nextRound, rounds);
  const startRound = getSeasonStartRoundFromFrozen(seasonNumber, nextRound, rounds);
  const teamSeason = isTeamSeason(seasonNumber);
  const teamSize = getTeamSettings(seasonNumber).teamSize;

  const totalParticipants = getSeasonSizingRoster(athletes, startRound, config).length;
  const roundsPerSeason = teamSeason
    ? getRoundsForTeamSeason(totalParticipants, teamSize)
    : getSeasonRoundCount(totalParticipants, config.eliminationsPerRound, config.finalistsCount);

  const plan = [];
  let eliminatedSoFar = 0;

  for (let r = startRound; r < startRound + 40; r++) {
    const roundInSeason = r - startRound + 1;
    const { start, end } = getRoundDates(r, config);
    const cfg = configs[String(r)] || null;
    const frozenRound = rounds[String(r)];
    const isFrozen = !!frozenRound?.frozen && Number(frozenRound.seasonNumber) === Number(seasonNumber);

    let status;
    if (isFrozen) status = 'frozen';
    else if (now > end) status = 'pending_freeze';
    else if (now >= start) status = 'ongoing';
    else status = 'upcoming';

    let entry;
    if (isFrozen) {
      const activeAtStart = frozenRound.activeParticipants?.length ?? frozenRound.ranking?.length ?? 0;
      const eliminations = frozenRound.eliminations?.length || 0;
      eliminatedSoFar += eliminations;
      entry = {
        roundNumber: r, roundInSeason, start, end, status,
        activeAtStart, eliminations,
        isFinale: !!frozenRound.isFinalePrincipale,
        eliminationSource: 'frozen',
        specialRule: frozenRound.specialRule?.id || frozenRound.specialRule || null,
        seasonEnds: (activeAtStart - eliminations) <= 1
          || frozenRound.teamFinalRound === true
          || frozenRound.configForcedFinale === true
      };
    } else {
      const activeAtStart = Math.max(0, getRoundRoster(athletes, r, startRound, config).length - eliminatedSoFar);
      const ruleOverride = ROUND_RULES_BACKEND[cfg?.specialRule]?.parameters?.eliminationsOverride;
      const isFinale = cfg?.type === 'finale'
        || (!isDeadlineSeason(seasonNumber) && roundInSeason === roundsPerSeason);

      let eliminations, eliminationSource;
      if (teamSeason) {
        eliminations = isFinale ? activeAtStart : Math.min(teamSize, activeAtStart);
        eliminationSource = 'team';
      } else if (isFinale) {
        eliminations = cfg?.nbEliminations === 0 ? 0 : Math.max(0, activeAtStart - 1);
        eliminationSource = 'finale';
      } else if (cfg?.nbEliminations !== undefined) {
        eliminations = cfg.nbEliminations;
        eliminationSource = 'admin';
      } else if (ruleOverride !== undefined) {
        eliminations = ruleOverride;
        eliminationSource = 'rule';
      } else {
        eliminations = config.eliminationsPerRound;
        eliminationSource = 'default';
      }
      eliminations = Math.min(eliminations, activeAtStart);
      eliminatedSoFar += eliminations;

      entry = {
        roundNumber: r, roundInSeason, start, end, status,
        activeAtStart, eliminations, isFinale, eliminationSource,
        specialRule: cfg?.specialRule || null,
        seasonEnds: isFinale || (activeAtStart - eliminations) <= 1
      };
    }

    entry.config = cfg;
    plan.push(entry);
    if (entry.seasonEnds) break;
  }

  return {
    seasonNumber,
    seasonType: getSeasonType(seasonNumber)?.id || 'standard',
    deadline: require('./shared-config').getSeasonDeadline(seasonNumber),
    startRound,
    endRound: plan.length ? plan[plan.length - 1].roundNumber : startRound,
    nextRound,
    totalParticipants,
    roundsPerSeason,
    finalistsCount: config.finalistsCount,
    eliminationsPerRound: config.eliminationsPerRound,
    rounds: plan
  };
}

module.exports = {
  seasonEndedAfter,
  isFinaleRoundPredicted,
  settleRoundJokersAndBonuses,
  detectSeasonContext,
  computeElevationGauge,
  computeRescapeInfo,
  getSeasonPlan,
  replanDeadlineSeason,
  purgeClosedSeasonBonuses,
  getAllFrozenResults,
  getFrozenRoundResult,
  freezeRoundResults,
  importFrozenResults,       // import de fichier JSON
  autoFreezeCompletedRounds,
  calculateYearlyStandings,
  resetAllFrozenResults,
  isRoundFrozen,
  unfreezeRound,
  // Phase 2 : challenge éliminés par saison
  freezeEliminatedChallengeForSeason,
  unfreezeEliminatedChallengeForSeason,
  getRoundDates,
  getSeasonNumber,
  getRoundInSeason,
  // Appartenance d'un athlète à un round / une saison (règle « attente de la
  // saison suivante » + exception active_from_round)
  isAthleteInRound,
  getSeasonStartRoundFromFrozen,
  getSeasonSizingRoster,
  getRoundRoster,
  // Accès brut pour persister des champs additionnels (yearlyStandingsSnapshot, etc.)
  loadFrozenResultsRaw: loadFrozenResults,
  saveFrozenResultsRaw: saveFrozenResults
};