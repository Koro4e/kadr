/** Длинные названия уменьшаем ступенями: афиша остаётся в две-три строки. */
export function titleSize(name: string): string {
  const longest = Math.max(0, ...name.split(/\s+/).map((word) => word.length));
  if (name.length > 34 || longest > 15) return "is-long";
  if (name.length > 20 || longest > 11) return "is-medium";
  return "";
}
