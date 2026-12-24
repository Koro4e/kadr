import type { LabVariant } from "../types";
import { Placeholder } from "../shared";

const names = ["Пульт", "Кинозал", "Монтажный лист", "Диспетчер", "Проектор"];

export const settingsVariants: LabVariant[] = names.map((name, index) => ({
  id: `st${index + 1}`,
  name,
  pitch: "Ожидает нового макета.",
  stack: ["HTML mockup"],
  Component: (props) => <Placeholder {...props} label={`Настройки ${index + 1} · ${name}`} />,
}));
