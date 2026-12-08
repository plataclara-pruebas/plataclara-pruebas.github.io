/* Seis escenarios decorativos. No leen importes, cuentas ni datos del usuario. */
(function () {
  'use strict';
  var layer = null, current = '', control = null;
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  var paused = false;
  try { paused = localStorage.getItem('pc-ambient-paused') === '1'; } catch (e) { /* Preferencia opcional. */ }
  var scenes = {
    resumen: '<g class="ambient-weave"><path d="M330 40 620 207 905 42 1190 207 905 372 620 207 330 375 620 542 905 372 1190 540M620 207V542M905 42V372M1190 207V540"/><path d="M620 542 905 708 1190 540M905 372V708"/><g class="ambient-nodes"><circle cx="620" cy="207" r="8"/><circle cx="905" cy="372" r="8"/><circle cx="1190" cy="207" r="8"/><circle cx="905" cy="42" r="5"/><circle cx="620" cy="542" r="5"/></g></g><g class="ambient-shimmer"><path d="M620 207 905 372 1190 207"/><path d="M330 375 620 542 905 372"/></g>',
    movimientos: '<g class="ambient-flow"><path d="M200 110H560L700 250H1100L1200 150M140 270H470L650 450H1200M330 620H620L800 440M460 20V95L810 445V730M760 20V140L1030 410V700"/><path d="M270 360H440L630 550H1160M620 70H850L1030 250"/><g class="ambient-nodes"><circle cx="560" cy="110" r="6"/><circle cx="650" cy="450" r="7"/><circle cx="1030" cy="410" r="6"/></g></g><g class="ambient-shimmer ambient-flow-light"><path d="M200 110H560L700 250H1100L1200 150M140 270H470L650 450H1200M270 360H440L630 550H1160"/></g>',
    presupuesto: '<g class="ambient-gauge"><path d="M470 470A330 330 0 0 1 1130 470M510 470A290 290 0 0 1 1090 470M565 470A235 235 0 0 1 1035 470"/><path class="ambient-sectors" d="M470 470A330 330 0 0 1 1130 470"/><path d="M440 500H1160M510 525H1090M800 120V158M560 230 587 257M1040 230 1013 257M455 410H493M1107 410H1145"/><path d="M800 470 950 320M790 470H810M800 460V480"/><path d="M1030 575H1160V615H1090M520 585H650V625H580"/></g><g class="ambient-shimmer"><path d="M565 470A235 235 0 0 1 1035 470"/></g>',
    ahorros: '<g class="ambient-rise"><path d="M450 610 770 795 1170 563 850 378Z"/><path d="M550 552V380L625 337 700 380V552L625 595ZM550 380 625 423 700 380M625 423V595M750 610V270L825 227 900 270V610L825 653ZM750 270 825 313 900 270M825 313V653M950 495V110L1025 67 1100 110V495L1025 538ZM950 110 1025 153 1100 110M1025 153V538"/></g><g class="ambient-shimmer ambient-rise-light"><path d="M550 380 625 337 700 380M750 270 825 227 900 270M950 110 1025 67 1100 110"/></g><path class="ambient-route" d="M430 330 610 225 750 305 1000 160"/>',
    deudas: '<g class="ambient-timeline"><path d="M430 530 610 350 790 350 970 170H1220M430 610 650 390 830 390 1010 210H1220"/><path d="M610 310 650 350 610 390 570 350ZM790 310 830 350 790 390 750 350ZM970 130 1010 170 970 210 930 170Z"/><path d="M610 292V220H745M790 410V510H945M970 110V55H1110M655 205H735M825 535H925"/><circle cx="610" cy="350" r="10"/><circle cx="790" cy="350" r="10"/><circle cx="970" cy="170" r="10"/></g><g class="ambient-shimmer"><path d="M430 530 610 350 790 350 970 170H1220"/></g>',
    billeteras: '<g class="ambient-vault"><path d="M475 355 810 160 1145 355 810 550ZM475 425 810 620 1145 425M475 495 810 690 1145 495M475 355V495M1145 355V495M810 550V690"/><path d="M590 355 810 227 1030 355 810 483ZM655 355 810 265 965 355 810 445Z"/><path d="M420 295V225H540M1080 225H1200V295M420 540V610H540M1080 610H1200V540"/><path d="M810 100V140M810 710V750M380 425H430M1190 425H1240"/></g><g class="ambient-shimmer ambient-vault-light"><path d="M475 355 810 550 1145 355M475 425 810 620 1145 425"/></g>'
  };
  var labels = {
    es: ['Fondo animado', 'Activado', 'Pausado'],
    en: ['Animated background', 'On', 'Paused'],
    pt: ['Fundo animado', 'Ativado', 'Pausado'],
    fr: ['Fond animé', 'Activé', 'En pause'],
    de: ['Animierter Hintergrund', 'An', 'Pausiert'],
    it: ['Sfondo animato', 'Attivo', 'In pausa']
  };
  function setState() {
    if (layer) layer.classList.toggle('ambient-paused', paused || reduce.matches || document.hidden);
    if (!control) return;
    var lang = (document.documentElement.lang || 'es').slice(0, 2);
    var text = labels[lang] || labels.es, on = !paused && !reduce.matches;
    control.setAttribute('aria-checked', String(on));
    control.disabled = reduce.matches;
    control.querySelector('.ambient-control-label').textContent = text[0];
    control.querySelector('.ambient-control-state').textContent = text[on ? 1 : 2];
  }
  function addControl() {
    var menu = document.getElementById('menu');
    if (!menu || control) return;
    control = document.createElement('button'); control.type = 'button';
    control.id = 'pc-ambient-toggle'; control.className = 'mi';
    control.setAttribute('role', 'menuitemcheckbox');
    control.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M10 8v8M14 8v8"/></svg><span class="ambient-control-label"></span><small class="ambient-control-state"></small>';
    control.addEventListener('click', function () {
      paused = !paused;
      try { localStorage.setItem('pc-ambient-paused', paused ? '1' : '0'); } catch (e) { /* No impide usar el control. */ }
      setState();
    });
    menu.appendChild(control);
  }
  function update() {
    var key = document.body.dataset.pcView;
    if (key === 'hogar') key = 'resumen';
    addControl();
    if (!Object.prototype.hasOwnProperty.call(scenes, key)) { if (layer) layer.hidden = true; return; }
    if (!layer) {
      layer = document.createElement('div'); layer.id = 'pc-ambient';
      layer.setAttribute('aria-hidden', 'true'); layer.inert = true;
      document.body.insertBefore(layer, document.body.firstChild);
    }
    layer.hidden = false;
    if (key !== current) {
      current = key; layer.dataset.scene = key;
      layer.innerHTML = '<div class="ambient-halo"></div><svg viewBox="0 0 1280 800" preserveAspectRatio="xMaxYMin slice" focusable="false" aria-hidden="true"><g class="ambient-grid" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">' + scenes[key] + '</g></svg>';
    }
    setState();
  }
  document.addEventListener('pc-render', update);
  document.addEventListener('visibilitychange', setState);
  reduce.addEventListener('change', setState);
  update();
})();
