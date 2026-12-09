/**
 * ============================================
 * VERSANT - CONFIGURATION GLOBALE UNIFIÉE
 * ============================================
 * Ce fichier contient TOUTES les configurations :
 * - Paramètres de la ligue
 * - Participants
 * - Règles des rounds
 * - Jokers (bonus)
 * - Sports acceptés
 * - Système de points
 * - Utilitaires de date
 *
 * Valeurs de l'édition par défaut (versant-2026) ; une autre édition applique
 * sa propre config au chargement (applyEditionConfig, L50). L'ancienne démo
 * 2025, qui chargeait ce module, a été remplacée par demo-tour.js (L52).
 */

const CURRENT_YEAR = 2026;

// ============================================
// CONFIGURATION PRINCIPALE DE LA LIGUE
// ============================================

const CHALLENGE_START_DATE = `${CURRENT_YEAR}-02-02`;

export const CHALLENGE_CONFIG = {
  name: "Versant",
  fullName: `Challenge Versant ${CURRENT_YEAR}`,
  description: "Course à élimination progressive par saisons",
  leagueId: `versant-${CURRENT_YEAR}`,
  yearStartDate: CHALLENGE_START_DATE,
  yearEndDate: `${CURRENT_YEAR}-12-31`,
  roundDurationDays: 5,
  eliminationsPerRound: 2,
  // Nombre de finalistes qui s'affrontent au dernier round d'une saison.
  // On élimine jusqu'à n'en garder que finalistsCount, puis un round de finale
  // les départage (tous éliminés sauf le premier).
  // Miroir de backend/shared-config.js::CHALLENGE_CONFIG.finalistsCount.
  finalistsCount: 4,
  // Miroirs de backend/shared-config.js::CHALLENGE_CONFIG (paramètres d'édition) :
  // règle 0 D+ à partir de ce round (avant le R7 : ancien règlement de 2026) ;
  zeroElevationRuleFromRound: 7,
  // premier round où la jauge collective rapporte des points (null : pas de jauge) ;
  elevationGaugeStartRound: 52,
  // dernière saison avec le rescapé (L44 : mécanique retirée ; 0 pour une
  // nouvelle édition, null : sans limite).
  rescapeLastSeason: 8,
  mainMetric: "elevation",
  mainMetricLabel: "Dénivelé positif",
  mainMetricUnit: "m",
  specialRuleFrequency: 4,
  dataYear: CURRENT_YEAR,
  // Identifiant d'édition affiché (L52) ; nom de la ligue : name
  editionId: String(CURRENT_YEAR),
  dateLocale: "fr-FR",
};

// ============================================
// TYPES DE SAISONS
// ============================================
export const SEASON_TYPES = {
  standard: {
    id: "standard",
    name: "Standard",
    description: "Individuel - D+ cumulé",
    metric: "elevation",
    isTeamBased: false,
  },
  distance: {
    id: "distance",
    name: "Distance",
    description: "Individuel - Distance cumulée",
    metric: "distance",
    isTeamBased: false,
  },
  double_points: {
    id: "double_points",
    name: "Points doublés",
    description: "Individuel - tous les points du challenge principal ×2",
    metric: "elevation",
    isTeamBased: false,
    mainPointsMultiplier: 2,
  },
  deadline: {
    id: "deadline",
    name: "Deadline",
    description:
      "Individuel - la saison finit à une date fixée (rounds de 3 à 7 jours, 1 à 4 éliminations)",
    metric: "elevation",
    isTeamBased: false,
    hasDeadline: true,
    durationRange: { min: 3, max: 7 },
    eliminationsRange: { min: 1, max: 4 },
  },
  team: {
    id: "team",
    name: "Équipes",
    description:
      "Par équipes – D+ cumulé – toute l'équipe dernière est éliminée",
    metric: "elevation",
    isTeamBased: true,
    teamSize: 3,
    eliminateWholeTeam: true,
    reshuffleEachRound: true,
    balancingMethod: "points", // Équilibrage sur les points du classement général
    candidateCount: 16, // Nombre de partitions candidates parmi lesquelles tirer au sort
    extraEliminatedFinalRound: true, // Round supplémentaire pour le challenge éliminés
  },
};

// Planning des types de saisons sur l'année
export const SEASON_PLANNING = {
  1: "standard",
  2: "standard",
  3: "standard",
  4: "team",
  5: "standard",
  6: "standard",
  7: "standard",
  8: "standard",
  9: "standard",
  10: "standard",
  11: "standard",
  12: "standard",
};

/**
 * Charge le planning des saisons défini depuis l'admin (/api/season-planning)
 * et l'applique sur SEASON_PLANNING. Les valeurs ci-dessus servent de repli
 * (mode démo, serveur injoignable).
 */
let seasonPlanningPromise = null;
export function loadSeasonPlanning() {
  if (!seasonPlanningPromise) {
    // Les configs de round (finales posées par le planificateur Deadline) sont
    // chargées en même temps : elles déterminent la longueur de ces saisons.
    seasonPlanningPromise = loadSpecialRulesOverrides()
      .then(() => fetchWithTimeout("/api/season-planning", 5000))
      .then((response) => (response.ok ? response.json() : {}))
      .then((payload) => {
        // Ancien format : { "9": "team" }
        const types = payload?.types || (payload?.roundDurations ? {} : payload) || {};
        for (const [season, typeId] of Object.entries(types)) {
          if (SEASON_TYPES[typeId]) SEASON_PLANNING[Number(season)] = typeId;
        }
        Object.assign(SEASON_DEADLINES, payload?.deadlines || {});
        Object.assign(SEASON_TEAM_SETTINGS, payload?.teamSettings || {});
        if (payload?.roundDurations) setRoundDurations(payload.roundDurations);
        // Types et longueurs de saison ont pu changer : recalculer
        invalidateRosterCache();
        return SEASON_PLANNING;
      })
      .catch((e) => {
        console.warn("Planning des saisons indisponible, valeurs par défaut:", e);
        return SEASON_PLANNING;
      });
  }
  return seasonPlanningPromise;
}

// Date de fin des saisons Deadline : { [seasonNumber]: 'YYYY-MM-DD' }
export const SEASON_DEADLINES = {};

// Réglages des saisons Équipes (teamSettings de season_planning.json) :
// { [seasonNumber]: { teamSize, balanceBy, elevationAdjustments } }
export const SEASON_TEAM_SETTINGS = {};

/**
 * Réglages effectifs d'une saison Équipes (miroir de getTeamSettings du
 * backend) : taille des équipes, critère d'équilibrage ('points' ou
 * 'elevation' = D+ depuis le 1er janvier) et corrections de D+.
 */
export function getTeamSettings(seasonNumber) {
  const base = SEASON_TYPES.team;
  const custom = SEASON_TEAM_SETTINGS[seasonNumber] || {};
  const teamSize =
    Number.isInteger(custom.teamSize) && custom.teamSize >= 2 ? custom.teamSize : base.teamSize;
  return {
    teamSize,
    balanceBy: custom.balanceBy === "elevation" ? "elevation" : base.balancingMethod,
    elevationAdjustments: custom.elevationAdjustments || {},
  };
}

/** Multiplicateur des points du challenge principal (saison « points doublés »). */
export function getMainPointsMultiplier(seasonNumber) {
  return getSeasonType(seasonNumber)?.mainPointsMultiplier || 1;
}

/**
 * Le rescapé compte-t-il pour cette saison ? (L44 : mécanique retirée après
 * CHALLENGE_CONFIG.rescapeLastSeason ; miroir de computeRescapeInfo du backend)
 */
export function isRescapeActive(seasonNumber) {
  const last = CHALLENGE_CONFIG.rescapeLastSeason;
  return last == null || Number(seasonNumber) <= last;
}

export function getSeasonType(seasonNumber) {
  const typeId = SEASON_PLANNING[seasonNumber] || "standard";
  return SEASON_TYPES[typeId];
}

/**
 * Helper : la saison est-elle de type team ?
 * Mirror de la fonction backend pour usage uniforme.
 */
export function isTeamSeason(seasonNumber) {
  return getSeasonType(seasonNumber)?.isTeamBased === true;
}

