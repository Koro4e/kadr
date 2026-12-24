import type { LabVariant } from "../types";
import { SettingsS5 } from "./SettingsS5";

export const SettingsSetS5: LabVariant[] = [
  {
    id: "st5",
    name: "Проектор",
    pitch: "Тактильный пульт киномеханика с верньером и плёночным картриджем",
    stack: ["React", "SVG dial", "Pointer + wheel + keys"],
    Component: SettingsS5,
  },
];
