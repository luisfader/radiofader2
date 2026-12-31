/* Radio Fader — плеер «живого эфира».
 * Программа фиксирована (stations/<id>/schedule.json): по часам станции плеер находит,
 * что звучит прямо сейчас и с какой секунды, — как настоящее радио. Каждый слушатель слышит одно и то же.
 * Страница станции задаёт папку станции: <body data-station="../stations/ru/">.
 */
(async function () {
  const here = document.currentScript.src;
  const base = document.body.dataset.station;
  // no-cache: el navegador pregunta al servidor si hay versión nueva (si no la hay, no baja nada)
  const getJSON = f => fetch(base + f, { cache: "no-cache" }).then(r => { if (!r.ok) throw new Error(f + " " + r.status); return r.json(); });
  let S, G;
  for (let k = 0; ; k++) { // sin red al abrir la página: reintentamos en vez de quedar muda
    try { [S, G] = await Promise.all([getJSON("station.json"), getJSON("schedule.json")]); break; }
    catch (e) { await new Promise(r => setTimeout(r, Math.min(30000, 2000 * 2 ** k))); }
  }
  // аудио лежит в этом же репозитории (audio/…): относительные пути — от страницы
  for (const x of Object.values(G.library)) if (x.src) x.src = new URL(x.src, document.baseURI).href; // baseURI учитывает <base href> (страница metal/)
  const T = S.strings, DAY = 86400;
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const clock = t => { t = Math.floor(((t % DAY) + DAY) % DAY); return String(Math.floor(t / 3600)).padStart(2, "0") + ":" + String(Math.floor(t / 60) % 60).padStart(2, "0"); };
  const mmss = d => Math.floor(d / 60) + ":" + String(Math.floor(d) % 60).padStart(2, "0");

  document.documentElement.lang = S.lang;
  document.title = S.name;
  $("#name").textContent = S.name;
  $("#tagline").textContent = S.tagline;
  $("#tz").textContent = T.timeNote;
  $("#play").textContent = "▶ " + T.listen;
  $("#todayH").textContent = T.today;
  $("#nextH").textContent = T.next;
  $("#vol").setAttribute("aria-label", T.volume);

  // время станции: день недели и секунды от полуночи в её часовом поясе
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: S.timezone, weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  function now() {
    const p = Object.fromEntries(fmt.formatToParts(new Date()).map(x => [x.type, x.value]));
    return { wd: WD[p.weekday], s: +p.hour * 3600 + +p.minute * 60 + +p.second + (Date.now() % 1000) / 1000 };
  }

  // día con fecha propia (schedule.json → datedDays): vale para la fecha de ese día de la semana más cercana
  const dayOf = wd => {
    if (G.datedDays) {
      const ahead = (wd - now().wd + 7) % 7, d = new Date(Date.now() + (ahead === 6 ? -1 : ahead) * 86400000);
      const dated = G.datedDays[new Intl.DateTimeFormat("en-CA", { timeZone: S.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d)];
      if (dated && dated.weekday === wd) return dated;
    }
    return G.days.find(d => d.weekday === wd);
  };
  const dayItems = wd => dayOf(wd).items;
  const lib = id => G.library[id];
  // у дня может быть своя сетка (передачи только по воскресеньям и т. п.)
  const partsOf = wd => (dayOf(wd) || {}).dayparts || G.dayparts;
  const partAt = (s, wd) => { const P = partsOf(wd); return P.find(p => s >= hms(p.from) && s < hms(p.to)) || P[0]; };
  function hms(x) { const [h, m] = x.split(":").map(Number); return h * 3600 + m * 60; }

  // что звучит в момент n: индекс в программе дня и смещение внутри трека
  function locate(n) {
    const items = dayItems(n.wd);
    let lo = 0, hi = items.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (items[mid][0] <= n.s) lo = mid; else hi = mid - 1; }
    return { wd: n.wd, i: lo, item: items[lo], offset: n.s - items[lo][0] };
  }

  // счётчик слушателей в эфире (player/listeners.js)
  let presence = { setPlaying() {} };
  const ls = document.createElement("script");
  ls.src = new URL("listeners.js", here).href;
  ls.onload = () => { presence = window.RadioFaderListeners(S.id, S.lang); presence.setPlaying(on); };
  document.head.appendChild(ls);

  // «al aire»: la voz del estudio interrumpe la programación (player/live.js).
  // Solo en las estaciones con "studio": true en station.json.
  let voice = { setPlaying() {}, setVolume() {} }, duck = 1;
  if (S.studio) {
    const lv = document.createElement("script");
    lv.src = new URL("live.js?v=20261224f", here).href;
    lv.onload = () => {
      voice = window.RadioFaderLive.start({ station: S.id, lang: S.lang, setDuck: k => { duck = k; applyVolume(); } });
      voice.setVolume(vol.value);
      voice.setPlaying(on);
    };
    document.head.appendChild(lv);
  }


  const audio = new Audio();
  audio.preload = "auto";
  let on = false, cur = null, retry = null, nextSrc = null;

  // Programa al día: una pestaña abierta durante horas vuelve a pedir schedule.json
  // (cada 15 min y al volver a la pestaña), así no pide archivos que ya cambiaron.
  let loadedAt = Date.now();
  async function refresh() {
    if (Date.now() - loadedAt < 15 * 60000) return;
    loadedAt = Date.now();
    try { G = await getJSON("schedule.json"); } catch { loadedAt -= 13 * 60000; }
  }
  setInterval(refresh, 60000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });

  // Guardián: si un tema no empieza a sonar en 15 s (red lenta, archivo que no responde)
  // lo intentamos una vez más; si vuelve a fallar, ponemos un instrumental de relleno
  // hasta que empiece lo siguiente de la programación.
  const TAP = { es: "Tocá ▶ para escuchar", it: "Tocca ▶ per ascoltare", ru: "Нажмите ▶, чтобы слушать" };
  let watchdog = null, fails = 0, failedKey = null;
  const keyOf = L => L.wd + ":" + L.i + ":" + L.item[1];
  function guard() {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => { if (on && audio.src !== SILENCE) fail(); }, 15000);
  }
  function fail() {
    clearTimeout(watchdog);
    if (!on || !cur) return;
    const k = keyOf(cur);
    fails = failedKey === k ? fails + 1 : 1;
    failedKey = k;
    $("#status").textContent = T.error;
    if (fails < 2) { setTimeout(() => { if (on) tune(); }, 1500); return; }
    setTimeout(() => { if (on && failedKey === k) filler(); }, fails > 2 ? 5000 : 500); // sin red: no martillar el servidor
  }
  function filler() {
    const items = dayItems(cur.wd), nx = items[cur.i + 1];
    const ms = Math.max(1000, ((nx ? nx[0] : DAY) - now().s) * 1000);
    clearTimeout(retry);
    retry = setTimeout(() => tune(true), ms); // a la hora del próximo ítem volvemos a la programación
    const pool = Object.values(G.library).filter(y => y.voice === "instrumental" && y.src !== lib(cur.item[1]).src);
    if (!pool.length) { hold(ms); return; }
    const y = pool[Math.floor(Math.random() * pool.length)];
    audio.loop = false;
    audio.src = y.src;
    play();
    guard();
  }
  function play() {
    if (!on) return;
    audio.play().catch(e => {
      // el navegador no deja sonar sin un toque del usuario: mostramos ▶ en vez de quedar «sintonizando»
      if (e && e.name === "NotAllowedError") { toggle(false); $("#status").textContent = T.tapToPlay || TAP[S.lang] || TAP.ru; }
    });
  }

  // auto = переход по окончании трека: новый трек всегда начинается с нуля (после паузы между треками),
  // перематываем только если отстали от эфира больше чем на 12 секунд. При включении — сразу «в эфир».
  const pre = new Audio(); pre.preload = "auto";
  // Тишина на время пауз между треками: телефон с выключенным экраном не «засыпает»,
  // пока звук идёт, а таймеры в фоне могут не сработать — поэтому ждём по timeupdate тишины.
  const SILENCE = (() => {
    const n = 8000, b = new ArrayBuffer(44 + n), v = new DataView(b), w = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    w(0, "RIFF"); v.setUint32(4, 36 + n, true); w(8, "WAVEfmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true); w(36, "data"); v.setUint32(40, n, true);
    new Uint8Array(b, 44).fill(128);
    return URL.createObjectURL(new Blob([b], { type: "audio/wav" }));
  })();
  let waitUntil = 0; // Date.now(), когда пора включать следующий трек
  function hold(ms) {
    clearTimeout(retry);
    clearTimeout(watchdog);
    waitUntil = Date.now() + ms;
    retry = setTimeout(() => tune(true), ms);
    if (!on) return;
    audio.loop = true;
    audio.src = SILENCE;
    play();
  }
  audio.addEventListener("timeupdate", () => { if (waitUntil && on && Date.now() >= waitUntil) tune(true); });

  function tune(auto) {
    clearTimeout(retry);
    waitUntil = 0;
    const L = locate(now());
    const x = lib(L.item[1]);
    // este tema ya falló dos veces: seguimos con relleno hasta el siguiente
    if (on && fails >= 2 && failedKey === keyOf(L)) { cur = L; render(); filler(); return; }
    if (L.offset > x.duration - 1) { // пауза между треками (или трек короче каталога): ждём следующий
      const items = dayItems(L.wd), nx = items[L.i + 1];
      hold(Math.max(300, ((nx ? nx[0] : DAY) - now().s) * 1000));
      return;
    }
    cur = L;
    $("#status").textContent = T.loading;
    audio.loop = false;
    audio.src = x.src;
    const seek = () => {
      const off = now().s - L.item[0];
      // el archivo real es más corto que lo que dice el catálogo: no lo repetimos en bucle, esperamos al siguiente
      if (audio.duration && off >= audio.duration - 0.5) { const nx = dayItems(L.wd)[L.i + 1]; hold(Math.max(300, ((nx ? nx[0] : DAY) - now().s) * 1000)); return; }
      if (off > (auto ? 12 : 1.5) && off < x.duration) audio.currentTime = off;
    };
    audio.addEventListener("loadedmetadata", seek, { once: true });
    play();
    if (on) guard();
    // заранее подгружаем следующий трек, чтобы он начался без задержки
    // (recién cuando el actual ya suena, para no robarle ancho de banda en conexiones lentas)
    const items = dayItems(L.wd), nx = items[L.i + 1];
    nextSrc = nx ? lib(nx[1]).src : null;
    render();
  }

  audio.addEventListener("playing", () => {
    clearTimeout(watchdog);
    $("#status").textContent = "";
    if (nextSrc && pre.src !== nextSrc) pre.src = nextSrc;
    if (cur && failedKey === keyOf(cur) && fails < 2) fails = 0; // sonó bien: olvidamos el fallo
  });
  // se cortó la red a mitad de un tema: si no se recupera en 15 s, el guardián actúa
  audio.addEventListener("waiting", () => { if (on && audio.src !== SILENCE) guard(); });
  audio.addEventListener("stalled", () => { if (on && audio.src !== SILENCE) guard(); });
  audio.addEventListener("ended", () => tune(true));
  audio.addEventListener("error", () => {
    if (!on || audio.src === SILENCE || !audio.getAttribute("src")) return;
    fail();
  });

  function toggle(want) {
    if (want === on) return;
    on = want;
    $("#play").textContent = on ? "❚❚ " + T.pause : "▶ " + T.listen;
    document.body.classList.toggle("on", on);
    if (on) tune(); // после паузы возвращаемся в живой эфир
    else { waitUntil = 0; clearTimeout(retry); clearTimeout(watchdog); audio.pause(); }
    presence.setPlaying(on);
    voice.setPlaying(on);
  }
  $("#play").addEventListener("click", () => toggle(!on));
  // кнопки на экране блокировки и в шторке уведомлений
  if ("mediaSession" in navigator) {
    navigator.mediaSession.setActionHandler("play", () => toggle(true));
    navigator.mediaSession.setActionHandler("pause", () => toggle(false));
    try { navigator.mediaSession.setActionHandler("stop", () => toggle(false)); } catch { }
  }
  // если система сама остановила звук (звонок и т. п.), кнопка показывает правду
  audio.addEventListener("pause", () => { if (on && !audio.ended && audio.src !== SILENCE && !audio.error && audio.readyState > 2) toggle(false); });
  const vol = $("#vol");
  vol.value = localStorage.getItem("rf-vol") ?? 0.9;
  // en iPhone la página no puede cambiar el volumen: ahí, con voz al aire, la música se corta del todo
  const fixedVolume = (() => { const a = new Audio(); a.volume = 0.5; return a.volume !== 0.5; })();
  function applyVolume() {
    audio.volume = vol.value * duck;
    audio.muted = duck === 0 || (fixedVolume && duck < 0.9);
  }
  applyVolume();
  vol.addEventListener("input", () => { applyVolume(); voice.setVolume(vol.value); localStorage.setItem("rf-vol", vol.value); });

  function render() {
    const L = cur || locate(now());
    const x = lib(L.item[1]), isPod = !x.voice;
    // las ilustraciones (player/illustrations.js) pueden cambiar según el tema que suena
    if (window.RadioFaderTrack !== L.item[1]) { window.RadioFaderTrack = L.item[1]; document.dispatchEvent(new CustomEvent("radiofader:track", { detail: { id: L.item[1] } })); }
    const part = partAt(L.item[0], L.wd);
    $("#program").textContent = part.name;
    $("#programDesc").textContent = part.desc;
    $("#kind").textContent = isPod ? "🎙 " + T.podcast + (L.item[2] ? " · " + T.rerun : "") : (x.voice === "spot" ? "📻 " + T.spot : x.voice === "song" ? "♪ " + T.song : "𝄞 " + T.instrumental);
    $("#title").textContent = isPod ? "«" + x.title + "»" : x.title;
    $("#from").textContent = isPod ? (x.issue || x.from) : [x.artist, x.from].filter(Boolean).join(" · ");
    $("#desc").textContent = isPod ? (x.desc || "") : "";
    if ("mediaSession" in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: x.title, artist: isPod ? x.from : (x.artist || x.from), album: S.name });

    const items = dayItems(L.wd), nowS = now().s;
    $("#next").innerHTML = items.slice(L.i + 1, L.i + 7).map(([t, id, rr, hl]) => {
      const y = lib(id), p = !y.voice;
      if (hidden(y, t, nowS)) return `<li class="surprise"><time>${clock(t)}</time> ${esc(SURPRISE())}</li>`;
      return `<li class="${p ? "pod" : ""}${hl ? " hl" : ""}"><time>${clock(t)}</time> ${p ? "🎙 «" + esc(y.title) + "»" + (rr ? " · " + T.rerun : "") : esc(y.title) + ` <small>${esc(y.from)}</small>`}</li>`;
    }).join("");

    // Grilla del día: cada programa se abre y muestra lo que va a sonar, en orden.
    const box = $("#today .prog-items ol"), keep = box ? box.scrollTop : 0;
    $("#today").innerHTML = `<caption>${esc(T.weekdays[L.wd])}<small class="hint">${esc(T.programHint || HINT[S.lang] || HINT.ru)}</small></caption>` + partsOf(L.wd).map(p => {
      const open = p.from === openPart;
      const row = `<tr class="prog${p === part ? " cur" : ""}${open ? " open" : ""}" data-from="${p.from}" tabindex="0" role="button" aria-expanded="${open}"><td>${p.from}–${p.to}</td><td><b>${esc(p.name)}</b> <span class="chev" aria-hidden="true">▾</span><br><small>${esc(p.desc)}</small></td></tr>`;
      return open ? row + `<tr class="prog-items"><td colspan="2">${contents(L, p, nowS)}</td></tr>` : row;
    }).join("");
    const nb = $("#today .prog-items ol");
    if (nb) {
      if (scrollToCur) { const c = nb.querySelector("li.cur") || nb.querySelector("li:not(.past)"); nb.scrollTop = c ? c.offsetTop - nb.offsetTop - 8 : 0; }
      else nb.scrollTop = keep;
    }
    scrollToCur = false;
  }

  // ★ Sorpresa: los estrenos no se muestran en la grilla ni en «Далее» hasta que empiezan a sonar
  const SURPRISE = () => T.surprise || { es: "★ Sorpresa", it: "★ Sorpresa", ru: "★ Сюрприз" }[S.lang] || "★ Сюрприз";
  const HINT = S.sections
    ? { es: "Tocá un programa para ver sus secciones", it: "Tocca un programma per vedere le sue sezioni", ru: "Нажмите на передачу — откроются её рубрики" }
    : { es: "Tocá un programa para ver qué va a sonar", it: "Tocca un programma per vedere cosa suonerà", ru: "Нажмите на передачу — откроется, что в ней прозвучит" };
  const premiere = y => /★/.test((y.from || "") + (y.artist || ""));
  const hidden = (y, t, nowS) => premiere(y) && t > nowS;
  let openPart = null, scrollToCur = false;
  // Radios con secciones (station.json «sections»): al abrir un programa se ven sus secciones
  // de una hora o media hora, no los temas. Sin secciones (Faderok) se ven los temas.
  function sectionsOf(p, nowS) {
    const a = hms(p.from), b = hms(p.to);
    const E = Object.entries(S.sections[p.name]).map(([t, n]) => [hms(t), n]).sort((x, y) => x[0] - y[0]);
    return `<ol class="prog-list sections">` + E.map(([t, n], i) => {
      const s = Math.max(t, a), e = Math.min(i + 1 < E.length ? E[i + 1][0] : b, b);
      if (e <= s) return "";
      const cls = nowS >= e ? "past" : nowS >= s ? "cur" : "";
      return `<li class="${cls}"><time>${clock(s)}–${e >= DAY ? "24:00" : clock(e)}</time> <span>${esc(n)}</span></li>`;
    }).join("") + `</ol>`;
  }
  function contents(L, p, nowS) {
    if (S.sections && S.sections[p.name]) return sectionsOf(p, nowS);
    const a = hms(p.from), b = hms(p.to), items = dayItems(L.wd);
    const li = items.map(([t, id, rr, hl], i) => {
      if (t < a || t >= b) return "";
      const y = lib(id), cls = i === L.i ? "cur" : t < L.item[0] ? "past" : "";
      if (hidden(y, t, nowS)) return `<li class="surprise ${cls}"><time>${clock(t)}</time> <span>${esc(SURPRISE())}</span></li>`;
      const icon = !y.voice || y.voice === "talk" ? "🎙" : y.voice === "spot" ? "📻" : y.voice === "song" ? "♪" : "𝄞";
      const title = !y.voice ? "«" + y.title + "»" : y.title;
      const sub = !y.voice ? (y.issue || y.from) + (rr ? " · " + T.rerun : "") : [y.artist, y.from].filter(Boolean).join(" · ");
      return `<li class="${cls}${!y.voice ? " pod" : ""}${y.voice === "spot" ? " spot" : ""}${hl ? " hl" : ""}"><time>${clock(t)}</time> <span class="ic">${icon}</span> <span>${esc(title)}${sub ? ` <small>${esc(sub)}</small>` : ""}</span></li>`;
    }).join("");
    return `<ol class="prog-list">${li}</ol>`;
  }
  function openProg(tr) {
    const f = tr.dataset.from;
    openPart = openPart === f ? null : f;
    scrollToCur = !!openPart;
    render();
    const r = $(`#today tr.prog[data-from="${f}"]`);
    if (r) r.focus({ preventScroll: true });
  }
  $("#today").addEventListener("click", e => { const tr = e.target.closest("tr.prog"); if (tr) openProg(tr); });
  $("#today").addEventListener("keydown", e => {
    const tr = e.target.closest("tr.prog");
    if (tr && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openProg(tr); }
  });

  function tick() {
    const n = now();
    $("#clock").textContent = clock(n.s);
    if (cur) {
      const x = lib(cur.item[1]);
      const pos = on && !audio.paused ? audio.currentTime : n.s - cur.item[0];
      $("#bar").style.width = Math.min(100, 100 * pos / x.duration) + "%";
      $("#time").textContent = mmss(Math.max(0, pos)) + " / " + mmss(x.duration);
    }
    // без звука держим экран «в эфире» в такт расписанию
    if (!on) { const L = locate(n); if (!cur || L.i !== cur.i || L.wd !== cur.wd) { cur = L; render(); } }
  }
  cur = locate(now());
  render();
  tick();
  setInterval(tick, 1000);
})();
