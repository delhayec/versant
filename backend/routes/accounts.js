/**
 * ============================================
 * VERSANT - COMPTE ET ADHÉSION À UNE LIGUE (L42)
 * ============================================
 * Décisions du 21/10 : une seule ligue par joueur ; on la rejoint avec son
 * code d'invitation (distinct de l'identifiant de la ligue, régénérable).
 *
 * GET  /api/me (alias /api/auth/me, attendu par login.html)
 * GET  /api/leagues/invite/:code                   nom de la ligue (publique, avant l'inscription)
 * POST /api/leagues/join                           { code }
 * POST /api/leagues/claim-admin                    { code } lien admin (L59)
 * GET  /api/admin/leagues/:leagueId                ligue + code (créé s'il manque)
 * POST /api/admin/leagues/:leagueId/invite-code    nouveau code (l'ancien ne marche plus)
 *
 * Administration : admin de la ligue ou super-admin (rôles, L43), ou mot de
 * passe admin de secours.
 *
 * Ligue sans édition (L59) : le code marche déjà ; les joueurs attendent dans
 * league.json (waiting) et entrent dans la première édition à son lancement.
 * Lien admin (L59) : créé avec la ligue par le super-admin, il fait de son
 * utilisateur l'admin de la ligue ; il ne sert qu'une fois.
 *
 * Réinscription à l'édition suivante (fenêtre des pages joueurs) :
 * GET  /api/me                renewal : la question à poser, ou null
 * POST /api/me/renewal        { answer: yes | no | later, fromEditionId }
 * GET  /api/me/editions       éditions jouées, toutes ligues (menu de la page Stats)
 * Les réponses sont gardées dans league.json (renewals[édition quittée][joueur]).
 * Un « oui » donné avant que l'admin lance l'édition suivante y inscrit le
 * joueur au lancement (routes/leagues.js), comme s'il avait confirmé à temps.
 */

const crypto = require('crypto');

// La question se pose dans les 30 derniers jours de l'édition (ou après sa
// fin), ou dès que l'admin a lancé la suivante.
const RENEWAL_WINDOW_DAYS = 30;
// « Je dois faire le point » : on repose la question 2 jours plus tard.
const RENEWAL_REMIND_DAYS = 2;
const RENEWAL_ANSWERS = ['yes', 'no', 'later'];

/** Jours entre deux dates AAAA-MM-JJ (négatif si b est avant a). */
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);

/**
 * Réinscription à proposer au joueur, ou null : pas d'édition en cours, déjà
 * inscrit à la suivante, ou trop tôt (fin dans plus de 30 jours et suivante
 * pas encore lancée). pending : la fenêtre doit s'ouvrir (pas de réponse,
 * rappel échu, ou « oui » donné avant un lancement qui ne l'a pas inscrit).
 */
function renewalState({ league, athleteId, current, nextEdition, toConfirm, today, now = new Date() }) {
  if (!current || nextEdition) return null;
  const target = toConfirm[0] || null;
  const daysLeft = current.endDate ? daysBetween(today, current.endDate) : null;
  if (!target && (daysLeft === null || daysLeft > RENEWAL_WINDOW_DAYS)) return null;
  const record = league?.renewals?.[current.editionId]?.[String(athleteId)] || null;
  const pending = !record
    || (record.answer === 'later' && (!record.remindAt || record.remindAt <= now.toISOString()))
    || (record.answer === 'yes' && !!target);
  return {
    leagueName: league?.name || null,
    fromEditionId: current.editionId,
    fromEndDate: current.endDate || null,
    target: target
      ? { editionId: target.editionId, startDate: target.startDate, endDate: target.endDate, started: !!target.startDate && target.startDate <= today }
      : null,
    answer: record?.answer || null,
    answeredAt: record?.at || null,
    remindAt: record?.remindAt || null,
    pending
  };
}