// ============================================
// SYSTÈME DE POINTS
// ============================================
export const MAIN_CHALLENGE_POINTS = {
  1: 24,
  2: 21,
  3: 18,
  4: 15,
  5: 12,
  6: 10,
  7: 8,
  8: 6,
  9: 5,
  10: 4,
  11: 3,
  12: 2,
  13: 1,
  default: 0,
};

export const ELIMINATED_CHALLENGE_POINTS = {
  1: 10,
  2: 8,
  3: 6,
  4: 5,
  5: 4,
  6: 3,
  7: 2,
  8: 1,
  default: 0,
};

// Règles des nouvelles éditions (L54) : public/shared/edition-rules.js, chargé
// en <script> classique (window.EditionRules), comme team-formation.js. Une
// édition sans `rules` (versant-2026) garde les barèmes ci-dessus.
export function rulesActive() {
  return Number(CHALLENGE_CONFIG.rules?.version) >= 2;
}

/** Mécanique active pour la saison (calendrier des règles L54) ; toujours vrai sinon. */
export function mechanicActive(mechanic, seasonNumber) {
  return !rulesActive() || editionRules().mechanicActive(CHALLENGE_CONFIG, mechanic, seasonNumber);
}

/** Saison de déblocage d'une mécanique (règles L54) ; null : jamais. */
export function mechanicStartSeason(mechanic) {
  return rulesActive() ? (CHALLENGE_CONFIG.rules.mechanics?.[mechanic] ?? null) : 1;
}

export function editionRules() {
  const rules = typeof window !== "undefined" ? window.EditionRules : null;
  if (!rules) throw new Error("shared/edition-rules.js n'est pas chargé");
  return rules;
}

/**
 * Points du challenge principal pour une place.
 * @param {number} [rosterSize] - joueurs au départ de la saison (barème L54) ;
 *   par défaut, ceux de la saison en cours
 */
export const getMainChallengePoints = (pos, rosterSize) =>
  rulesActive()
    ? editionRules().mainPoints(pos, rosterSize ?? (getSeasonRosterSize(getSeasonNumber(new Date())) || PARTICIPANTS.length), CHALLENGE_CONFIG.finalistsCount)
    : MAIN_CHALLENGE_POINTS[pos] ?? MAIN_CHALLENGE_POINTS.default ?? 0;

/**
 * Points du challenge des éliminés pour une place.
 * @param {number} [rosterSize] - joueurs au départ de la saison (barème L54),
 *   cf. eliminatedChallengeRosterSize
 */
export const getEliminatedChallengePoints = (pos, rosterSize = 0) =>
  rulesActive()
    ? editionRules().eliminatedPoints(pos, rosterSize)
    : ELIMINATED_CHALLENGE_POINTS[pos] ?? ELIMINATED_CHALLENGE_POINTS.default ?? 0;

/**
 * Taille de la saison des éliminés (barème L54) : joueurs en lice à son premier
 * round, comme le serveur ; à défaut, éliminés + finalistes.
 */
export function eliminatedChallengeRosterSize(eliminatedList) {
  const season = (eliminatedList || []).find((e) => e.eliminatedSeason)?.eliminatedSeason;
  return (season && getSeasonRosterSize(season)) ||
    ((eliminatedList?.length || 0) + (Number(CHALLENGE_CONFIG.finalistsCount) || 0));
}

// ============================================
// JAUGE DE D+ COLLECTIVE
// ============================================
// À chaque round, le D+ RÉEL cumulé des joueurs du challenge principal remplit
// une jauge dont l'objectif dépend du nombre de joueurs en lice.
// Garder synchronisé avec backend/shared-config.js (ELEVATION_GAUGE) :
// le backend fige le résultat (frozen_results.rounds[n].elevationGauge).
// Le round de départ est un paramètre d'édition : CHALLENGE_CONFIG.elevationGaugeStartRound.
// L44 : objectif (100 %) = seuil du neutre, paliers ronds (cf. shared-config).
export const ELEVATION_GAUGE = {
  objectivePerPlayer: [
    { minPlayers: 14, objective: 550 },
    { minPlayers: 11, objective: 800 },
    { minPlayers: 9, objective: 1000 },
    { minPlayers: 7, objective: 1250 },
    { minPlayers: 5, objective: 1550 },
    { minPlayers: 3, objective: 1900 },
    { minPlayers: 0, objective: 2200 },
  ],
  tiers: [
    {
      id: "critical_success",
      minRatio: 2,
      points: 2,
      beneficiary: "main",
      label: "Réussite critique",
    },
    {
      id: "success",
      minRatio: 1.5,
      points: 1,
      beneficiary: "main",
      label: "Réussite",
    },
    {
      id: "neutral",
      minRatio: 1,
      points: 0,
      beneficiary: null,
      label: "Objectif atteint",
    },
    {
      id: "failure",
      minRatio: 0.75,
      points: 1,
      beneficiary: "eliminated",
      label: "Échec",
    },
    {
      id: "critical_failure",
      minRatio: 0,
      points: 2,
      beneficiary: "eliminated",
      label: "Échec critique",
    },
  ],
};

export function getGaugeObjectivePerPlayer(nbPlayers) {
  const row = ELEVATION_GAUGE.objectivePerPlayer.find(
    (r) => nbPlayers >= r.minPlayers,
  );
  return row ? row.objective : 0;
}

export function getGaugeTier(ratio) {
  return (
    ELEVATION_GAUGE.tiers.find((t) => ratio >= t.minRatio) ||
    ELEVATION_GAUGE.tiers[ELEVATION_GAUGE.tiers.length - 1]
  );
}

export const getGaugeTierById = (id) =>
  ELEVATION_GAUGE.tiers.find((t) => t.id === id) || null;

// ============================================
// BARÈME — CHALLENGE ÉLIMINÉS SAISON TEAM
// ============================================
// teamRank: 1 = meilleure équipe d'éliminés (D+ cumulé le plus élevé)
// posInTeam: 1 = meilleur contributeur de l'équipe (D+ individuel le plus élevé)
// Au-delà de 3 équipes / 4 joueurs : 0 pts.
export const TEAM_ELIMINATED_POINTS = {
  1: { 1: 12, 2: 11, 3: 10, 4: 9 },
  2: { 1: 8, 2: 7, 3: 6, 4: 5 },
  3: { 1: 4, 2: 3, 3: 2, 4: 1 },
};

export const getTeamEliminatedPoints = (teamRank, posInTeam) =>
  TEAM_ELIMINATED_POINTS[teamRank]?.[posInTeam] ?? 0;

// ============================================
// JOKERS (BONUS) - Définition complète
// ============================================
export const JOKER_TYPES = {
  voleur: {
    id: "voleur",
    name: "Voleur",
    icon: "🦹",
    description: "Vole l'activité avec le plus de D+ d'un adversaire",
    effect:
      "Choisissez un adversaire. Vous lui volez son activité avec le plus de D+.",
    usableInFinal: true,
    requiresTarget: true,
    canActivateNow: true,
  },
  multiplicateur: {
    id: "multiplicateur",
    name: "Multiplicateur",
    icon: "✖️",
    description: "Multiplie votre D+ par 1.5",
    effect: "×1.5 sur tout votre D+ du round.",
    usableInFinal: true,
    requiresTarget: false,
    canActivateNow: true,
  },
  bouclier: {
    id: "bouclier",
    name: "Bouclier",
    icon: "🛡️",
    description: "Évitez l'élimination",
    effect: "Protection contre l'élimination. NON UTILISABLE en finale.",
    usableInFinal: false,
    requiresTarget: false,
    canActivateNow: true,
  },
  sabotage: {
    id: "sabotage",
    name: "Sabotage",
    icon: "💣",
    description: "Retire 30% du D+ d'un adversaire",
    effect: "Ciblez un adversaire. -30% sur son D+ du round.",
    usableInFinal: true,
    requiresTarget: true,
    canActivateNow: true,
  },
};

// ============================================
// BONUS ÉPHÉMÈRES (Challenge des Éliminés)
// ============================================
// Attribués au meilleur des 2 éliminés d'un round
// Le joueur choisit 1 bonus parmi 2 tirés au sort
// Expirent à la fin de la saison s'ils ne sont pas utilisés

