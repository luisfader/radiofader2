/* Fader Metal — пять стилей страницы. Выбор хранится в localStorage («fader-metal-theme»). */
(function () {
  const KEY = "fader-metal-theme";
  const root = document.documentElement;
  const buttons = [...document.querySelectorAll(".themes [data-set]")];
  const label = document.getElementById("themeName");
  const known = buttons.map(b => b.dataset.set);

  function apply(name, save) {
    if (!known.includes(name)) name = known[0];
    root.dataset.theme = name;
    for (const b of buttons) b.setAttribute("aria-pressed", String(b.dataset.set === name));
    const cur = buttons.find(b => b.dataset.set === name);
    if (label && cur) label.textContent = cur.textContent.trim();
    if (save) try { localStorage.setItem(KEY, name); } catch (e) {}
  }

  for (const b of buttons) b.addEventListener("click", () => apply(b.dataset.set, true));
  apply(root.dataset.theme, false);
})();
