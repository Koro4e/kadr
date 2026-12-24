JSON.stringify((() => {
  const out = [];
  const walk = (el, d, max) => {
    if (!el || d > max) return;
    for (const c of el.children) {
      const tag = c.tagName.toLowerCase();
      if (["script", "style", "path", "defs", "svg", "img", "canvas", "video"].includes(tag)) continue;
      const cls = (typeof c.className === "string" ? c.className : "").trim().split(/\s+/).slice(0, 6).join(".");
      if (!cls) { walk(c, d, max); continue; }
      const r = c.getBoundingClientRect();
      const cs = getComputedStyle(c);
      const txt = (c.childElementCount === 0 ? c.textContent : "").trim().replace(/\s+/g, " ").slice(0, 26);
      const hidden = r.width === 0 || r.height === 0 || cs.display === "none" || cs.visibility === "hidden";
      if (hidden) continue;
      out.push(" ".repeat(d) + tag + "." + cls + " [" + Math.round(r.x) + "," + Math.round(r.y) + " " + Math.round(r.width) + "x" + Math.round(r.height) + "]" + (txt ? ' "' + txt + '"' : ""));
      if (d < max) walk(c, d + 1, max);
    }
  };
  const shell = document.querySelector(".app-shell") || document.querySelector("main");
  walk(shell.parentElement || document.body, 0, Number(window.__PD || 4));
  return out.join("\n");
})())