export const BONUS_TYPES = {
  embuscade: {
    id: "embuscade",
    name: "Embuscade",
    icon: "🏹",
    description: "Vole une activité aléatoire d'un joueur actif",
    effect:
      "Choisis un joueur actif. Une de ses activités (+20min) est tirée au sort : son D+ lui est retiré et t'est transféré dans le challenge des éliminés.",
    timing:
      "Activation : 3 premiers jours du round · Effet : fin du round",
    category: "offensif",
    requiresTarget: true,
    targetType: "active",
    activation: {
      timing: "3_premiers_jours",
      effect: "fin_round",
    },
    parameters: {
      minActivityDuration: 20,
    },
  },
  ravitaillement: {
    id: "ravitaillement",
    name: "Ravitaillement",
    icon: "🎒",
    description: "Donne une de tes activités aléatoire à un joueur actif",
    effect:
      "Choisis un joueur actif. Une de tes activités (+20min) est tirée au sort : son D+ lui est ajouté en bonus. Tu conserves aussi ce D+ dans ton total.",
    timing:
      "Activation : 3 premiers jours du round · Effet : fin du round",
    category: "soutien",
    requiresTarget: true,
    targetType: "active",
    activation: {
      timing: "3_premiers_jours",
      effect: "fin_round",
    },
    parameters: {
      minActivityDuration: 20,
    },
  },
  duel: {
    id: "duel",
    name: "Duel",
    icon: "⚔️",
    description: "Défie ton co-éliminé pour un point bonus",
    effect:
      "Tu défies automatiquement l'autre joueur éliminé en même temps que toi. À la fin de la saison, celui avec le plus de D+ (depuis l'élimination) gagne +1 point au classement général. Égalité = aucun point.",
    timing:
      "Activation : automatique dès le choix · Effet : fin de saison",
    category: "competitif",
    requiresTarget: false,
    targetType: "co_eliminated",
    activation: {
      timing: "automatique",
      effect: "fin_saison",
    },
  },
  brouillard: {
    id: "brouillard",
    name: "Brouillard",
    icon: "🌫️",
    description: "Cache ton D+ jusqu'à la fin de la saison",
    effect:
      "Tu te caches ! Ton D+ est masqué : tu apparais dernier du classement des éliminés pour tous. Seul toi vois ton vrai D+ dans ton dashboard. Révélation à la fin de la saison.",
    timing:
      "Activation : dans les 48h après élimination · Effet : fin de saison",
    category: "defensif",
    requiresTarget: false,
    targetType: "self",
    activation: {
      timing: "48h_apres_elimination",
      effect: "fin_saison",
    },
  },
  marquage: {
    id: "marquage",
    name: "Marquage",
    icon: "🎯",
    description: "Parie sur l'élimination d'un joueur actif",
    effect:
      "Le 1er jour d'un round, marque un joueur actif. S'il termine dans les 2 dernières places (éliminé) à la fin du round, tu gagnes +1 point au classement général. Sinon, le bonus est perdu.",
    timing:
      "Activation : jour 1 du round uniquement · Effet : fin du round",
    category: "pari",
    requiresTarget: true,
    targetType: "active",
    activation: {
      timing: "jour_1",
      effect: "fin_round",
    },
  },
  trap: {
    id: "trap",
    name: "It's a TRAP !",
    icon: "🪤",
    description: "Piège le prochain dernier éliminé",
    effect:
      "Piège passif qui reste actif. Quand un joueur est éliminé en dernière position, tu récupères le D+ de sa dernière activité du round (copie, pas vol). Le piège se désactive après déclenchement.",
    timing:
      "Activation : automatique dès réception · Effet : au prochain éliminé dernier",
    category: "piege",
    requiresTarget: false,
    targetType: "passive",
    activation: {
      timing: "automatique",
      effect: "debut_round_suivant",
    },
  },
  second_souffle: {
    id: "second_souffle",
    name: "Second Souffle",
    icon: "🔥",
    description: "Double ta plus petite activité de la saison",
    effect:
      "Récompense la régularité ! À la fin de la saison, ton activité avec le D+ le plus faible (depuis ton élimination) compte double dans ton total.",
    timing:
      "Activation : automatique dès réception · Effet : fin de saison",
    category: "boost",
    requiresTarget: false,
    targetType: "self",
    activation: {
      timing: "automatique",
      effect: "fin_saison",
    },
  },
  kamikaze: {
    id: "kamikaze",
    name: "Kamikaze",
    icon: "💣",
    description: "Tu te sacrifies pour entraîner un adversaire dans ta chute",
    effect:
      "Tu perds 25% de ton D+ du round, mais ta cible (joueur actif de ton choix) perd aussi 25% de son D+ du round. Sacrifice mutuel !",
    timing:
      "Activation : 3 premiers jours du round · Effet : fin du round",
    category: "offensif",
    requiresTarget: true,
    targetType: "active",
    activation: {
      timing: "3_premiers_jours",
      effect: "fin_round",
    },
    parameters: {
      percentageLost: 25, // pourcentage de D+ perdu
    },
  },
  malediction: {
    id: "malediction",
    name: "Malédiction",
    icon: "🪬",
    description: "Tu maudis l'un des responsables de ton élimination",
    effect:
      "Tu maudis un joueur parmi les 3 juste au-dessus de toi lors de ton élimination. À chaque fin de round, 10% de son D+ lui est volé et ajouté à ton total. L'effet cesse quand il est éliminé.",
    timing:
      "Activation : automatique dès le choix · Effet : chaque fin de round",
    category: "offensif",
    requiresTarget: true,
    targetType: "eliminator", // les 3 joueurs au-dessus lors de l'élimination
    activation: {
      timing: "automatique",
      effect: "chaque_fin_round",
    },
    parameters: {
      percentageStolen: 10, // pourcentage de D+ volé par round
      maxTargets: 3, // nombre de cibles possibles (3 au-dessus)
    },
  },
};

// Liste des IDs de bonus pour le tirage au sort
export const BONUS_IDS = Object.keys(BONUS_TYPES);

// Nombre de bonus proposés au choix (style roguelite)
export const BONUS_CHOICE_COUNT = 2;

// Stock initial de jokers par participant (2 de chaque)
// Note: le calcul du stock réel se fait dans jokers.js basé sur les utilisations serveur
export const INITIAL_JOKERS = {
  voleur: 2,
  multiplicateur: 2,
  bouclier: 2,
  sabotage: 2,
};

// ============================================
// RÈGLE MÉTÉO — "LA PLUIE QUI MOUILLE"
// ============================================
// MIROIR de backend/shared-config.js (WEATHER_RULE / isRainyActivity /
// getActivityElevation). Si vous modifiez ces valeurs, mettez à jour les deux.
//
// Le champ `weather` des activités est calculé côté serveur (backend/weather.js,
// via Open-Meteo) puis servi tel quel par /api/activities/:leagueId. Le frontend
// ne fait aucun appel météo : il ne fait que lire la mesure déjà stockée.
//
// Seuil en DURÉE et non en cumul : sur 173 activités réelles, le cumul maximum
// sur une sortie entière est de 1,33 mm — un seuil en mm classique (2-5 mm) ne
// se déclencherait jamais. "≥ 15 min de pluie" touche ~10 % des sorties.
export const WEATHER_RULE = {
  minRainMinutes: 15,
  multiplier: 1.5,
};

export function isRainyActivity(activity) {
  const w = activity?.weather;
  if (w?.status !== "ok") return false;
  if ((w.rain_minutes || 0) < WEATHER_RULE.minRainMinutes) return false;

  // Précipitation mixte (neige fondue) : il faut que la phase LIQUIDE domine.
  // Sans ce garde-fou, une sortie à ski sous une neige modérée créditant
  // 0,17 mm de pluie résiduelle déclencherait "la pluie qui mouille", ce qui
  // n'est pas l'esprit de la règle. 1 cm de neige ≈ 1 mm d'équivalent en eau.
  const snowWaterMm = w.snowfall_cm || 0;
  return (w.rain_mm || 0) > snowWaterMm;
}

/**
 * D+ d'UNE activité, pondéré par la règle spéciale du round.
 *
 * Contrairement au handicap qui ajuste le D+ agrégé par athlète, cette règle
 * pondère chaque activité AVANT la somme — d'où ce point d'accroche dédié.
 *
 * @param {object} activity
 * @param {string|null} ruleId - id de la règle spéciale du round, ou null
 */
