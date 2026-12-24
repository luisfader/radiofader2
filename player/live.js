/* Radio Fader — «al aire»: la voz del estudio (estudio/) interrumpe la programación.
 * La voz viaja en paquetes de 0,25 s por dos brokers MQTT públicos a la vez (HiveMQ, el que
 * cuenta los oyentes, y EMQX), en radiofader/v1/<estación>/live. HiveMQ a veces rechaza conexiones
 * por exceso de carga: por eso son dos. Como son públicos, cada paquete va firmado:
 * el reproductor solo acepta los firmados con la clave del estudio (PUBLIC_KEY).
 * Mientras hay voz, la música baja o se corta; el tema sigue corriendo callado, así que
 * al terminar la radio vuelve al punto exacto de la programación.
 *
 * Paquete: "RF" · versión · avisos (1 = fin, 2 = música de fondo) · inicio de la salida (f64)
 *   · número (u32) · hora de envío (f64) · estado ADPCM (i16, u8) · 0 · ADPCM de 4 bits, 24 kHz · firma (64)
 */
(function () {
  const QUERY = new URLSearchParams(location.search);
  const BROKERS = QUERY.get("presence")?.split(",") || ["wss://broker.hivemq.com:8884/mqtt", "wss://broker.emqx.io:8084/mqtt"];
  const TESTING = QUERY.has("prueba"); // ?prueba: la radio muestra siempre cómo está su conexión con el estudio
  const LIB = new URL("mqtt.min.js?v=5.17.0", document.currentScript.src).href; // mqtt@5.17.0 (MIT), copia propia: no depende de otro sitio
  const PUBLIC_KEY = {"kty":"EC","crv":"P-256","x":"T4R9KQNiqJe5caFJVXWmgT7LBkxz-JB44hDFTLYhmdQ","y":"k1Op648QobXo0HXH4wPwsHpmmYXsO3yfX93eLdllhsw"};
  const RATE = 24000, HEAD = 28, SIGN = 64;
  const BUFFER = 1;       // segundos de reserva contra los cortes de la red
  const LOST = 5000;      // sin paquetes durante este tiempo = se cortó, vuelve la música
  const STALE = 120000;   // no aceptamos grabaciones viejas de una salida anterior
  const TEXT = { ru: "Прямой эфир: говорит студия", es: "En vivo desde el estudio", it: "In diretta dallo studio", en: "Live from the studio" };
  const ALG = { name: "ECDSA", namedCurve: "P-256" }, SIG = { name: "ECDSA", hash: "SHA-256" };

  const topicOf = station => `radiofader/v1/${station}/live`;
  const signedPart = (topic, body) => {
    const t = new TextEncoder().encode(topic), out = new Uint8Array(t.length + body.length);
    out.set(t); out.set(body, t.length);
    return out;
  };

  // IMA ADPCM: 4 bits por muestra; suena en cualquier navegador sin códecs
  const STEPS = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767];
  const MOVE = [-1, -1, -1, -1, 2, 4, 6, 8];
  // aplica un código de 4 bits al estado {p, i} y devuelve la muestra
  function step(st, code) {
    const s = STEPS[st.i];
    let d = s >> 3;
    if (code & 4) d += s;
    if (code & 2) d += s >> 1;
    if (code & 1) d += s >> 2;
    st.p = Math.max(-32768, Math.min(32767, st.p + (code & 8 ? -d : d)));
    st.i = Math.max(0, Math.min(88, st.i + MOVE[code & 7]));
    return st.p;
  }

  let key = null;
  const publicKey = () => key || (key = crypto.subtle.importKey("jwk", PUBLIC_KEY, ALG, false, ["verify"]));

  // devuelve el paquete ya comprobado, o null si no es del estudio
  async function open(topic, buf) {
    if (buf.length < HEAD + SIGN || buf[0] !== 82 || buf[1] !== 70 || buf[2] !== 1) return null;
    const body = buf.slice(0, buf.length - SIGN);
    const v = new DataView(body.buffer, body.byteOffset, body.length);
    const t = v.getFloat64(16);
    if (!(Math.abs(Date.now() - t) < STALE)) return null;
    if (!await crypto.subtle.verify(SIG, await publicKey(), buf.slice(buf.length - SIGN), signedPart(topic, body))) return null;
    const st = { p: v.getInt16(24), i: Math.min(88, body[26]) };
    const pcm = new Float32Array((body.length - HEAD) * 2);
    for (let k = HEAD, n = 0; k < body.length; k++) {
      pcm[n++] = step(st, body[k] >> 4) / 32768;
      pcm[n++] = step(st, body[k] & 15) / 32768;
    }
    return { end: !!(body[3] & 1), bed: !!(body[3] & 2), session: v.getFloat64(4), seq: v.getUint32(12), t, pcm };
  }

  let library = null;
  const load = () => library || (library = new Promise((ok, bad) => {
    if (window.mqtt) return ok();
    const s = document.createElement("script");
    s.src = LIB;
    s.onload = () => ok();
    s.onerror = () => { s.remove(); library = null; bad(new Error("mqtt")); };
    document.head.appendChild(s);
  }));
  // Conexión a todos los brokers a la vez: con que funcione uno, alcanza.
  // Los paquetes repetidos se descartan por su número.
  async function connect({ prefix, topics, onMessage, onChange = () => { } }) {
    await load();
    const clients = BROKERS.map(url => {
      const c = window.mqtt.connect(url, { clientId: prefix + Math.random().toString(36).slice(2, 14), keepalive: 30, clean: true, reconnectPeriod: 3000, connectTimeout: 10000, queueQoSZero: false });
      c.on("connect", () => { c.subscribe(topics, { qos: 0 }); onChange(); });
      c.on("close", () => onChange());
      c.on("error", () => { }); // mqtt.js reintenta solo
      c.on("message", (topic, buf) => onMessage(topic, buf));
      return c;
    });
    const up = () => clients.filter(c => c.connected);
    return {
      get connected() { return up().length; },
      total: clients.length,
      publish(topic, data, options) { for (const c of up()) c.publish(topic, data, options); },
      end() { for (const c of clients) c.end(true); },
    };
  }

  // setDuck(nivel): 1 = música normal, 0 = cortada
  function start({ station, lang, setDuck }) {
    const topic = topicOf(station);
    let playing = false, joining = false, client = null, ctx = null, gain = null, volume = 1;
    let live = false, session = 0, lastSeq = -1, base = 0, baseSeq = 0, endAt = 0;
    let lost = null, back = null, fade = null, level = 1, target = 1, chain = Promise.resolve();
    const sources = new Set();

    // le avisamos al estudio que este oyente recibe la voz (o que el navegador no la deja sonar)
    const me = Math.random().toString(36).slice(2, 12);
    let told = 0, toldOk = null;
    function tell(s, ok) {
      if (ok === toldOk && Date.now() - told < 4000) return;
      told = Date.now(); toldOk = ok;
      if (client) client.publish(`radiofader/v1/${station}/heard/${me}`, JSON.stringify({ s, ok }), { qos: 0 });
    }

    const badge = document.createElement("div");
    badge.className = "rf-live";
    badge.hidden = true;
    badge.setAttribute("role", "status");
    badge.style.cssText = "margin:10px 0 0;padding:10px 14px;border-radius:12px;background:#b3202c;color:#fff;font-weight:700";
    const at = document.querySelector(".live");
    if (at) at.after(badge);

    let problem = "";
    const check = document.createElement("div");
    if (TESTING) {
      check.style.cssText = "margin:10px 0 0;padding:10px 14px;border:1px dashed currentColor;border-radius:12px;font-size:15px";
      if (at) badge.after(check);
      setInterval(() => {
        const n = client ? client.connected : 0;
        check.textContent = "Prueba del estudio: " + (!playing ? "tocá ▶ para empezar."
          : !n ? "sin conexión con el estudio todavía. Si sigue así, cambiá de wifi a datos."
          : `conectada (${n} de ${client.total}). ` + (live ? "Recibiendo tu voz." : problem || "Esperando tu voz."));
      }, 500);
    }

    function fadeTo(to) {
      if (to === target) return;
      target = to;
      clearInterval(fade);
      const from = level, t0 = Date.now();
      fade = setInterval(() => {
        const k = Math.min(1, (Date.now() - t0) / 500);
        level = from + (to - from) * k;
        setDuck(level);
        if (k === 1) clearInterval(fade);
      }, 40);
    }
    function finish() {
      clearTimeout(lost); clearTimeout(back);
      if (!live) return;
      live = false;
      for (const s of sources) try { s.stop(); } catch { }
      sources.clear();
      badge.hidden = true;
      badge.textContent = "";
      fadeTo(1);
    }

    function take(p) {
      if (!playing || !p) return;
      if (p.session < session || (p.session === session && p.seq <= lastSeq)) return; // repetido o de una salida anterior
      const fresh = p.session !== session;
      if (p.end) {
        session = p.session; lastSeq = p.seq;
        clearTimeout(lost);
        if (live) back = setTimeout(finish, Math.max(0, (endAt - ctx.currentTime) * 1000) + 300);
        return;
      }
      // si el teléfono todavía no nos deja sonar, no cortamos la música
      if (!ctx || ctx.state !== "running") { if (ctx) ctx.resume().catch(() => { }); if (p.seq > 8) { problem = "Llega tu voz, pero el navegador no la deja sonar: tocá pausa y otra vez ▶."; tell(p.session, 0); } return; }
      session = p.session; lastSeq = p.seq;
      clearTimeout(back); clearTimeout(lost);
      problem = "";
      tell(p.session, 1);
      lost = setTimeout(finish, LOST);

      let when = base + (p.seq - baseSeq) * p.pcm.length / RATE;
      if (!live || fresh || when < ctx.currentTime + 0.02 || when > ctx.currentTime + 10) {
        when = Math.max(ctx.currentTime + BUFFER, fresh ? endAt : 0);
        base = when; baseSeq = p.seq;
      }
      const b = ctx.createBuffer(1, p.pcm.length, RATE), s = ctx.createBufferSource();
      b.copyToChannel(p.pcm, 0);
      s.buffer = b;
      s.connect(gain);
      s.onended = () => sources.delete(s);
      sources.add(s);
      s.start(when);
      endAt = when + b.duration;
      if (!live) {
        live = true;
        badge.textContent = "🎙 " + (TEXT[lang] || TEXT.es);
        badge.hidden = false;
      }
      fadeTo(p.bed ? 0.15 : 0);
    }

    async function join() {
      if (client || joining) return;
      joining = true;
      try {
        client = await connect({
          prefix: "rfv-", topics: topic,
          onMessage: (t, buf) => {
            if (t === topic) chain = chain.then(() => open(topic, new Uint8Array(buf))).then(take).catch(() => { });
          },
        });
        if (!playing) leave();
      } catch { if (playing) setTimeout(() => { if (playing) join(); }, 15000); }
      joining = false;
    }
    function leave() { if (client) client.end(); client = null; }

    return {
      setVolume(v) { volume = +v; if (gain) gain.gain.value = volume; },
      setPlaying(on) {
        if (on === playing || !window.AudioContext || !window.crypto?.subtle) return;
        playing = on;
        if (!on) { finish(); leave(); if (ctx) ctx.suspend().catch(() => { }); return; }
        if (!ctx) {
          // lo creamos con el toque en ▶: después el navegador ya no nos dejaría sonar
          if (navigator.audioSession) try { navigator.audioSession.type = "playback"; } catch { }
          ctx = new AudioContext({ sampleRate: RATE });
          gain = ctx.createGain();
          gain.gain.value = volume;
          gain.connect(ctx.destination);
        }
        ctx.resume().catch(() => { }); // queda despierto mientras suena la radio: la voz entra aun con la pantalla apagada
        join();
      },
    };
  }

  window.RadioFaderLive = { start, open, connect, step, signedPart, topicOf, STEPS, RATE, HEAD, ALG, SIG };
})();
