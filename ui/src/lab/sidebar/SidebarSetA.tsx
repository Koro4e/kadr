import type { LabVariant } from "../types";
import { SidebarA1 } from "./SidebarA1";
import { SidebarA2 } from "./SidebarA2";

export const sidebarVariantsSetA: LabVariant[] = [
  {
    id: "sb1",
    name: "Полка",
    pitch: "Неподвижная библиотечная панель встык к левому краю: навигация с номерами, полка «Продолжить», статистика коллекции и перетекающий контент при сворачивании.",
    stack: ["Docked shell", "Flex reflow", "Opaque ink", "Warm bronze accent"],
    Component: SidebarA1,
  },
  {
    id: "sb2",
    name: "Кулисы",
    pitch: "Театральный занавес в бордовом бархате: закрытая кромка-корешок с вертикальным KADR, раскрытие по наведению, клику или фокусу и крупная навигация Prata с программой вечера.",
    stack: ["Curtain reveal", "Hover intent 220ms", "Oxblood velvet", "Prata display"],
    Component: SidebarA2,
  },
];