export function getActivityElevation(activity, ruleId = null) {
  const elevation = activity?.total_elevation_gain || 0;
  if (ruleId === "pluie_qui_mouille" && isRainyActivity(activity)) {
    return elevation * WEATHER_RULE.multiplier;
  }
  return elevation;
}

// ============================================
// RÈGLES SPÉCIALES DES ROUNDS
// ============================================
export const ROUND_RULES = {
  standard: {
    id: "standard",
    name: "Standard",
    icon: "",
    description: "Classique",
    fullDescription: "Round classique : D+ cumulé.",
    isSpecial: false,
    requiresStream: false,
  },
  handicap: {
    id: "handicap",
    name: "Handicap",
    icon: "",
    description: "Top 10 malus, 5 derniers bonus, 4 éliminés",
    fullDescription:
      "Top 10 du classement général avec malus dégressif (1ᵉʳ : -50%, 2ᵉ : -40%, …, 10ᵉ : -5%). Les 5 derniers bénéficient de +10%. 4 éliminés au lieu de 2 !",
    isSpecial: true,
    notInFirstSeason: true,
    parameters: {
      malusPerPosition: {
        1: 50,
        2: 40,
        3: 35,
        4: 30,
        5: 25,
        6: 20,
        7: 15,
        8: 10,
        9: 7,
        10: 5,
      },
      bonusLastCount: 5,
      bonusLastPercent: 10,
      eliminationsOverride: 4,
    },
  },
  pluie_qui_mouille: {
    id: "pluie_qui_mouille",
    name: "La pluie qui mouille",
    icon: "",
    description: "D+ ×1,5 sur les activités sous la pluie",
    fullDescription:
      "Toute activité pendant laquelle il a plu au moins 15 minutes voit son D+ multiplié par 1,5. La neige ne compte pas. Les activités sans GPS (indoor, home trainer, saisie manuelle) ne peuvent pas être créditées.",
    isSpecial: true,
    requiresWeather: true,
    parameters: {
      multiplier: WEATHER_RULE.multiplier,
      minRainMinutes: WEATHER_RULE.minRainMinutes,
    },
  },
  combinado: {
    id: "combinado",
    name: "Combiné",
    icon: "",
    description: "D+ doublé si 2 sports différents/jour",
    fullDescription: "Métrique ×2 les jours avec 2 sports différents.",
    isSpecial: true,
    parameters: { multiplier: 2 },
  },
  pentes_raides: {
    id: "pentes_raides",
    name: "Pentes Raides",
    icon: "",
    description: "Seul le D+ sur pentes >15% compte",
    fullDescription: "Seul le dénivelé sur segments avec pente >15%.",
    isSpecial: true,
    requiresStream: true,
    parameters: { minGradient: 15 },
  },
  hors_bitume: {
    id: "hors_bitume",
    name: "Hors Bitume",
    icon: "",
    description: "Seul le D+ hors route compte",
    fullDescription: "Seul le dénivelé hors routes goudronnées.",
    isSpecial: true,
    requiresStream: true,
  },
  double_weekend: {
    id: "double_weekend",
    name: "Double Weekend",
    icon: "",
    description: "D+ doublé samedi et dimanche",
    fullDescription: "Le D+ des samedis et dimanches est doublé.",
    isSpecial: true,
    parameters: { multiplier: 2 },
  },
};

// ============================================
// SPORTS ACCEPTÉS
// ============================================
export const SPORT_SETTINGS = {
  validSports: {
    Run: "Run",
    TrailRun: "Run",
    Ride: "Bike",
    MountainBikeRide: "Bike",
    GravelRide: "Bike",
    Hike: "Hike",
    Walk: "Hike",
    Snowshoe: "Hike",
    BackcountrySki: "Ski",
    NordicSki: "Ski",
  },
  excludedSports: [
    "AlpineSki",
    "Snowboard",
    "EBikeRide",
    "EMountainBikeRide",
    "VirtualRide",
    "VirtualRun",
    "Swim",
    "Yoga",
    "WeightTraining",
  ],
  sportColors: {
    Run: "#f97316",
    Bike: "#eab308",
    Hike: "#10b981",
    Ski: "#22d3ee",
  },
  sportIcons: { Run: "", Bike: "", Hike: "", Ski: "" },
};

export const isValidSport = (type) => type in SPORT_SETTINGS.validSports;
export const getSportCategory = (type) =>
  SPORT_SETTINGS.validSports[type] || null;
export const getSportIcon = (type) => {
  const category = getSportCategory(type);
  return SPORT_SETTINGS.sportIcons[category] || "";
};

// ============================================
// PARTICIPANTS
// ============================================

// Note: Les jokers ne sont PAS stockés dans PARTICIPANTS
// Tout le stock/usage des jokers vient du serveur via jokers.js

// Participants 2026 (tableau mutable, chargé depuis l'API)
let PARTICIPANTS_2026 = [];

// Liste des participants active (mutable pour permettre le chargement dynamique)
export let PARTICIPANTS = [];

/**
 * Charge les participants depuis l'API (pour mode production 2026)
 * À appeler au démarrage de l'application
 */
// Helper pour fetch avec timeout et cache-busting (important pour mobile)
// Exporté : source unique pour les GET non authentifiés (remplace les
// fetch + cache-buster inline dupliqués dans dashboard.js / jokers.js).
export async function fetchWithTimeout(url, timeout = 10000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  // Ajouter cache-buster pour éviter le cache mobile
  const cacheBuster = Date.now();
  const separator = url.includes("?") ? "&" : "?";
  const urlWithCacheBuster = `${url}${separator}_=${cacheBuster}`;

  try {
    const response = await fetch(urlWithCacheBuster, {
      signal: controller.signal,
      cache: "no-store",
      headers: {
        "Cache-Control": "no-cache",
      },
    });
    clearTimeout(timeoutId);
    return response;
  } catch (error) {
    clearTimeout(timeoutId);
    if (error.name === "AbortError") {
      throw new Error(`Timeout après ${timeout / 1000}s`);
    }
    throw error;
  }
}

export async function loadParticipants() {
  // Le type des saisons (standard / équipes) conditionne tous les calculs qui
  // suivent le chargement des participants : on le charge en même temps.
  const planningLoaded = loadSeasonPlanning();

  try {
    // Utiliser le même endpoint que l'admin : /api/athletes/versant-2026
    // Timeout de 8 secondes pour éviter blocage sur mobile
    const response = await fetchWithTimeout(
      `/api/athletes/${CHALLENGE_CONFIG.leagueId}`,
      8000,
    );

    if (!response.ok) {
      throw new Error(`Erreur API: ${response.status}`);
    }

    const athletes = await response.json();

    if (athletes && athletes.length > 0) {
      // Transformer le format API en format PARTICIPANTS
      // Inclure registered_at pour gérer les inscriptions tardives
      const loadedParticipants = athletes.map((a) => ({
        id: String(a.id),
        name: a.name || `${a.firstname || ""} ${a.lastname || ""}`.trim(),
        registeredAt: a.registered_at || a.registeredAt || null,
        // Exception d'entrée en jeu : round global à partir duquel il participe.
        // null = règle globale (il attend la saison suivante).
        activeFromRound: a.active_from_round ?? a.activeFromRound ?? null,
      }));

      // Mettre à jour la liste globale
      PARTICIPANTS.length = 0;
      PARTICIPANTS.push(...loadedParticipants);
      invalidateRosterCache();
    } else {
      console.warn(
        "Aucun participant dans athletes.json, tentative d'extraction depuis les activités...",
      );
      await loadParticipantsFromActivities();
    }

    await planningLoaded;
    return PARTICIPANTS;
  } catch (error) {
    console.error("Erreur chargement participants:", error);
    // Tenter de charger depuis les activités en cas d'erreur
    await loadParticipantsFromActivities();
    await planningLoaded;
    return PARTICIPANTS;
  }
}

/**
 * Extrait les participants uniques depuis les activités
 * Utilisé comme fallback quand athletes.json est vide
 */
