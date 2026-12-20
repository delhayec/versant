/**
 * ============================================
 * VERSANT - RÉINSCRIPTION À L'ÉDITION SUIVANTE
 * ============================================
 * Fenêtre proposée au joueur connecté quand /api/me annonce une réinscription
 * en attente (renewal.pending) : dans les 30 derniers jours de son édition, ou
 * dès que l'admin a lancé la suivante (backend/routes/accounts.js).
 *
 * Trois réponses, enregistrées par le serveur (POST /api/me/renewal) :
 * - oui : inscrit à l'édition suivante (tout de suite si elle est lancée,
 *   sinon à son lancement) ;
 * - non : la question ne revient plus (on peut changer d'avis au dashboard) ;
 * - « je dois faire le point » : reposée 2 jours plus tard.
 * Fermée sans répondre (Échap, croix, clic à côté) : rien jusqu'à la prochaine
 * session du navigateur.
 *
 * window.VersantRenewal.open() rouvre la fenêtre (dashboard : changer
 * d'avis) ; après une réponse, l'événement « versant:renewal » est émis.
 *
 * Aperçu (design/planche-reinscription.html) : window.VERSANT_RENEWAL_PREVIEW
 * posé avant ce script coupe l'ouverture automatique ;
 * VersantRenewal.preview(renewal) montre la fenêtre avec des données
 * fournies, et les réponses ne sont jamais envoyées au serveur.
 * Styles : css/da/components.css (« Réinscription »).
 */
