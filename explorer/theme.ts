// Apply the requested theme before the first stylesheet and paint.
const theme = new URLSearchParams(window.location.search).get("__theme");
if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