async function loadParticipantsFromActivities() {
  try {
    const response = await fetchWithTimeout(
      `/api/activities/${CHALLENGE_CONFIG.leagueId}`,
      10000,
    );
    if (!response.ok) return;

    const activities = await response.json();
    if (!activities || activities.length === 0) return;

    // Extraire les participants uniques
    const participantsMap = new Map();

    for (const activity of activities) {
      const athleteId = String(activity.athlete?.id || activity.athlete_id);
      if (!athleteId || participantsMap.has(athleteId)) continue;

      const name =
        activity.athlete_name ||
        (activity.athlete?.firstname && activity.athlete?.lastname
          ? `${activity.athlete.firstname} ${activity.athlete.lastname.charAt(0)}.`
          : `Athlète ${athleteId}`);

      participantsMap.set(athleteId, {
        id: athleteId,
        name: name,
      });
    }

    if (participantsMap.size > 0) {
      PARTICIPANTS.length = 0;
      PARTICIPANTS.push(...participantsMap.values());
      invalidateRosterCache();
    }
  } catch (error) {
    console.error("Erreur extraction participants depuis activités:", error);
  }
}

export const getParticipantById = (id) =>
  PARTICIPANTS.find((p) => p.id === String(id));

// ============================================
// UTILITAIRES DE DATE
// ============================================

// ---------------------------------------------------------------------------
// CACHE DES RÉSULTATS FIGÉS (module-level)
// ---------------------------------------------------------------------------
// Les helpers ci-dessous (getRoundsForSeason, getSeasonStartRound, etc.)
// utilisent par DÉFAUT un calcul THÉORIQUE basé sur PARTICIPANTS.length.
// Or la réalité peut diverger : une saison peut être raccourcie (handicap,
// multi-éliminations) ou modifiée par des règles spéciales.
//
// Pour avoir des calculs précis sur les saisons figées, l'application doit
// appeler `setFrozenCache(frozenResultsCache)` une fois après chargement.
// Tous les helpers utiliseront alors la réalité figée pour les saisons
// passées et le théorique pour la saison en cours.
//
// Les helpers acceptent aussi un paramètre `frozen` optionnel en dernier
// argument pour passer le cache explicitement (utile en testing).
// ---------------------------------------------------------------------------
let _frozenCache = null;

// ---------------------------------------------------------------------------
// APPARTENANCE D'UN PARTICIPANT À UN ROUND / UNE SAISON
// ---------------------------------------------------------------------------
//
// Règle globale : un athlète inscrit en cours de jeu ATTEND la saison suivante.
// Il est absent de la saison en cours — ni classé, ni éliminé, ni compté dans
// son dimensionnement. La règle est évaluée paresseusement : on compare sa date
// d'inscription au DÉBUT de la saison qui contient le round examiné.
//
// Exception : `activeFromRound` (round global) le fait entrer à un round précis,
// y compris en milieu de saison. Posé à la main côté serveur
// (scripts/set-athlete-entry.js), miroir de isAthleteInRound dans frozen-results.js.

/**
 * @param {number} globalRound - round examiné
 * @param {number} seasonStartRound - premier round de la saison qui le contient
 */
export function isParticipantInRound(p, globalRound, seasonStartRound) {
  if (p.activeFromRound != null)
    return Number(globalRound) >= Number(p.activeFromRound);
  if (!p.registeredAt) return true; // participant historique
  return new Date(p.registeredAt) < getRoundDates(seasonStartRound).start;
}

// Mémoïsation : getSeasonRosterSize(S) → getSeasonStartRound(S) → getRoundsForSeason(s<S)
// → getSeasonRosterSize(s) … La récursion termine (S décroît strictement, cas de
// base S=1 → round 1), mais son coût explose sans cache.
const _rosterSizeCache = new Map();
const _roundsForSeasonCache = new Map();

// Le cache n'est valable que pour le cache figé courant. Un appelant qui passe
// `frozen` explicitement passe presque toujours CE cache (app.js appelle
// setFrozenCache avec le même objet) : on en profite, sinon on recalcule.
const _cacheable = (frozen) => !frozen || frozen === _frozenCache;

export function invalidateRosterCache() {
  _rosterSizeCache.clear();
  _roundsForSeasonCache.clear();
}

/**
 * Taille de DIMENSIONNEMENT d'une saison = son roster au PREMIER round.
 * C'est ce qui empêche un ajout en cours de saison de décaler la finale.
 */
export function getSeasonRosterSize(seasonNumber, frozen = null) {
  const key = `${seasonNumber}`;
  const cacheable = _cacheable(frozen);
  if (cacheable && _rosterSizeCache.has(key)) return _rosterSizeCache.get(key);

  const startRound = getSeasonStartRound(seasonNumber, frozen);
  const size = PARTICIPANTS.filter((p) =>
    isParticipantInRound(p, startRound, startRound),
  ).length;

  if (cacheable) _rosterSizeCache.set(key, size);
  return size;
}

/**
 * Participants concernés par une saison : présents à au moins un de ses rounds
 * (donc y compris une entrée en cours de saison via activeFromRound).
 */
export function getSeasonRoster(seasonNumber, frozen = null) {
  const startRound = getSeasonStartRound(seasonNumber, frozen);
  const endRound = startRound + getRoundsForSeason(seasonNumber, frozen) - 1;
  return PARTICIPANTS.filter((p) =>
    isParticipantInRound(p, endRound, startRound),
  );
}

export function setFrozenCache(cache) {
  _frozenCache = cache || null;
  invalidateRosterCache();
}

export function getFrozenCache() {
  return _frozenCache;
}

/**
 * Retourne les bornes RÉELLES d'une saison si elle est figée dans le cache,
 * sinon null. Utilisé en interne par getRoundsForSeason/getSeasonStartRound.
 *
 * @returns {object|null} { startRound, endRound, roundsCount, isCompleted } ou null
 */
function _getRealSeasonBounds(seasonNumber, frozen) {
  const data = frozen || _frozenCache;
  if (!data?.rounds) return null;

  const frozenRoundsOfSeason = Object.values(data.rounds)
    .filter(
      (r) => r && Number(r.seasonNumber) === Number(seasonNumber) && r.frozen,
    )
    .map((r) => Number(r.roundNumber))
    .sort((a, b) => a - b);

  if (frozenRoundsOfSeason.length === 0) return null;

  const startRound = frozenRoundsOfSeason[0];
  const lastFrozen = frozenRoundsOfSeason[frozenRoundsOfSeason.length - 1];
  const isCompleted =
    !!data.eliminatedChallengeRankings?.[String(seasonNumber)];

  return {
    startRound,
    endRound: isCompleted ? lastFrozen : null, // null pour saison en cours
    roundsCount: isCompleted ? frozenRoundsOfSeason.length : null,
    isCompleted,
  };
}

/**
 * Nombre de rounds de la saison en cours (ou de `seasonNumber` si fourni).
 * Délègue à getRoundsForSeason pour bénéficier des bornes figées et du
 * dimensionnement sur le roster de début de saison.
 */
export function getRoundsPerSeason(seasonNumber = null) {
  const s = seasonNumber ?? getSeasonNumber(new Date());
  return getRoundsForSeason(s);
}

/**
 * Retourne le nombre de rounds pour une saison donnée.
 * Saison standard = ceil((N-1)/2), Saison équipe = ceil((N-1)/3) + 1 (finale)
 *
 * Si la saison est figée et terminée dans le cache, retourne le nombre RÉEL
 * de rounds figés. Sinon retourne le calcul théorique.
 *
 * @param {number} seasonNumber
 * @param {Object} [frozen] - Cache /api/frozen-results explicite (ou utilise _frozenCache)
 */
export function getRoundsForSeason(seasonNumber, frozen = null) {
  const key = `${seasonNumber}`;
  const cacheable = _cacheable(frozen);
  if (cacheable && _roundsForSeasonCache.has(key))
    return _roundsForSeasonCache.get(key);

  const value = _computeRoundsForSeason(seasonNumber, frozen);
  if (cacheable) _roundsForSeasonCache.set(key, value);
  return value;
}

