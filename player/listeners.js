/* Radio Fader — «oyentes en vivo».
 * Sin servidor propio y sin cuentas: cada reproductor que está sonando deja una marca «retenida»
 * en un broker MQTT público (HiveMQ) en radiofader/v1/<estación>/listeners/<id>.
 * Si la pestaña se cierra o se corta la conexión, el broker borra la marca solo (Last Will).
 * Todos los que abren la página se suscriben y cuentan las marcas vivas.
 * Para pruebas: ?presence=ws://localhost:9001 usa otro broker.
 */
(function () {
  const BROKER = new URLSearchParams(location.search).get("presence") || "wss://broker.hivemq.com:8884/mqtt";
  const LIB = "https://cdn.jsdelivr.net/npm/mqtt@5.17.0/dist/mqtt.min.js";
  const BEAT = 60e3, STALE = 150e3; // latido cada minuto; sin latido en 2,5 min = ya no está
  const TEXT = { ru: "Сейчас слушают", es: "Escuchando ahora", it: "In ascolto ora" };

  window.RadioFaderListeners = function start(station, lang) {
    const el = document.createElement("div");
    el.className = "listeners";
    el.hidden = true;
    el.setAttribute("aria-live", "polite");
    const live = document.querySelector(".live");
    if (!live) return { setPlaying() {} };
    live.after(el);

    const root = `radiofader/v1/${station}/listeners/`;
    const me = sessionStorage.getItem("rf-lid") || Math.random().toString(36).slice(2, 12);
    sessionStorage.setItem("rf-lid", me);
    const mine = root + me;
    const seen = new Map(); // id -> momento (reloj local) del último latido
    let client = null, playing = false, beat = null;

    function show() {
      const t = Date.now();
      for (const [id, at] of seen) if (t - at > STALE) seen.delete(id);
      let n = seen.size;
      if (playing && !seen.has(me)) n++; // me cuento aunque mi latido todavía no volvió
      el.innerHTML = `<span class="ear">●</span> ${TEXT[lang] || TEXT.es}: <b>${n}</b>`;
      el.hidden = !client || !client.connected;
    }
    function send() {
      if (!client || !client.connected) return;
      client.publish(mine, playing ? JSON.stringify({ t: Date.now() }) : "", { retain: true, qos: 1 });
    }

    const s = document.createElement("script");
    s.src = LIB;
    s.onload = () => {
      client = window.mqtt.connect(BROKER, {
        clientId: "rf-" + station + "-" + me + "-" + Math.random().toString(36).slice(2, 6),
        keepalive: 30,
        clean: true,
        reconnectPeriod: 5000,
        will: { topic: mine, payload: "", retain: true, qos: 1 },
      });
      client.on("connect", () => { client.subscribe(root + "+", { qos: 0 }); send(); show(); });
      client.on("close", show);
      client.on("message", (topic, buf, pkt) => {
        const id = topic.slice(root.length);
        if (!/^[a-z0-9]{4,16}$/.test(id)) return;
        let t = 0;
        try { t = +JSON.parse(buf.toString() || "null")?.t || 0; } catch { }
        if (!t) seen.delete(id);
        else if (pkt.retain && Date.now() - t > STALE) {
          seen.delete(id);
          if (id !== me) client.publish(topic, "", { retain: true, qos: 1 }); // limpiamos un fantasma
        } else seen.set(id, Date.now());
        show();
      });
    };
    document.head.appendChild(s);
    setInterval(show, 15e3);
    addEventListener("pagehide", () => { if (playing) { playing = false; send(); } });

    return {
      setPlaying(on) {
        if (on === playing) return;
        playing = on;
        clearInterval(beat);
        if (on) beat = setInterval(send, BEAT);
        else seen.delete(me);
        send();
        show();
      },
    };
  };
})();
