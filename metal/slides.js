/* Fader Metal — картинки в .metal-art сменяют друг друга плавным переходом. */
(function () {
  const slides = [...document.querySelectorAll(".metal-art img.slide")];
  if (slides.length < 2) return;
  const EVERY = 12000; // мс на одну картинку
  let i = slides.findIndex(s => s.classList.contains("is-on"));
  if (i < 0) i = 0;

  function next() {
    if (document.hidden) return;
    const n = (i + 1) % slides.length;
    const img = slides[n];
    if (!img.complete) { img.loading = "eager"; return; } // ещё грузится — покажем в следующий раз
    slides[i].classList.remove("is-on");
    img.classList.add("is-on");
    i = n;
  }

  // подгружаем остальные картинки заранее, когда страница уже открылась
  window.addEventListener("load", () => slides.forEach(s => { s.loading = "eager"; }));
  setInterval(next, EVERY);
})();