function _computeRoundsForSeason(seasonNumber, frozen) {
  // 1. Si saison terminée dans le cache → vraie valeur
  const bounds = _getRealSeasonBounds(seasonNumber, frozen);
  if (bounds && bounds.isCompleted) {
    return bounds.roundsCount;
  }

  // 2. Sinon calcul théorique (saison en cours ou pas de cache).
  // On dimensionne sur le roster du PREMIER round de la saison, pas sur
  // PARTICIPANTS.length : un athlète ajouté en cours de saison ne doit pas
  // décaler la finale ni changer la durée de la saison.
  const seasonType = getSeasonType(seasonNumber);
  const count = getSeasonRosterSize(seasonNumber, frozen) || 13;

  if (seasonType?.hasDeadline) {
    // La finale est posée par le planificateur dans round_configs (type 'finale')
    const startRound = getSeasonStartRound(seasonNumber, frozen);
    for (let r = startRound; r < startRound + 40; r++) {
      if (roundConfigsRaw[String(r)]?.type === "finale") return r - startRound + 1;
    }
  }

  if (seasonType?.isTeamBased) {
    // Miroir de getRoundsForTeamSeason (backend) : floor(count / teamSize)
    // équipes, les joueurs en surplus complètent des équipes existantes.
    // Chaque round retire une équipe jusqu'à la finale à 2, +1 round pour la
    // finale des éliminés.
    const { teamSize } = getTeamSettings(seasonNumber);
    if (count < teamSize * 2) return 2;
    return Math.floor(count / teamSize);
  }

  return getSeasonRoundCount(count);
}

/**
 * Nombre de rounds d'une saison individuelle — SOURCE UNIQUE de la formule.
 * Miroir exact de backend/shared-config.js::getSeasonRoundCount.
 *
 * On élimine `eliminationsPerRound` joueurs par round jusqu'à n'en garder que
 * `finalistsCount`, puis un round de finale les départage. D'où le « + 1 ».
 *
 * Exemple avec 16 joueurs, 2 éliminations/round, 4 finalistes :
 *   ceil((16-4)/2) + 1 = 6 + 1 = 7 rounds
 *   R1 16→14, R2 →12, R3 →10, R4 →8, R5 →6, R6 →4, R7 finale 4→1
 */
export function getSeasonRoundCount(
  totalParticipants,
  eliminationsPerRound = CHALLENGE_CONFIG.eliminationsPerRound,
  finalistsCount = CHALLENGE_CONFIG.finalistsCount,
) {
  const toEliminate = Math.max(0, totalParticipants - finalistsCount);
  return Math.ceil(toEliminate / eliminationsPerRound) + 1;
}

/**
 * Retourne le round global du premier round d'une saison.
 * Si la saison N existe dans le cache figé → utilise le vrai startRound.
 * Sinon → accumule les durées théoriques des saisons précédentes.
 *
 * @param {number} seasonNumber
 * @param {Object} [frozen] - Cache explicite
 */
export function getSeasonStartRound(seasonNumber, frozen = null) {
  // 1. Si la saison existe dans le cache → vraie valeur (lit directement)
  const bounds = _getRealSeasonBounds(seasonNumber, frozen);
  if (bounds) {
    return bounds.startRound;
  }

  // 2. Sinon : accumuler les rounds des saisons précédentes
  // (chaque getRoundsForSeason() utilisera le cache pour les saisons figées)
  let globalRound = 1;
  for (let s = 1; s < seasonNumber; s++) {
    globalRound += getRoundsForSeason(s, frozen);
  }
  return globalRound;
}

export function getTotalSeasons() {
  // Saisons entièrement contenues dans l'année
  const yearEnd = new Date(CHALLENGE_CONFIG.yearEndDate);
  let s = 0;
  while (s < 100 && getSeasonDates(s + 1).end <= yearEnd) s++;
  return s;
}

/**
 * Retourne le numéro de saison pour une date donnée.
 * Priorité : on s'appuie sur `eliminatedChallengeRankings` du backend
 * (= saisons figées) pour déduire la saison courante. Si la saison N
 * est figée, on est dans la saison N+1.
 *
 * Fallback : calcul théorique basé sur les durées de saison
 * (peut se tromper si une saison a été raccourcie/allongée par des
 * règles spéciales handicap ou multi-éliminations).
 *
 * @param {Date} date
 * @param {Object} [frozenData] - Cache de /api/frozen-results pour la détection robuste
 */
export function getSeasonNumber(date, frozenData = null) {
  const data = frozenData || _frozenCache;
  // 1. DÉTECTION ROBUSTE : on prend la dernière saison figée + 1.
  if (data?.eliminatedChallengeRankings) {
    const frozenSeasonNumbers = Object.keys(data.eliminatedChallengeRankings)
      .map((k) => Number(k))
      .filter((n) => !isNaN(n))
      .sort((a, b) => b - a);
    if (frozenSeasonNumbers.length > 0) {
      return frozenSeasonNumbers[0] + 1;
    }
  }

  // 2. FALLBACK : calcul théorique (rounds cumulés des saisons)
  const round = getGlobalRoundNumber(date);
  let s = 1;
  while (s <= 20) {
    const lastRound = getSeasonStartRound(s, data) + getRoundsForSeason(s, data) - 1;
    if (round <= lastRound) return s;
    s++;
  }
  return s;
}

export function getSeasonDates(seasonNumber, frozen = null) {
  const startRound = getSeasonStartRound(seasonNumber, frozen);
  const lastRound = startRound + getRoundsForSeason(seasonNumber, frozen) - 1;
  const start = getRoundDates(startRound).start;
  const end = getRoundDates(lastRound).end;
  const yearEnd = new Date(CHALLENGE_CONFIG.yearEndDate);
  return {
    start,
    end: end > yearEnd ? yearEnd : end,
  };
}

// Début du challenge à MINUIT LOCAL (fuseau du navigateur = Paris pour les
// joueurs). `new Date('2026-02-02')` serait en UTC → décalage d'1h qui laisse un
// trou 00h-01h entre deux rounds. On parse donc les composantes Y/M/D en local,
// à l'identique du backend (shared-config.getRoundDates).
function challengeStartLocalMidnight() {
  const [y, m, d] = String(CHALLENGE_CONFIG.yearStartDate)
    .split("-")
    .map(Number);
  return new Date(y, m - 1, d);
}

export function getGlobalRoundNumber(date) {
  const ts = new Date(date).getTime();
  for (let r = 1; r <= 1000; r++) {
    if (ts <= getRoundDates(r).end.getTime()) return r;
  }
  return 1000;
}

export function getRoundInSeason(date, frozen = null) {
  const globalRound = getGlobalRoundNumber(date);
  const seasonNumber = getSeasonNumber(date, frozen);
  const seasonStartRound = getSeasonStartRound(seasonNumber, frozen);
  return globalRound - seasonStartRound + 1;
}

// Durée de chaque round, en jours (miroir de backend/shared-config.js).
// Par défaut CHALLENGE_CONFIG.roundDurationDays ; les saisons Deadline la
// surchargent via round_configs (durationDays). Les dates d'un round sont le
// cumul des durées des rounds précédents.
const ROUND_DURATIONS = {};

export function setRoundDurations(durationsOrConfigs) {
  for (const key of Object.keys(ROUND_DURATIONS)) delete ROUND_DURATIONS[key];
  for (const [round, value] of Object.entries(durationsOrConfigs || {})) {
    const days = Number(typeof value === "object" ? value?.durationDays : value);
    if (Number.isInteger(days) && days >= 1 && days <= 14) {
      ROUND_DURATIONS[Number(round)] = days;
    }
  }
}

export function getRoundDuration(globalRoundNumber) {
  return ROUND_DURATIONS[globalRoundNumber] || CHALLENGE_CONFIG.roundDurationDays;
}

export function getRoundDates(globalRoundNumber) {
  const base = challengeStartLocalMidnight();
  let offsetDays = (globalRoundNumber - 1) * CHALLENGE_CONFIG.roundDurationDays;
  for (const [r, days] of Object.entries(ROUND_DURATIONS)) {
    if (Number(r) < globalRoundNumber) {
      offsetDays += days - CHALLENGE_CONFIG.roundDurationDays;
    }
  }
  const y = base.getFullYear(), m = base.getMonth(), d = base.getDate();
  const start = new Date(y, m, d + offsetDays);
  const end = new Date(y, m, d + offsetDays + getRoundDuration(globalRoundNumber) - 1, 23, 59, 59, 999);
  return { start, end };
}

