/* Fader Metal — установка приложения (PWA).
 * Android / Chrome / Edge: кнопка «Установить приложение» (событие beforeinstallprompt).
 * iPhone / iPad (Safari): подсказка «Поделиться → На экран „Домой“».
 */
(function () {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register(new URL("sw.js", location.href)).catch(() => {});
  }
  const box = document.getElementById("install");
  if (!box) return;
  const btn = box.querySelector("button");
  const hint = box.querySelector(".install-hint");
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  if (standalone) return; // уже открыто как приложение

  box.hidden = false; // кнопка видна всегда; если браузер не умеет ставить сам — показываем подсказку
  let deferred = null;
  window.addEventListener("beforeinstallprompt", e => {
    e.preventDefault();
    deferred = e;
  });
  btn.addEventListener("click", async () => {
    if (deferred) {
      deferred.prompt();
      const { outcome } = await deferred.userChoice;
      deferred = null;
      if (outcome === "accepted") box.hidden = true;
    } else {
      hint.hidden = !hint.hidden;
    }
  });
  window.addEventListener("appinstalled", () => { box.hidden = true; });

  // iOS: своего окна установки нет — показываем кнопку с подсказкой
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (ios) {
    hint.textContent = "На iPhone: откройте страницу в Safari, нажмите «Поделиться» (квадрат со стрелкой) и выберите «На экран „Домой“».";
  }
})();
