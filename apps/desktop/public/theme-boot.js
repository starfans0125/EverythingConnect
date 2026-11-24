// Resolve the saved appearance before the first paint.
(function () {
  var root = document.documentElement;
  var theme = window.ecDesktop?.initialTheme || "system";
  try { theme = localStorage.getItem("econnect.theme.v1") || theme; } catch { /* Storage may be disabled. */ }
  if (theme !== "dark" && theme !== "light") theme = "system";
  var dark = theme === "dark" || (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  root.dataset.theme = dark ? "dark" : "light";
  root.style.colorScheme = root.dataset.theme;
  if (window.ecDesktop) root.classList.add("has-inset-titlebar");
  window.ecDesktop?.setTheme?.(theme).catch(function () {});
})();