/**
 * Jour courant dans un round (1 = premier jour), en jours du calendrier.
 * Pas en tranches de 24 h : un round qui contient un changement d'heure a un
 * jour de 23 h ou de 25 h, et le jour suivant aurait commencé à 23h (hiver)
 * ou à 1h (été).
 */
export function getDayInRound(date = new Date(), globalRoundNumber = getGlobalRoundNumber(date)) {
  const { start } = getRoundDates(globalRoundNumber);
  const d = new Date(date);
  const day = (x) => Date.UTC(x.getFullYear(), x.getMonth(), x.getDate());
  return Math.round((day(d) - day(start)) / (1000 * 60 * 60 * 24)) + 1;
}

/**
 * Jokers : pas de joker joué sur un round pendant ses 2 derniers jours (le
 * programmer pour le round suivant reste possible). Dernier jour autorisé :
 * durée - 2, au moins le jour 1. Miroir de backend/shared-config.js::getLastJokerDay.
 */
export const JOKER_LOCKED_LAST_DAYS = 2;
export function getLastJokerDay(globalRoundNumber) {
  return Math.max(1, getRoundDuration(globalRoundNumber) - JOKER_LOCKED_LAST_DAYS);
}

/**
 * Le round est-il la finale ? Le dernier round prévu de la saison, ou plus tôt
 * dès qu'il ne reste que finalistsCount joueurs en lice (miroir de
 * calculateRoundResults du serveur). Saisons Deadline : finale planifiée
 * (round_configs), pas ces critères.
 * @param {number|null} [activeCount] - joueurs en lice au début du round
 */
export function isFinaleRound(roundInSeason, seasonNumber, frozen = null, activeCount = null) {
  const sn = seasonNumber || getSeasonNumber(new Date(), frozen);
  if (getSeasonType(sn)?.hasDeadline) return false;
  if (roundInSeason === getRoundsForSeason(sn, frozen)) return true;
  return activeCount != null && activeCount > 0 && activeCount <= (Number(CHALLENGE_CONFIG.finalistsCount) || 1);
}

export function isLastDayOfRound(date, globalRoundNumber) {
  const roundDates = getRoundDates(globalRoundNumber);
  const today = new Date(date);
  today.setHours(0, 0, 0, 0);
  const endDay = new Date(roundDates.end);
  endDay.setHours(0, 0, 0, 0);
  return today.getTime() === endDay.getTime();
}

// ============================================
// GÉNÉRATION DU PLANNING DES ROUNDS
// ============================================

// Overrides manuels des règles spéciales (chargé depuis le serveur)
let specialRulesOverrides = {};
// Config brute par round (nbEliminations, type, specialRule), même source que ci-dessus
let roundConfigsRaw = {};

/**
 * Charge les overrides de règles spéciales depuis le serveur.
 * Source: /api/round-configs (round_configs.json), la même config que
 * l'admin sauvegarde depuis la page de configuration des rounds.
 */
export async function loadSpecialRulesOverrides() {
  try {
    const response = await fetchWithTimeout("/api/round-configs", 5000);
    if (response.ok) {
      const roundConfigs = await response.json();
      roundConfigsRaw = roundConfigs;
      setRoundDurations(roundConfigs);
      invalidateRosterCache();
      specialRulesOverrides = {};
      for (const [roundNumber, config] of Object.entries(roundConfigs)) {
        if (config?.specialRule && config.specialRule !== "standard") {
          specialRulesOverrides[roundNumber] = config.specialRule;
        }
      }
    }
  } catch (e) {
    console.warn("Impossible de charger les règles spéciales:", e);
  }
}

/**
 * Retourne la règle spéciale pour un round donné (depuis les overrides serveur)
 */
export function getSpecialRuleForRound(globalRoundNumber) {
  const rule = specialRulesOverrides[String(globalRoundNumber)] || null;
  // Règles L54 : pas de règle spéciale avant sa saison de déblocage (comme le gel)
  if (rule && rulesActive() && !mechanicActive("specialRules", getSeasonNumber(getRoundDates(globalRoundNumber).start))) return null;
  return rule;
}

/**
 * Retourne le nombre d'éliminations configuré explicitement par l'admin pour ce
 * round (prioritaire sur l'override d'une règle spéciale type Handicap), ou null
 * si aucune config admin n'existe pour ce round.
 */
export function getEffectiveNbEliminations(globalRoundNumber) {
  const config = roundConfigsRaw[String(globalRoundNumber)];
  return config?.nbEliminations !== undefined ? config.nbEliminations : null;
}

export function generateRoundsSchedule() {
  const schedule = [];
  const totalSeasons = getTotalSeasons();
  let globalRound = 1;

  for (let s = 1; s <= totalSeasons; s++) {
    const roundsThisSeason = getRoundsForSeason(s);
    const seasonType = getSeasonType(s);

    for (let r = 1; r <= roundsThisSeason; r++) {
      // La règle est "standard" par défaut, les overrides sont appliqués dynamiquement via getSpecialRuleForRound()
      let rule = "standard";

      // Appliquer l'override si défini manuellement par l'admin
      const override = specialRulesOverrides[String(globalRound)];
      if (override && !seasonType?.isTeamBased && r !== roundsThisSeason) {
        rule = override;
      }

      schedule.push({
        number: globalRound,
        season: s,
        seasonType: seasonType?.id || "standard",
        roundInSeason: r,
        rule,
        dates: getRoundDates(globalRound),
      });
      globalRound++;
    }
  }

  return schedule;
}

export const ROUNDS_SCHEDULE = generateRoundsSchedule();

export function getRoundInfo(globalRoundNumber) {
  const schedule = ROUNDS_SCHEDULE[globalRoundNumber - 1];
  if (!schedule) return null;
  const rule = ROUND_RULES[schedule.rule] || ROUND_RULES.standard;
  return { ...schedule, ruleDetails: rule };
}

// ============================================
// FORMATION DES ÉQUIPES (Saison Team)
// ============================================
// L'ALGORITHME de formation d'équipes a une source unique :
// public/shared/team-formation.js, chargé en <script> classique AVANT ce module
// sur les pages qui forment des équipes (index, demo, stats, dashboard). Le
// backend consomme le même fichier via require, garantissant des équipes
// identiques pour un même seed. Ne PAS réintroduire d'implémentation ici.
export const formBalancedTeams = (
  athletes,
  pointsMap,
  seed = 0,
  teamSize = 3,
) =>
  window.TeamFormation.formBalancedTeams(athletes, pointsMap, seed, teamSize);

/**
 * Carte d'équilibrage d'un round de saison Équipes, identique à celle du
 * backend : D+ depuis le 1er janvier (+ corrections) si la saison est réglée
 * sur 'elevation', sinon les points du classement général (pointsMap).
 */
export const getTeamBalanceMap = (seasonNumber, globalRound, athletes, activities, pointsMap) => {
  const settings = getTeamSettings(seasonNumber);
  if (settings.balanceBy !== "elevation") return pointsMap;
  return window.TeamFormation.buildElevationBalanceMap(
    athletes,
    activities,
    getRoundDates(globalRound).start,
    { adjustments: settings.elevationAdjustments, isValidSport: (t) => !t || isValidSport(t) },
  );
};

/**
 * Couleurs d'équipe (données présentationnelles, identiques backend/frontend).
 * Gardées ici en littéral pour que config.js reste autonome au chargement,
 * y compris sur les pages qui n'incluent pas team-formation.js.
 */
export const TEAM_COLORS = [
  { bg: "rgba(249, 115, 22, 0.15)", border: "#f97316", name: "Orange" },
  { bg: "rgba(34, 211, 238, 0.15)", border: "#22d3ee", name: "Cyan" },
  { bg: "rgba(168, 85, 247, 0.15)", border: "#a855f7", name: "Violet" },
  { bg: "rgba(16, 185, 129, 0.15)", border: "#10b981", name: "Vert" },
  { bg: "rgba(244, 63, 94, 0.15)", border: "#f43f5e", name: "Rose" },
  { bg: "rgba(234, 179, 8, 0.15)", border: "#eab308", name: "Or" },
];

// ============================================
// GESTION DES INSCRIPTIONS TARDIVES
// ============================================