(function () {
  'use strict';

  const DISMISS_KEY = 'versant_renewal_dismissed';
  const escapeHtml = text => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // « 1er février 2027 », « 31 décembre 2026 »
  const formatDay = day => (day
    ? new Date(String(day).length === 10 ? `${day}T12:00:00` : day)
      .toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }).replace(/^1 /, '1er ')
    : '');

  let token = null;
  try { token = localStorage.getItem('versant_token'); } catch { /* stockage bloqué */ }

  let renewal = null;
  let dialog = null;
  let previewing = false;   // aperçu : réponses simulées, rien n'est envoyé

  async function loadRenewal() {
    const res = await fetch('/api/me', { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
    if (!res.ok) return null;
    const me = await res.json();
    return me?.renewal || null;
  }

  /** Édition suivante : celle lancée par l'admin, sinon l'année suivante si les éditions sont des années. */
  function nextLabel(r) {
    if (r.target) return r.target.editionId;
    return /^\d{4}$/.test(String(r.fromEditionId)) ? String(Number(r.fromEditionId) + 1) : null;
  }

  function situation(r) {
    const today = new Date().toLocaleDateString('sv-SE');
    const next = nextLabel(r);
    if (r.target && r.target.started) {
      return `L'édition ${escapeHtml(next)} a commencé le ${formatDay(r.target.startDate)}. En t'inscrivant maintenant, tu entres en jeu à la saison suivante.`;
    }
    if (r.target) {
      return `L'édition ${escapeHtml(next)} commence le <strong>${formatDay(r.target.startDate)}</strong>. Dis-nous si tu en es.`;
    }
    const ended = r.fromEndDate && r.fromEndDate < today;
    return `L'édition ${escapeHtml(r.fromEditionId)} ${ended ? "s'est terminée" : 'se termine'} le <strong>${formatDay(r.fromEndDate)}</strong>. `
      + "La suivante n'est pas encore programmée : si tu dis oui, tu y seras inscrit dès son lancement.";
  }

  function render(r) {
    const next = nextLabel(r);
    const league = r.leagueName ? escapeHtml(r.leagueName) : '';
    const title = next ? `${league} ${escapeHtml(next)}`.trim() : "l'édition suivante";
    return `
      <div class="renewal__tabs">
        <span class="renewal__num" aria-hidden="true">${escapeHtml(next || '+1')}</span>
        <span class="renewal__label">Réinscription</span>
        <button type="button" class="renewal__close" data-renewal-close aria-label="Fermer sans répondre">&times;</button>
      </div>
      <div class="renewal__card">
        <p class="renewal__note" aria-hidden="true">On remet ça ?</p>
        <h2 class="renewal__title" id="renewalTitle" tabindex="-1">Tu repars pour <span class="da-mk">${title}</span> ?</h2>
        <p class="renewal__text">${situation(r)}</p>
        <p class="renewal__meta">Tes stats ${escapeHtml(r.fromEditionId)} restent consultables dans l'onglet Stats.</p>
        <div class="renewal__actions" data-renewal-actions>
          <button type="button" class="renewal__btn renewal__btn--yes" data-answer="yes">Oui, je repars</button>
          <button type="button" class="renewal__btn renewal__btn--no" data-answer="no">Non, pas cette fois</button>
          <button type="button" class="renewal__btn renewal__btn--later" data-answer="later">
            Je dois faire le point sur ma vie
            <span class="renewal__hint">redemande-moi dans 2 jours</span>
          </button>
        </div>
        <p class="renewal__error" role="alert"></p>
      </div>`;
  }

  function doneMessage(answer, result) {
    if (answer === 'yes' && result.joined) return `C'est noté : tu es inscrit à l'édition ${escapeHtml(result.joined)}.`;
    if (answer === 'yes') return "C'est noté : tu seras inscrit à l'édition suivante dès son lancement.";
    if (answer === 'no') return "C'est noté. Si tu changes d'avis, ça se passe dans ton dashboard.";
    return `Pas de souci. On te repose la question le ${formatDay(result.renewal?.remindAt)}.`;
  }

  function dismiss() {
    try { sessionStorage.setItem(DISMISS_KEY, String(renewal?.fromEditionId || '')); } catch { /* stockage bloqué */ }
    dialog?.close();
  }

  async function answer(value, button) {
    const card = dialog.querySelector('.renewal__card');
    const error = dialog.querySelector('.renewal__error');
    const buttons = dialog.querySelectorAll('[data-answer]');
    buttons.forEach(b => { b.disabled = true; });
    button.setAttribute('aria-busy', 'true');
    error.textContent = '';
    try {
      let result;
      if (previewing) {
        await new Promise(r => setTimeout(r, 300));
        result = {
          joined: value === 'yes' && renewal.target ? renewal.target.editionId : null,
          renewal: { ...renewal, answer: value, remindAt: new Date(Date.now() + 2 * 86400000).toISOString() }
        };
      } else {
        const res = await fetch('/api/me/renewal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ answer: value, fromEditionId: renewal.fromEditionId })
        });
        result = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(result.error || `Erreur ${res.status}`);
      }
      renewal = result.renewal || null;
      dialog.querySelector('[data-renewal-actions]').outerHTML = `
        <p class="renewal__done" role="status">${doneMessage(value, result)}</p>
        <div class="renewal__actions"><button type="button" class="renewal__btn renewal__btn--yes" data-renewal-close>Fermer</button></div>`;
      card.querySelector('[data-renewal-close]').focus();
      if (previewing) return;
      window.dispatchEvent(new CustomEvent('versant:renewal', { detail: { answer: value, ...result } }));
      if (typeof window.versantDashboardNotif === 'function') window.versantDashboardNotif();
    } catch (e) {
      error.textContent = e.message;
      buttons.forEach(b => { b.disabled = false; });
      button.removeAttribute('aria-busy');
    }
  }

  function show(r) {
    renewal = r;
    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.className = 'renewal';
      dialog.setAttribute('aria-labelledby', 'renewalTitle');
      document.body.appendChild(dialog);
      // Échap
      dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
      dialog.addEventListener('click', event => {
        // Clic sur le fond (hors de la fenêtre elle-même)
        if (event.target === dialog) {
          const box = dialog.getBoundingClientRect();
          const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
          if (!inside) { dismiss(); return; }
        }
        const close = event.target.closest('[data-renewal-close]');
        if (close) { dismiss(); return; }
        const choice = event.target.closest('[data-answer]');
        if (choice && !choice.disabled) answer(choice.dataset.answer, choice);
      });
    }
    dialog.innerHTML = render(r);
    if (!dialog.open) dialog.showModal();
    dialog.querySelector('#renewalTitle').focus();
  }

  /** Attend que la page soit lisible : plus d'écran de chargement, pas d'autre fenêtre ouverte. */
  function whenCalm() {
    const since = Date.now();
    return new Promise(resolve => {
      const check = () => {
        const loader = document.querySelector('.loading-screen');
        const loading = loader && !loader.classList.contains('hidden') && loader.style.display !== 'none' && loader.isConnected;
        if (document.getElementById('editionBlocked')) return; // page bloquée : jamais
        // Une autre fenêtre affichée (jokers, choix du bonus) : on attend qu'elle se ferme
        const busy = [...document.querySelectorAll('dialog[open], .joker-selection-modal, .bonus-choice-modal')]
          .some(el => getComputedStyle(el).display !== 'none');
        if (!busy && (!loading || Date.now() - since > 20000)) setTimeout(resolve, 900);
        else setTimeout(check, 400);
      };
      check();
    });
  }

  async function start() {
    if (!token || typeof HTMLDialogElement === 'undefined') return;
    try {
      const r = await loadRenewal();
      if (!r || !r.pending) return;
      let dismissed = null;
      try { dismissed = sessionStorage.getItem(DISMISS_KEY); } catch { /* stockage bloqué */ }
      if (dismissed === String(r.fromEditionId)) return;
      await whenCalm();
      show(r);
    } catch (error) {
      console.warn('Réinscription indisponible :', error.message);
    }
  }

  window.VersantRenewal = {
    /** Rouvre la fenêtre, même après une réponse (changer d'avis). Renvoie false s'il n'y a rien à demander. */
    async open() {
      if (!token || typeof HTMLDialogElement === 'undefined') return false;
      const r = await loadRenewal().catch(() => null);
      if (!r) return false;
      previewing = false;
      show(r);
      return true;
    },
    /** Aperçu avec des données fournies (forme de /api/me → renewal) ; rien n'est envoyé. */
    preview(r) {
      previewing = true;
      show(r);
    }
  };

  if (window.VERSANT_RENEWAL_PREVIEW) return;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
