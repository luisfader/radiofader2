/* Estudio de Radio Fader: toma el micrófono y lo manda firmado a las radios elegidas.
 * El formato de los paquetes está explicado en player/live.js.
 */
(function () {
  // Para sumar una radio: "studio": true en su station.json y una línea acá.
  const STATIONS = [
    { id: "fader2", name: "Radio Fader II", note: "", ready: true },
  ];
  // clave privada de firma, cifrada con la clave del estudio (PBKDF2 + AES-GCM)
  const LOCKED = {"salt":"rS2M4V0U+e0jvGakaAU+fQ==","iv":"Eqt765RJbL5vlbv/","data":"9fhUP3+PeQ8J0OYC9z19x7P7ELfAYoEcKpEHDf0Y0bJ1tFDARRFnFdBvVkNxebybKK2CRuVdEBy95KZmy4HHYPGBp6tPPp739ndR98X4oT2fBZKn526aK358CLCDIb9DZck7H9ppvXh7xE961XRpnFgqXwK34bNAxlO1C+mGEd6L9IbCciHIroaecl1TyAvCGgqacE0EjeP0ug=="};

  const RF = window.RadioFaderLive;
  const CHUNK = RF.RATE / 4; // 0,25 s
  const $ = s => document.querySelector(s);
  const bytes = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

  // ---------- clave ----------
  // Queda guardada en este navegador como clave no exportable: se escribe una sola vez.
  const store = (mode, run) => new Promise((ok, bad) => {
    const q = indexedDB.open("rf-estudio", 1);
    q.onupgradeneeded = () => q.result.createObjectStore("k");
    q.onerror = () => bad(q.error);
    q.onsuccess = () => {
      const r = run(q.result.transaction("k", mode).objectStore("k"));
      r.onsuccess = () => { ok(r.result); q.result.close(); };
      r.onerror = () => bad(r.error);
    };
  });
  let signKey = null;
  async function unlock(pass) {
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass.trim().toLowerCase()), "PBKDF2", false, ["deriveKey"]);
    const aes = await crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: bytes(LOCKED.salt), iterations: 600000 }, base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
    const raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(LOCKED.iv) }, aes, bytes(LOCKED.data));
    signKey = await crypto.subtle.importKey("pkcs8", raw, RF.ALG, false, ["sign"]);
    store("readwrite", s => s.put(signKey, "sign")).catch(() => { }); // sin esperar: si no se puede guardar, igual se entra
  }
  $("#login").addEventListener("submit", async e => {
    e.preventDefault();
    $("#loginMsg").textContent = "";
    try { await unlock($("#pass").value); enter(); }
    catch { $("#loginMsg").textContent = "Esa clave no es. Revisala y probá de nuevo."; }
  });

  // ---------- radios y oyentes ----------
  const listeners = new Map(); // estación -> Map(oyente -> hora local del último latido)
  for (const s of STATIONS) {
    const l = document.createElement("label"), i = document.createElement("input"), n = document.createElement("span"), c = document.createElement("small");
    i.type = "checkbox"; i.value = s.id; i.disabled = !s.ready;
    n.textContent = s.name + (s.note ? " " : "");
    if (s.note) { const m = document.createElement("small"); m.textContent = s.note; n.append(m); }
    c.dataset.count = s.id;
    c.textContent = s.ready ? "" : "falta conectarla";
    i.checked = s.ready && STATIONS.filter(x => x.ready).length === 1; // si hay una sola, ya queda elegida
    l.append(i, n, c);
    $("#stations").append(l);
  }
  const chosen = () => [...document.querySelectorAll("#stations input:checked")].map(i => i.value);
  function counts() {
    for (const s of STATIONS) if (s.ready) {
      const m = listeners.get(s.id) || new Map();
      for (const [id, t] of m) if (Date.now() - t > 150e3) m.delete(id);
      $(`[data-count="${s.id}"]`).textContent = client?.connected ? (m.size === 1 ? "1 oyente" : m.size + " oyentes") : "";
    }
  }

  // ---------- conexión ----------
  let client = null, wasUp = false;
  const READY = "Conectado. Tocá «Al aire» cuando quieras hablar.";
  // qué pasa mientras no estamos al aire: el texto debajo del botón nunca queda vacío
  function idle() {
    if (onAir || testing) return;
    if (client?.connected) say(READY); else say("Conectando con las radios…");
  }
  async function dial() {
    idle();
    setTimeout(() => {
      if (!onAir && !client?.connected) say("No hay conexión con el servicio de audio. Sigo intentando; probá con otra red, por ejemplo datos en vez de wifi.", true);
    }, 12000);
    try {
      client = await RF.connect({
        prefix: "rfs-",
        // también nos escuchamos a nosotros, para confirmar que la voz sale
        topics: ["radiofader/v1/+/listeners/+", "radiofader/v1/+/heard/+", ...STATIONS.map(s => RF.topicOf(s.id))],
        onChange: () => {
          counts();
          const up = !!client?.connected;
          if (up !== wasUp) { wasUp = up; idle(); }
        },
        onMessage,
      });
    } catch { say("No se pudo cargar la conexión. Revisá internet; reintento en unos segundos.", true); setTimeout(dial, 5000); }
  }
  function onMessage(topic, buf) {
    const [, , id, kind, who] = topic.split("/");
    if (kind === "live") { heard(topic, id, buf); return; }
    if (kind === "heard") {
      try {
        const a = JSON.parse(buf.toString());
        if (onAir && a.s === session && targets.includes(id)) acks.set(who, { at: Date.now(), ok: !!a.ok });
      } catch { }
      return;
    }
    const m = listeners.get(id) || listeners.set(id, new Map()).get(id);
    let t = 0;
    try { t = +JSON.parse(buf.toString() || "null")?.t || 0; } catch { }
    if (t && Date.now() - t < 150e3) m.set(who, Date.now()); else m.delete(who);
    counts();
  }
  setInterval(counts, 15e3);

  const acks = new Map(); // oyente -> { at, ok }: quién confirmó que recibe la voz
  const back = new Map(); // estación -> { at, delay, seq } del último paquete nuestro que volvió
  async function heard(topic, id, buf) {
    if (!onAir) return;
    const p = await RF.open(topic, new Uint8Array(buf)).catch(() => null);
    if (p && p.session === session && !p.end && !(back.get(id)?.seq >= p.seq)) back.set(id, { at: Date.now(), delay: Date.now() - p.t, seq: p.seq });
  }

  // ---------- micrófono ----------
  let mic = null, peak = 0, loudAt = 0; // loudAt: última vez que entró algún sonido
  async function openMic() {
    if (mic) { await mic.ctx.resume(); return; }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    const ctx = new AudioContext();
    const code = `registerProcessor("tap",class extends AudioWorkletProcessor{process(i){if(i[0][0])this.port.postMessage(i[0][0].slice());return true}})`;
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const src = ctx.createMediaStreamSource(stream);
    // sin graves de manipuleo ni agudos que la señal de 24 kHz no puede llevar
    const hp = new BiquadFilterNode(ctx, { type: "highpass", frequency: 70 });
    const lp = [0.54, 1.31].map(Q => new BiquadFilterNode(ctx, { type: "lowpass", frequency: 10000, Q: 20 * Math.log10(Q) }));
    const tap = new AudioWorkletNode(ctx, "tap", { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" });
    src.connect(hp).connect(lp[0]).connect(lp[1]).connect(tap);
    const ratio = ctx.sampleRate / RF.RATE;
    let pos = 0, last = 0, out = new Float32Array(CHUNK), n = 0;
    tap.port.onmessage = ({ data }) => {
      for (const x of data) { const a = Math.abs(x); if (a > peak) peak = a; if (a > 0.002) loudAt = Date.now(); }
      // remuestreo lineal a 24 kHz; pos = -1 es la última muestra del bloque anterior
      for (; pos < data.length - 1; pos += ratio) {
        const k = Math.floor(pos), f = pos - k, a = k < 0 ? last : data[k];
        out[n++] = a + (data[k + 1] - a) * f;
        if (n === CHUNK) { if (onAir) send(out); out = new Float32Array(CHUNK); n = 0; }
      }
      pos -= data.length;
      last = data[data.length - 1];
    };
    stream.getAudioTracks()[0].addEventListener("ended", () => {
      const was = onAir;
      closeMic();
      if (was) { stop(); say("El teléfono cortó el micrófono. Saliste del aire.", true); }
    });
    mic = { ctx, stream, flush() { if (n) send(out); } }; // el último pedacito, completado con silencio
  }
  function closeMic() {
    if (!mic) return;
    mic.stream.getTracks().forEach(t => t.stop());
    mic.ctx.close();
    mic = null;
    testing = false;
    $("#test").textContent = "Probar micrófono";
  }
  (function draw() {
    // en decibeles: -50 dB = vacío, 0 dB = lleno
    const db = peak > 0 ? 20 * Math.log10(peak) : -99;
    $("#level").style.transform = `scaleX(${mic ? Math.max(0, Math.min(1, 1 + db / 50)) : 0})`;
    peak *= 0.9;
    requestAnimationFrame(draw);
  })();

  // ---------- al aire ----------
  let onAir = false, busy = false, testing = false, session = 0, seq = 0, since = 0, targets = [], bed = false, lock = null, ticker = null;
  const adpcm = { p: 0, i: 0 };
  function pack(pcm, end) {
    const body = new Uint8Array(RF.HEAD + (pcm ? pcm.length / 2 : 0)), v = new DataView(body.buffer);
    body.set([82, 70, 1, (end ? 1 : 0) | (bed ? 2 : 0)]);
    v.setFloat64(4, session); v.setUint32(12, seq++); v.setFloat64(16, Date.now());
    v.setInt16(24, adpcm.p); body[26] = adpcm.i;
    if (pcm) for (let k = 0; k < pcm.length; k++) {
      let d = Math.round(Math.max(-1, Math.min(1, pcm[k])) * 32767) - adpcm.p, code = 0, s = RF.STEPS[adpcm.i];
      if (d < 0) { code = 8; d = -d; }
      if (d >= s) { code |= 4; d -= s; }
      if (d >= s >> 1) { code |= 2; d -= s >> 1; }
      if (d >= s >> 2) code |= 1;
      RF.step(adpcm, code);
      body[RF.HEAD + (k >> 1)] |= k & 1 ? code : code << 4;
    }
    return body;
  }
  function send(pcm, end) {
    const body = pack(pcm, end);
    for (const id of targets) {
      const topic = RF.topicOf(id);
      crypto.subtle.sign(RF.SIG, signKey, RF.signedPart(topic, body)).then(sig => {
        if (!client?.connected) return;
        const all = new Uint8Array(body.length + 64);
        all.set(body); all.set(new Uint8Array(sig), body.length);
        client.publish(topic, all, { qos: end ? 1 : 0 });
      });
    }
  }
  function say(text, bad) { if ($("#status").textContent !== text) $("#status").textContent = text; $("#status").classList.toggle("bad", !!bad); }
  const names = ids => ids.map(id => { const s = STATIONS.find(x => x.id === id); return s.name + (s.note ? " " + s.note : ""); }).join(", ");
  function report() {
    const t = Math.floor((Date.now() - since) / 1000), time = Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0");
    $("#air").textContent = "Cortar · " + time;
    const missing = targets.filter(id => Date.now() - (back.get(id)?.at || 0) > 3000);
    if (Date.now() - loudAt > 6000) {
      say("No me llega sonido del micrófono. Fijate que ninguna otra app lo esté usando y que no esté tapado; si sigue igual, cortá y volvé a salir.", true);
    } else if (!missing.length) {
      const delay = Math.max(...targets.map(id => back.get(id).delay)) / 1000 + 1.25; // + paquete y reserva del oyente
      const now = Date.now(), fresh = [...acks.values()].filter(a => now - a.at < 10000), hear = fresh.filter(a => a.ok).length;
      const where = `Estás saliendo en ${names(targets)}.`;
      if (hear) say(`${where} ${hear === 1 ? "Te oye 1 oyente" : `Te oyen ${hear} oyentes`}, con unos ${delay.toFixed(1).replace(".", ",")} s de retraso.`);
      else if (t < 8) say(where);
      else if (fresh.length) say(`${where} Tu voz llega al oyente, pero su navegador no la deja sonar: que toque pausa y otra vez ▶.`, true);
      else say(`${where} Pero ningún oyente confirma que la recibe: en el otro teléfono, recargá la radio y tocá ▶.`, true);
    } else if (t < 4) say("Saliendo…");
    else say(`Tu voz no está llegando a ${names(missing)}. Revisá internet; si vuelve, seguís al aire.`, true);
  }
  async function start() {
    if (!chosen().length) { say("Elegí al menos una radio.", true); return; }
    if (!client?.connected) { say("Todavía no hay conexión con las radios. Esperá unos segundos.", true); return; }
    try { await openMic(); }
    catch { closeMic(); say("No pude usar el micrófono. Permitilo en los ajustes del navegador para esta página.", true); return; }
    targets = chosen();
    bed = $("[name=bed]:checked").value === "1";
    session = since = Date.now(); seq = 0; adpcm.p = adpcm.i = 0;
    back.clear(); acks.clear(); loudAt = Date.now();
    onAir = true;
    $("#air").setAttribute("aria-pressed", "true");
    $("#test").hidden = true;
    document.querySelectorAll("#stations input").forEach(i => { i.disabled = true; });
    ticker = setInterval(report, 500);
    report();
    keepAwake();
  }
  function stop() {
    if (!onAir) return;
    mic?.flush();
    send(null, true);
    onAir = false;
    clearInterval(ticker);
    lock?.release().catch(() => { }); lock = null;
    closeMic();
    $("#air").setAttribute("aria-pressed", "false");
    $("#air").textContent = "Al aire";
    $("#test").hidden = false;
    document.querySelectorAll("#stations input").forEach(i => { i.disabled = !STATIONS.find(s => s.id === i.value).ready; });
    say("Saliste del aire. La radio vuelve a su programación.");
  }
  async function keepAwake() {
    try { const l = await navigator.wakeLock.request("screen"); if (onAir) lock = l; else l.release(); } catch { }
  }
  document.addEventListener("visibilitychange", () => { if (onAir && !document.hidden) keepAwake(); });
  document.querySelectorAll("[name=bed]").forEach(r => r.addEventListener("change", () => { bed = $("[name=bed]:checked").value === "1"; }));
  $("#air").addEventListener("click", async () => {
    if (busy) return;
    if (onAir) return stop();
    busy = true;
    try { await start(); } finally { busy = false; }
  });
  $("#test").addEventListener("click", async () => {
    if (busy) return;
    if (testing) { closeMic(); idle(); return; }
    busy = true;
    try {
      await openMic();
      testing = true;
      $("#test").textContent = "Terminar la prueba";
      say("Hablá: la barra tiene que moverse. Es solo una prueba, nadie te oye. Para salir, tocá «Al aire».");
    } catch { closeMic(); say("No pude usar el micrófono. Permitilo en los ajustes del navegador para esta página.", true); }
    busy = false;
  });
  addEventListener("beforeunload", e => { if (onAir) e.preventDefault(); });
  addEventListener("pagehide", stop);

  // ---------- entrada ----------
  function enter() { $("#boot").hidden = true; $("#login").hidden = true; $("#desk").hidden = false; dial(); }
  (async () => {
    // el enlace privado trae la clave después de #, que el navegador no manda a ningún servidor
    const m = location.hash.match(/^#clave=(.+)$/);
    if (m) {
      history.replaceState(null, "", location.pathname + location.search);
      try { await unlock(decodeURIComponent(m[1])); } catch { }
    }
    if (!signKey) signKey = await Promise.race([
      store("readonly", s => s.get("sign")).catch(() => null),
      new Promise(r => setTimeout(r, 2000, null)), // hay navegadores internos donde el guardado no contesta
    ]);
    if (signKey) enter(); else { $("#boot").hidden = true; $("#login").hidden = false; }
  })();
})();
