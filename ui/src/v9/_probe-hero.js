JSON.stringify((() => {
  const out = [];
  const walk = (el, d, max) => {
    if (!el || d > max) return;
    for (const c of el.children) {
      const tag = c.tagName.toLowerCase();
      if (["script", "style", "path", "defs"].includes(tag)) continue;
      const cls = (typeof c.className === "string" ? c.className : "").trim().split(/\s+/).slice(0, 6).join(".");
      const txt = (c.childElementCount === 0 ? c.textContent : "").trim().replace(/\s+/g, " ").slice(0, 34);
      out.push(" ".repeat(d * 2) + tag + (cls ? "." + cls : "") + (txt ? ' "' + txt + '"' : ""));
      if (!["svg", "button", "a", "img"].includes(tag)) walk(c, d + 1, max);
    }
  };
  const h = document.querySelector(".nx-hero");
  walk(h, 0, 7);
  out.push("=== chapter ===");
  const ch = document.querySelector(".nx-chapter--continue");
  if (ch) walk(ch, 0, 8);
  out.push("=== smart ===");
  const ch2 = document.querySelector(".nx-chapter--smart");
  if (ch2) walk(ch2, 0, 6);
  return out.join("\n");
})())