// Sans caractères ambigus (0/O, 1/I/L) ; saisi sans casse ni tiret
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function newInviteCode() {
  let code = '';
  for (let i = 0; i < 8; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

const normalizeCode = code => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Code du lien admin (L59) : 16 caractères, impossible à deviner. */
function newAdminCode() {
  let code = '';
  for (let i = 0; i < 16; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code.match(/.{4}/g).join('-');
}

/**
 * @param {Object} deps
 * @param {Object} deps.store - couche de stockage
 * @param {Function} deps.requireAuth - middleware de session
 * @param {Function} deps.isLeagueAdmin - (req, leagueId) → Promise<booléen> (L43)
 * @param {Function} deps.readAccounts - () → Promise<athletes.json>
 * @param {Function} [deps.onJoin] - (cléÉdition, athleteId) après une adhésion (rattrapage des activités)
 * @param {Function} [deps.isSuperAdmin] - (req) → booléen : super-admin ou mot de passe de secours (L59)
 */
function registerAccountRoutes(app, { store, requireAuth, isLeagueAdmin, readAccounts, onJoin, isSuperAdmin = () => false }) {
  async function requireLeagueAdmin(req, res, leagueId) {
    if (await isLeagueAdmin(req, leagueId)) return true;
    res.status(401).json({ error: 'Réservé aux admins de cette ligue' });
    return false;
  }

  /**
   * Ligue d'un compte (au plus une) ; son édition en cours, c'est-à-dire la
   * plus récente déjà commencée parmi les siennes (sinon la première à venir) ;
   * l'édition suivante qu'il a confirmée sans qu'elle ait commencé (L51) ; et
   * les éditions suivantes qu'il n'a pas encore confirmées (L42c).
   */
  async function membership(athleteId) {
    const [leagueId] = await store.leaguesOf(athleteId);
    if (!leagueId) return { league: null, edition: null, nextEdition: null, editionsToConfirm: [] };
    const league = await store.getLeague(leagueId);
    const editions = await store.listLeagueEditions(leagueId);
    // Ligue en préparation (L59) : inscrit, en attente de la première édition
    if (!editions.length) {
      return {
        league: league ? { id: league.id, name: league.name } : { id: leagueId, name: leagueId },
        edition: null, nextEdition: null, editionsToConfirm: [], waiting: true
      };
    }
    const mine = [];
    for (const edition of editions) {
      const participants = await store.listParticipants(edition.key);
      if (participants.some(p => String(p.id) === String(athleteId))) mine.push(edition);
    }
    const today = new Date().toLocaleDateString('sv-SE'); // AAAA-MM-JJ, heure de Paris (TZ du serveur)
    const started = mine.filter(e => !e.startDate || e.startDate <= today);
    const current = started[started.length - 1] || mine[0] || null;
    const latest = mine[mine.length - 1] || null;
    const latestIndex = latest ? editions.findIndex(e => e.key === latest.key) : -1;
    const nextEdition = latest && latest !== current ? latest : null;
    const editionsToConfirm = editions.slice(latestIndex + 1);
    return {
      league: league ? { id: league.id, name: league.name } : { id: leagueId, name: leagueId },
      edition: current,
      nextEdition,
      editionsToConfirm,
      renewal: renewalState({ league, athleteId, current, nextEdition, toConfirm: editionsToConfirm, today })
    };
  }

  async function me(req, res) {
    try {
      const accounts = await readAccounts();
      const account = accounts.find(a => String(a.id) === String(req.athleteId));
      if (!account) return res.status(404).json({ error: 'Compte introuvable' });
      const info = await membership(req.athleteId);
      // Ligues qu'il administre (L59) : la sienne, ou une autre s'il a reçu
      // un lien admin alors qu'il jouait déjà ailleurs
      const adminLeagues = [];
      for (const league of await store.listLeagues()) {
        if (!(league.admins || []).map(String).includes(String(account.id))) continue;
        const editions = await store.listLeagueEditions(league.id);
        const today = new Date().toLocaleDateString('sv-SE');
        const started = editions.filter(e => !e.startDate || e.startDate <= today);
        adminLeagues.push({ id: league.id, name: league.name, editionId: (started[started.length - 1] || editions[0])?.editionId || null });
      }
      res.json({
        athlete: { id: account.id, name: account.name, email: account.email },
        ...info,
        adminLeagues,
        // Rôles (L43) : super-admin (SUPER_ADMIN_EMAILS), admin d'une ligue (league.json)
        roles: {
          superAdmin: !!req.isSuperAdmin,
          leagueAdmin: !!req.isSuperAdmin || adminLeagues.length > 0
        }
      });
    } catch (error) {
      console.error('Erreur /api/me:', error);
      res.status(500).json({ error: 'Erreur serveur' });
    }
  }
  app.get('/api/me', requireAuth, me);
  app.get('/api/auth/me', requireAuth, me);

  /**
   * Réponse du joueur à la réinscription. « oui » : inscrit tout de suite si
   * l'édition suivante est lancée (comme le bouton « Je participe »), sinon
   * noté et appliqué au lancement. « non » : noté, la question ne revient
   * plus (le dashboard permet de changer d'avis). « later » : reposée dans
   * 2 jours. fromEditionId : l'édition que la fenêtre affichait ; si la
   * situation a changé entre-temps, la réponse est refusée.
   */
  app.post('/api/me/renewal', requireAuth, async (req, res) => {
    try {
      const answer = req.body?.answer;
      if (!RENEWAL_ANSWERS.includes(answer)) return res.status(400).json({ error: 'Réponse attendue : yes, no ou later' });
      const info = await membership(req.athleteId);
      if (!info.renewal) return res.status(409).json({ error: 'Aucune réinscription à faire pour l\'instant' });
      const from = String(info.renewal.fromEditionId);
      if (req.body?.fromEditionId != null && String(req.body.fromEditionId) !== from) {
        return res.status(409).json({ error: 'La situation a changé : recharge la page' });
      }

      const now = new Date();
      const record = { answer, at: now.toISOString() };
      if (answer === 'later') record.remindAt = new Date(now.getTime() + RENEWAL_REMIND_DAYS * 86400000).toISOString();
      const target = info.editionsToConfirm[0] || null;
      if (answer === 'yes' && target) {
        await store.addParticipant(target.key, req.athleteId, now.toISOString());
        record.editionId = target.editionId;
        if (onJoin) onJoin(target.key, req.athleteId);
      }
      await store.modifyLeague(info.league.id, league => {
        league.renewals = league.renewals || {};
        league.renewals[from] = { ...(league.renewals[from] || {}), [String(req.athleteId)]: record };
        return league;
      });
      console.log(`Réinscription ${info.league.id} après ${from} : ${req.athleteId} répond ${answer}${record.editionId ? ` (inscrit à ${record.editionId})` : ''}`);

      const updated = await membership(req.athleteId);
      res.json({ success: true, answer, joined: record.editionId || null, renewal: updated.renewal, nextEdition: updated.nextEdition });
    } catch (error) {
      console.error('Erreur réinscription:', error);
      res.status(500).json({ error: 'Erreur serveur' });
    }
  });

  /**
   * Éditions déjà commencées auxquelles le joueur participe ou a participé,
   * toutes ligues confondues, de la plus récente à la plus ancienne : menu
   * « Édition » de la page Stats. isDefault : celle que les pages affichent
   * sans ?ligue= (son édition en cours).
   */
  app.get('/api/me/editions', requireAuth, async (req, res) => {
    try {
      const today = new Date().toLocaleDateString('sv-SE'); // AAAA-MM-JJ, heure de Paris (TZ du serveur)
      const { edition: current } = await membership(req.athleteId);
      const editions = [];
      for (const league of await store.listLeagues()) {
        for (const edition of await store.listLeagueEditions(league.id)) {
          if (edition.startDate && edition.startDate > today) continue;
          const participants = await store.listParticipants(edition.key);
          if (!participants.some(p => String(p.id) === String(req.athleteId))) continue;
          editions.push({
            leagueId: edition.leagueId,
            leagueName: league.name || edition.leagueId,
            editionId: edition.editionId,
            startDate: edition.startDate || null,
            endDate: edition.endDate || null,
            ended: !!edition.endDate && edition.endDate < today,
            isDefault: !!current && current.key === edition.key
          });
        }
      }
      editions.sort((a, b) => String(b.startDate || '').localeCompare(String(a.startDate || '')));
      res.json({ editions });
    } catch (error) {
      console.error('Erreur éditions du joueur:', error);
      res.status(500).json({ error: 'Erreur serveur' });
    }
  });

  /**
   * Vérification d'un code avant l'inscription (L55) : publique, ne renvoie
   * que le nom de la ligue. Essais limités par adresse (30 par 10 minutes)
   * pour qu'on ne puisse pas deviner les codes en masse. Derrière nginx,
   * l'adresse du joueur est dans X-Real-IP / X-Forwarded-For.
   */
  const codeChecks = new Map();
  const CHECK_WINDOW_MS = 10 * 60 * 1000;
  const CHECK_MAX = 30;
  app.get('/api/leagues/invite/:code', async (req, res) => {
    try {
      const client = req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip;
      const now = Date.now();
      if (codeChecks.size > 10000) codeChecks.clear();
      let entry = codeChecks.get(client);
      if (!entry || now - entry.since > CHECK_WINDOW_MS) {
        entry = { count: 0, since: now };
        codeChecks.set(client, entry);
      }
      if (++entry.count > CHECK_MAX) {
        return res.status(429).json({ error: 'Trop d\'essais : réessaie dans quelques minutes' });
      }

      const code = normalizeCode(req.params.code);
      const league = code.length === 8
        ? (await store.listLeagues()).find(l => l.inviteCode && normalizeCode(l.inviteCode) === code)
        : null;
      if (!league) return res.status(404).json({ error: 'Code d\'invitation inconnu' });
      // Sans édition (L59) : on peut déjà la rejoindre, en attendant la première
      const editions = await store.listLeagueEditions(league.id);
      res.json({ league: { name: league.name }, ...(editions.length ? {} : { waiting: true }) });
    } catch (error) {
      console.error('Erreur vérification du code:', error);
      res.status(500).json({ error: 'Erreur serveur' });
    }
  });

  app.post('/api/leagues/join', requireAuth, async (req, res) => {
    try {
      const code = normalizeCode(req.body?.code);
      if (!code) return res.status(400).json({ error: 'Code d\'invitation manquant' });

      const league = (await store.listLeagues()).find(l => l.inviteCode && normalizeCode(l.inviteCode) === code);
      if (!league) return res.status(404).json({ error: 'Code d\'invitation inconnu' });

      const current = await store.leaguesOf(req.athleteId);
      if (current.includes(league.id)) {
        return res.json({ success: true, alreadyMember: true, league: { id: league.id, name: league.name } });
      }
      if (current.length > 0) {
        return res.status(409).json({ error: 'Tu fais déjà partie d\'une ligue : on ne peut en rejoindre qu\'une' });
      }

      const editions = await store.listLeagueEditions(league.id);
      const edition = editions[editions.length - 1];
      if (!edition) {
        // Ligue en préparation (L59) : en attente, inscrit à la première édition à son lancement
        await store.modifyLeague(league.id, current => {
          current.waiting = current.waiting || [];
          if (!current.waiting.some(w => String(w.id) === String(req.athleteId))) {
            current.waiting.push({ id: String(req.athleteId), joined_at: new Date().toISOString() });
          }
          return current;
        });
        console.log(`${req.athleteId} rejoint la ligue ${league.id} (en attente de la première édition)`);
        return res.json({ success: true, waiting: true, league: { id: league.id, name: league.name } });
      }

      await store.addParticipant(edition.key, req.athleteId, new Date().toISOString());
      console.log(`${req.athleteId} rejoint la ligue ${league.id} (édition ${edition.editionId})`);
      if (onJoin) onJoin(edition.key, req.athleteId);

      res.json({ success: true, league: { id: league.id, name: league.name }, edition });
    } catch (error) {
      console.error('Erreur adhésion:', error);
      res.status(500).json({ error: 'Erreur serveur' });
    }
  });

  /**
   * Devenir admin d'une ligue avec son lien admin (L59). Le lien ne sert
   * qu'une fois : le super-admin en recrée un au besoin.
   */
  app.post('/api/leagues/claim-admin', requireAuth, async (req, res) => {
    try {
      const code = normalizeCode(req.body?.code);
      const league = code.length === 16
        ? (await store.listLeagues()).find(l => l.adminCode && normalizeCode(l.adminCode) === code)
        : null;
      if (!league) return res.status(404).json({ error: 'Lien admin inconnu ou déjà utilisé : demande-en un nouveau' });
      await store.modifyLeague(league.id, current => {
        current.admins = [...new Set([...(current.admins || []).map(String), String(req.athleteId)])];
        delete current.adminCode;
        return current;
      });
      console.log(`${req.athleteId} devient admin de la ligue ${league.id} (lien admin)`);
      res.json({ success: true, league: { id: league.id, name: league.name } });
    } catch (error) {
      console.error('Erreur lien admin:', error);
      res.status(500).json({ error: 'Erreur serveur' });
    }
  });

  /**
   * Ligue pour l'admin, avec son code d'invitation (créé à la première
   * demande), les inscrits en attente de la première édition, et les réglages
   * de chaque édition (L59). Le lien admin n'est montré qu'au super-admin.
   */
  app.get('/api/admin/leagues/:leagueId', async (req, res) => {
    try {
      if (!ID_PATTERN.test(req.params.leagueId)) return res.status(404).json({ error: 'Ligue introuvable' });
      if (!(await requireLeagueAdmin(req, res, req.params.leagueId))) return;
      const league = await store.getLeague(req.params.leagueId);
      if (!league) return res.status(404).json({ error: 'Ligue introuvable' });
      if (!league.inviteCode) {
        league.inviteCode = newInviteCode();
        await store.saveLeague(league);
      }
      const accounts = await readAccounts();
      const nameOf = id => accounts.find(a => String(a.id) === String(id))?.name || String(id);
      const editions = [];
      for (const edition of await store.listLeagueEditions(league.id)) {
        const config = (await store.editionContext(edition.key))?.config || {};
        editions.push({
          ...edition,
          settings: {
            roundDurationDays: config.roundDurationDays,
            eliminationsPerRound: config.eliminationsPerRound,
            finalistsCount: config.finalistsCount,
            // Règles L54 : calendrier des mécaniques (null : édition aux règles d'origine)
            mechanics: config.rules?.mechanics || null
          }
        });
      }
      const { adminCode, ...visible } = league;
      res.json({
        league: {
          ...visible,
          ...(isSuperAdmin(req) && adminCode ? { adminCode } : {}),
          waiting: (league.waiting || []).map(w => ({ ...w, name: nameOf(w.id) }))
        },
        editions
      });
    } catch (error) {
      console.error('Erreur ligue admin:', error);
      res.status(500).json({ error: 'Erreur serveur' });
    }
  });

  /** Nouveau code d'invitation : l'ancien cesse de fonctionner. */
  app.post('/api/admin/leagues/:leagueId/invite-code', async (req, res) => {
    try {
      if (!ID_PATTERN.test(req.params.leagueId)) return res.status(404).json({ error: 'Ligue introuvable' });
      if (!(await requireLeagueAdmin(req, res, req.params.leagueId))) return;
      const league = await store.getLeague(req.params.leagueId);
      if (!league) return res.status(404).json({ error: 'Ligue introuvable' });
      league.inviteCode = newInviteCode();
      await store.saveLeague(league);
      console.log(`Nouveau code d'invitation pour la ligue ${league.id}`);
      res.json({ success: true, inviteCode: league.inviteCode });
    } catch (error) {
      console.error('Erreur code d\'invitation:', error);
      res.status(500).json({ error: 'Erreur serveur' });
    }
  });
}

module.exports = { registerAccountRoutes, newInviteCode, newAdminCode, normalizeCode };
