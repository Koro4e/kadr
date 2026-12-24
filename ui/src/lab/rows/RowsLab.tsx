import type { LabVariant } from "../types";
import "./rows.css";
import { Rw1 } from "./rw1";
import { Rw2 } from "./rw2";
import { Rw3 } from "./rw3";
import { Rw4 } from "./rw4";
import { Rw5 } from "./rw5";

export const rowsVariants: LabVariant[] = [
  {
    id: "rw1",
    name: "Большой экран",
    pitch: "Спокойная витрина: крупный кадр, полки постеров и быстрый просмотр поверх страницы.",
    stack: ["React", "motion/react", "Embla", "lucide-react"],
    Component: Rw1,
  },
  {
    id: "rw2",
    name: "Кинотетрадь",
    pitch: "Редакционная главная как бумажная кинотетрадь: подборки, десятка и лист для просмотра.",
    stack: ["React", "motion/react", "Embla", "lucide-react"],
    Component: Rw2,
  },
  {
    id: "rw3",
    name: "Мозаика вечера",
    pitch: "Тёмная мозаика для выбора: плитки вечера, фильтры каталога и быстрый просмотр по центру.",
    stack: ["React", "motion/react", "NumberFlow", "lucide-react"],
    Component: Rw3,
  },
  {
    id: "rw4",
    name: "Кинополка",
    pitch: "Тактильная полка с 3D-витриной, каналами и кинолентами; фокус остаётся на сцене.",
    stack: ["React", "Embla", "lucide-react"],
    Component: Rw4,
  },
  {
    id: "rw5",
    name: "С возвращением",
    pitch: "Возвращение к просмотру: таймер, продолжение, библиотека с фильтрами и выдвижная панель.",
    stack: ["React", "motion/react", "Embla", "lucide-react"],
    Component: Rw5,
  },
];
