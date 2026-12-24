/* Estudio de Radio Fader: toma el micrófono y lo manda firmado a las radios elegidas.
 * El formato de los paquetes está explicado en player/live.js.
 */
(function () {
  // Para sumar una radio: "studio": true en su station.json y una línea acá.
  const STATIONS = [
    { id: "fader2", name: "Radio Fader II", note: "", ready: true },
  ];
  // Clave privada de firma, cifrada (PBKDF2 + AES-GCM). Para abrirla hacen falta dos cosas:
  // la llave del dispositivo, que trae el enlace privado, y la contraseña. Este archivo es
  // público: con la contraseña sola alguien podría adivinarla probando; con la llave, no.
  const LOCKED = {"salt":"e8T8ybn0F4NwvXT0S6/9nw==","iv":"Ahjd9lcD+LNT1BC6","data":"1gScypfQeiETVtiiKJkSraVJjYAzcc1iDz88kfZBz8b0y+GxsXYZpcyQ/MqTFhL0QE2aIVYn+hzVIiM/ITQXVdI7SORBZVedFrAzUkAix8KFm0pnFPC2R2S7CJXFBz7VrzgH+iWW1KJwDRkW32tZpQ0vg6hXGwuApG8id6slfkcyFWkNNwdNPtoOkMXcKdARtBl8AZHo47o7Ow=="};

  const RF = window.RadioFaderLive;
  const CHUNK = RF.RATE / 4; // 0,25 s
  const $ = s => document.querySelector(s);
  const bytes = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

  // ---------- contraseña ----------
  // La llave queda guardada en este navegador; la contraseña se pide cada vez y no se guarda.
  const SAVED = "rf-estudio-llave";
  let device = null, signKey = null;
  async function unlock(password) {
    const secret = new TextEncoder().encode(device + "\n" + password.trim());
    const base = await crypto.subtle.importKey("raw", secret, "PBKDF2", false, ["deriveKey"]);
    const aes = await crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: bytes(LOCKED.salt), iterations: 600000 }, base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
    const raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(LOCKED.iv) }, aes, bytes(LOCKED.data));
    signKey = await crypto.subtle.importKey("pkcs8", raw, RF.ALG, false, ["sign"]);
  }
  $("#login").addEventListener("submit", async e => {
    e.preventDefault();
    if (signKey) return;
    $("#loginMsg").textContent = "Entrando…";
    try { await unlock($("#pass").value); $("#pass").value = ""; $("#loginMsg").textContent = ""; enter(); }
    catch { $("#loginMsg").textContent = "Esa contraseña no es. Revisá mayúsculas y minúsculas, y probá de nuevo."; }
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
  let client = null;
  const READY = "Conectado. Elegí la radio y tocá «Al aire».";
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
    try { client = await RF.connect({ clientId: "rfs-" + Math.random().toString(36).slice(2, 14) }); }
    catch { say("No se pudo cargar la conexión. Revisá internet; reintento en unos segundos.", true); setTimeout(dial, 5000); return; }
    client.on("connect", () => {
      client.subscribe("radiofader/v1/+/listeners/+", { qos: 0 });
      client.subscribe(STATIONS.map(s => RF.topicOf(s.id)), { qos: 0 }); // nos escuchamos para confirmar que la voz sale
      counts();
      idle();
    });
    client.on("close", counts);
    client.on("message", (topic, buf) => {
      const [, , id, kind, who] = topic.split("/");
      if (kind === "live") { heard(topic, id, buf); return; }
      const m = listeners.get(id) || listeners.set(id, new Map()).get(id);
      let t = 0;
      try { t = +JSON.parse(buf.toString() || "null")?.t || 0; } catch { }
      if (t && Date.now() - t < 150e3) m.set(who, Date.now()); else m.delete(who);
      counts();
    });
  }
  setInterval(counts, 15e3);

  const back = new Map(); // estación -> { at, delay } del último paquete nuestro que volvió
  async function heard(topic, id, buf) {
    if (!onAir) return;
    const p = await RF.open(topic, new Uint8Array(buf)).catch(() => null);
    if (p && p.session === session && !p.end) back.set(id, { at: Date.now(), delay: Date.now() - p.t });
  }

  // ---------- micrófono ----------
  let mic = null, peak = 0;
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
      for (const x of data) { const a = Math.abs(x); if (a > peak) peak = a; }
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
    if (!missing.length) {
      const delay = Math.max(...targets.map(id => back.get(id).delay)) / 1000 + 1.25; // + paquete y reserva del oyente
      say(`Estás saliendo en ${names(targets)}. Te oyen con unos ${delay.toFixed(1).replace(".", ",")} s de retraso.`);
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
    back.clear();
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
      say("Hablá: la barra tiene que moverse. Nadie te escucha todavía.");
    } catch { closeMic(); say("No pude usar el micrófono. Permitilo en los ajustes del navegador para esta página.", true); }
    busy = false;
  });
  addEventListener("beforeunload", e => { if (onAir) e.preventDefault(); });
  addEventListener("pagehide", stop);

  // ---------- entrada ----------
  function enter() { $("#boot").hidden = true; $("#login").hidden = true; $("#desk").hidden = false; dial(); }
  // el enlace privado trae la llave después de #, que el navegador no manda a ningún servidor
  const m = location.hash.match(/^#llave=([\w-]+)$/);
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  try {
    if (m) localStorage.setItem(SAVED, m[1]);
    device = localStorage.getItem(SAVED);
    indexedDB.deleteDatabase("rf-estudio"); // la versión anterior guardaba acá la entrada sin contraseña
  } catch { }
  if (m) device = m[1];
  if (device) { $("#boot").hidden = true; $("#login").hidden = false; }
  else $("#boot").textContent = "Este navegador todavía no está habilitado. Abrí una vez tu enlace privado y después entrá con tu contraseña.";
})();
