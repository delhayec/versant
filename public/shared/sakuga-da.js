/**
 * ============================================
 * VERSANT - PALETTE DA POUR SAKUGA-VFX
 * ============================================
 * Les dessins de sakuga-vfx (public/vendor/sakuga-vfx/, licence MIT) sont
 * tracés sur un canevas avec sa palette (SakugaFX.P) : on la remplace par les
 * jetons de la DA (encre, papier, kraft, orange), relus quand le thème passe
 * de clair à cyanotype. Hors DA, la palette d'origine reste.
 * Le bouton lui-même (bord, police) est habillé en CSS : variables --sk-* et
 * ::part(button), dans css/da/components.css.
 */
(function () {
  'use strict';
  const FX = window.SakugaFX;
  if (!FX) return;
  function apply() {
    const cs = getComputedStyle(document.documentElement);
    const v = name => cs.getPropertyValue(name).trim();
    if (!v('--ink')) return;
    const dark = document.documentElement.dataset.theme === 'dark';
    Object.assign(FX.P, {
      fill: v('--panel'),
      shade: v('--panel-2'),
      shadeDeep: dark ? '#071627' : '#D3C8B2',
      line: v('--ink'),
      accent: v('--accent'),
      ink: v('--ink'),
      sfx: [v('--ink'), v('--panel')]
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply);
  else apply();
  new MutationObserver(apply).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
})();
