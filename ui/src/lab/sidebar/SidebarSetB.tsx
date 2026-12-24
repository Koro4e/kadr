import type { LabVariant } from "../types";
import { SidebarB1 } from "./SidebarB1";
import { SidebarB2 } from "./SidebarB2";

export const sidebarVariantsSetB: LabVariant[] = [
  {
    id: "sb3",
    name: "Индекс",
    pitch: "Кинотека как номер журнала: тёплый книжный корешок с вертикальной маркой KADR, нумерованные разделы 01–06 и раскрывающееся оглавление с крупной антиквой, тонкими линейками и красным акцентом.",
    stack: ["React", "TypeScript", "motion/react", "lucide-react", "clsx", "CSS container units"],
    Component: SidebarB1,
  },
  {
    id: "sb4",
    name: "Плёнка",
    pitch: "35-миллиметровая плёнка как навигация: тёмный корешок с перфорацией и живыми кадрами, янтарный рычаг «Сцены» и выезжающая колода-светокопия с нумерацией сцен, карточкой просмотра и счётчиком локальной кинотеки.",
    stack: ["React", "TypeScript", "motion/react", "lucide-react", "clsx", "CSS radial-gradient", "CSS container units"],
    Component: SidebarB2,
  },
];
