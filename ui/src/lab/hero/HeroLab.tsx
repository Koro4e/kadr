import type { LabVariant } from "../types";
import { Placeholder } from "../shared";

const names = ["Большой экран", "Афиша", "Тираж", "Продолжить", "Титры"];

export const heroVariants: LabVariant[] = names.map((name, index) => ({
  id: `hr${index + 1}`,
  name,
  pitch: "Ожидает нового макета.",
  stack: ["HTML mockup"],
  Component: (props) => <Placeholder {...props} label={`Hero ${index + 1} · ${name}`} />,
}));
