import type { LabVariant } from "../types";
import { Placeholder } from "../shared";

const names = ["Полка", "Кулисы", "Индекс", "Плёнка", "Программка"];

export const sidebarVariants: LabVariant[] = names.map((name, index) => ({
  id: `sb${index + 1}`,
  name,
  pitch: "Ожидает нового макета.",
  stack: ["HTML mockup"],
  Component: (props) => <Placeholder {...props} label={`Панель ${index + 1} · ${name}`} />,
}));
