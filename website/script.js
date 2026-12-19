// Theme toggle, mobile menu and copy buttons. The page works without this script.

const root = document.documentElement;
const systemLight = window.matchMedia("(prefers-color-scheme: light)");

function currentTheme() {
  return root.dataset.theme ?? (systemLight.matches ? "light" : "dark");
}

function setThemeColor() {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = currentTheme() === "light" ? "#ffffff" : "#050b1a";
}

document.querySelector(".theme-toggle")?.addEventListener("click", () => {
  const next = currentTheme() === "light" ? "dark" : "light";
  root.dataset.theme = next;
  try { localStorage.setItem("theme", next); } catch {}
  setThemeColor();
});
systemLight.addEventListener("change", setThemeColor);
setThemeColor();

const menuButton = document.querySelector(".menu-btn");
const menu = document.getElementById("mobile-menu");

function setMenu(open) {
  if (!menuButton || !menu) return;
  menu.hidden = !open;
  menuButton.setAttribute("aria-expanded", String(open));
}

menuButton?.addEventListener("click", () => setMenu(menu.hidden));
menu?.addEventListener("click", (event) => {
  if (event.target.closest("a")) setMenu(false);
});
window.matchMedia("(min-width: 901px)").addEventListener("change", (event) => {
  if (event.matches) setMenu(false);
});

for (const button of document.querySelectorAll("[data-copy]")) {
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(button.dataset.copy);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Select and copy";
    }
    setTimeout(() => { button.textContent = "Copy"; }, 1600);
  });
}