/**
 * Vérifie si un participant était inscrit avant le début du challenge
 * @param {Object} participant - Le participant avec sa date d'inscription
 * @returns {boolean} true si inscrit à temps pour le challenge principal
 */
export function wasRegisteredBeforeStart(participant) {
  if (!participant.registeredAt) {
    // Si pas de date d'inscription, on considère qu'il était là au début
    return true;
  }

  const registrationDate = new Date(participant.registeredAt);
  const challengeStart = new Date(CHALLENGE_CONFIG.yearStartDate);

  return registrationDate < challengeStart;
}

/**
 * Retourne la liste des participants éligibles au challenge principal
 * (ceux inscrits AVANT le début du challenge)
 */
export function getEligibleParticipants() {
  return PARTICIPANTS.filter((p) => wasRegisteredBeforeStart(p));
}

/**
 * Retourne la liste des participants inscrits en retard
 * (directement dans le challenge des éliminés)
 */
export function getLateRegistrations() {
  return PARTICIPANTS.filter((p) => !wasRegisteredBeforeStart(p));
}

// ============================================
// COULEURS ET VISUELS DES ATHLÈTES
// ============================================
export const ATHLETE_COLORS = [
  "#f97316",
  "#22d3ee",
  "#a855f7",
  "#10b981",
  "#f43f5e",
  "#eab308",
  "#3b82f6",
  "#ec4899",
  "#14b8a6",
  "#f59e0b",
  "#8b5cf6",
  "#06b6d4",
  "#84cc16",
];

const colorMap = {};
export function getAthleteColor(id) {
  const c =
    colorMap[id] ||
    (colorMap[id] =
      ATHLETE_COLORS[Object.keys(colorMap).length % ATHLETE_COLORS.length]);
  // DA « Atelier » : même rang de couleur, pris dans la palette (tokens.css --ath-N)
  if (typeof document !== "undefined" && document.documentElement.classList.contains("da-atelier")) {
    const v = getComputedStyle(document.documentElement).getPropertyValue("--ath-" + ATHLETE_COLORS.indexOf(c)).trim();
    if (v) return v;
  }
  return c;
}

export function getAthleteInitials(id) {
  const p = getParticipantById(id);
  if (!p) return "?";
  const n = p.name.split(" ");
  return n.length >= 2
    ? n[0][0] + n[1][0]
    : p.name.substring(0, 2).toUpperCase();
}

// ============================================
// CONFIG DE L'ÉDITION AFFICHÉE (L33, L50)
// ============================================
/**
 * Applique la config d'une édition (réponse de /api/config) sur les
 * constantes ci-dessus. Celles-ci portent les réglages de versant-2026
 * (identifiant, dates, planning par défaut avec saisons en équipes) : pour
 * cette édition, rien ne change. Pour une autre, ses réglages remplacent ceux
 * par défaut et son planning (chargé ensuite par loadSeasonPlanning) remplace
 * entièrement celui par défaut.
 * Source unique : moteur serveur (engine-worker.mjs) et navigateur.
 */
export function applyEditionConfig(editionConfig) {
  const challenge = editionConfig?.challenge;
  if (!challenge || challenge.leagueId === CHALLENGE_CONFIG.leagueId) return false;
  Object.assign(CHALLENGE_CONFIG, challenge);
  if (rulesActive()) applyRulesToCatalog();
  for (const season of Object.keys(SEASON_PLANNING)) delete SEASON_PLANNING[season];
  // Libellés (L52) : nom de la ligue et de l'édition, année de départ
  if (challenge.leagueName) CHALLENGE_CONFIG.name = challenge.leagueName;
  CHALLENGE_CONFIG.editionId = String(challenge.editionId || CHALLENGE_CONFIG.editionId);
  CHALLENGE_CONFIG.fullName = `Challenge ${CHALLENGE_CONFIG.name} ${CHALLENGE_CONFIG.editionId}`;
  CHALLENGE_CONFIG.dataYear = Number(String(CHALLENGE_CONFIG.yearStartDate).slice(0, 4));
  return true;
}

/** Libellé du multiplicateur : ×1,25 aux règles L54, ×1.5 sinon. */
export function multiplierLabel() {
  return rulesActive() ? "×1,25" : "×1.5";
}

/**
 * Textes des jokers aux règles L54 (les effets eux-mêmes sont calculés par
 * public/shared/edition-rules.js) : multiplicateur ×1,25, voleur limité aux
 * activités de moins de 1 000 m, sabotage sans cible choisie.
 */
function applyRulesToCatalog() {
  Object.assign(JOKER_TYPES.voleur, {
    description: "Vole la meilleure activité de moins de 1 000 m d'un adversaire",
    effect: "Choisis un adversaire (en saison Équipes : une équipe adverse). Tu lui voles sa meilleure activité de moins de 1 000 m de D+ ; ses plus grosses sorties sont à l'abri.",
  });
  Object.assign(JOKER_TYPES.multiplicateur, {
    description: "Multiplie ton D+ par 1,25",
    effect: "×1,25 sur tout ton D+ du round.",
  });
  Object.assign(BONUS_TYPES.embuscade, {
    effect: "Choisis un joueur actif. Une de ses activités (+20 min) est tirée au sort, jamais sa meilleure du round : son D+ lui est retiré et t'est transféré dans le challenge des éliminés. S'il n'a qu'une activité, tu en prends la moitié.",
  });
  Object.assign(BONUS_TYPES.kamikaze, {
    effect: "Ta cible (joueur actif de ton choix) perd 25 % de son D+ du round ; toi, tu ne perds que 10 % du tien.",
    parameters: { percentageLost: 10, targetPercentageLost: 25 },
  });
  Object.assign(BONUS_TYPES.malediction, {
    effect: "Tu maudis un joueur parmi les 3 juste au-dessus de toi lors de ton élimination. À chaque fin de round, 15 % de son D+ lui est retiré et ajouté à ton total. L'effet cesse quand il est éliminé.",
    parameters: { percentageStolen: 15, maxTargets: 3 },
  });
  Object.assign(JOKER_TYPES.sabotage, {
    description: "Retire 30 % du D+ du joueur le plus proche de toi",
    effect: "Pas de cible à choisir : à la fin du round, le joueur le plus proche de toi en D+ (au-dessus ou en dessous) perd 30 % de son D+. En saison Équipes : l'équipe la plus proche.",
    requiresTarget: false,
  });
}

/**
 * Libellés de l'édition dans la page (L52) : éléments marqués
 * data-edition="fullName" (« Challenge Versant 2026 »), "name" (nom de la
 * ligue), "editionId" (« 2026 ») ou "startDate" (« 2 février 2026 ») ; titre
 * de l'onglet. Pour versant-2026, les textes sont ceux déjà écrits dans les pages.
 */
export function applyEditionLabels(doc = document) {
  const start = new Date(`${CHALLENGE_CONFIG.yearStartDate}T12:00:00`)
    .toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" })
    .replace(/^1 /, "1er ");
  const values = {
    fullName: CHALLENGE_CONFIG.fullName,
    name: CHALLENGE_CONFIG.name,
    editionId: CHALLENGE_CONFIG.editionId,
    startDate: start,
  };
  for (const el of doc.querySelectorAll("[data-edition]")) {
    if (values[el.dataset.edition] != null) el.textContent = values[el.dataset.edition];
  }
  doc.title = doc.title.replace(/Challenge Versant 2026/, CHALLENGE_CONFIG.fullName);
}

/**
 * Lance fn quand le DOM est prêt. Depuis L50, ce module attend la config de
 * l'édition (ci-dessous) : les pages qui l'importent peuvent démarrer après
 * l'événement DOMContentLoaded, qui ne se produirait alors plus pour elles.
 */
export function onDomReady(fn) {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fn);
  else fn();
}

// Navigateur (L50) : l'édition affichée est choisie par
// shared/edition-session.js ; sa config est appliquée avant que les pages
// (qui importent ce module) ne calculent quoi que ce soit.
if (typeof window !== "undefined" && window.VersantEdition) {
  const edition = await window.VersantEdition.ready;
  if (edition) {
    const response = await fetch("/api/config");
    if (!response.ok) throw new Error(`Config de l'édition indisponible (${response.status})`);
    applyEditionConfig(await response.json());
  }
  onDomReady(() => applyEditionLabels());
}
