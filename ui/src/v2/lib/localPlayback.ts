/**
 * Запасной путь из шита «Выберите источник», когда онлайн-поиск ничего не нашёл:
 * пользователь открывает файл с устройства — плеер играет его напрямую через blob-URL.
 * Намерение живёт до перехода на /watch и забирается PlayerPage.
 */
export type LocalFileIntent = {
  url: string;
  name: string;
  titleId: string;
  at: number;
};

const TTL_MS = 90_000;
let pending: LocalFileIntent | null = null;

export function setPendingLocalFile(file: File, titleId: string): void {
  if (pending) {
    try {
      URL.revokeObjectURL(pending.url);
    } catch {
      /* noop */
    }
  }
  pending = { url: URL.createObjectURL(file), name: file.name || "Видео с устройства", titleId, at: Date.now() };
}

export function peekPendingLocalFile(titleId: string): LocalFileIntent | null {
  if (!pending) return null;
  if (pending.titleId !== titleId || Date.now() - pending.at > TTL_MS) {
    clearPendingLocalFile();
    return null;
  }
  return pending;
}

export function clearPendingLocalFile(): void {
  if (!pending) return;
  try {
    URL.revokeObjectURL(pending.url);
  } catch {
    /* noop */
  }
  pending = null;
}
