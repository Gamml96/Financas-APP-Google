// Erro de chunk antigo após deploy: o celular está com a versão anterior
// cacheada (index.html velho) e tenta baixar um chunk lazy cujo hash já foi
// substituído no servidor — o arquivo retorna 404 e o import dinâmico falha.
// A correção é recarregar a página uma vez para pegar a versão nova, com
// trava anti-loop: se já recarregamos por esse motivo há menos de 60s e o
// erro voltou, não recarrega de novo (mostra a tela de erro normal). A trava
// NÃO é limpa no carregamento bem-sucedido de propósito: ela expira sozinha
// pela janela de tempo, o que evita loop mesmo se o chunk novo também falhar
// (ex.: sem rede) logo após o reload.

export const CHUNK_RELOAD_STORAGE_KEY = 'vidi:chunk-reload-at';
export const CHUNK_RELOAD_WINDOW_MS = 60_000;

const CHUNK_ERROR_PATTERNS = [
  'failed to fetch dynamically imported module',
  'error loading dynamically imported module',
  'importing a module script failed',
  'chunkloaderror',
  'loading chunk',
  'failed to load module script',
];

export function isChunkLoadError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  const haystack = `${name} ${message}`.toLowerCase();
  return CHUNK_ERROR_PATTERNS.some((pattern) => haystack.includes(pattern));
}

export interface ChunkReloadStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

// Retorna true (e registra o momento) se o reload automático está liberado;
// false se já houve reload por chunk dentro da janela anti-loop. Storage
// indisponível (ex.: modo privado bloqueando) libera o reload — melhor
// tentar uma vez do que mostrar a tela de erro direto.
export function claimChunkReload(
  storage: ChunkReloadStorage | null,
  now: number = Date.now(),
): boolean {
  if (!storage) return true;
  try {
    const last = Number(storage.getItem(CHUNK_RELOAD_STORAGE_KEY));
    if (Number.isFinite(last) && last > 0 && now - last < CHUNK_RELOAD_WINDOW_MS) {
      return false;
    }
    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(now));
    return true;
  } catch {
    return true;
  }
}

function sessionStorageOrNull(): ChunkReloadStorage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

// Se o erro for de chunk e a trava liberar, recarrega e retorna true.
export function reloadOnceForChunkError(error: unknown): boolean {
  if (!isChunkLoadError(error)) return false;
  if (!claimChunkReload(sessionStorageOrNull())) return false;
  window.location.reload();
  return true;
}

// Listener global: cobre o evento do Vite (preload de chunk lazy) e imports
// dinâmicos fora do React (handlers), que não passam pelo ErrorBoundary.
export function installChunkReloadHandler(): void {
  window.addEventListener('vite:preloadError', (event) => {
    // Só previne o erro (que iria para o ErrorBoundary) se formos recarregar;
    // com a trava ativa, deixa o erro subir e mostrar a tela normal.
    if (claimChunkReload(sessionStorageOrNull())) {
      event.preventDefault();
      window.location.reload();
    }
  });
  window.addEventListener('unhandledrejection', (event) => {
    reloadOnceForChunkError(event.reason);
  });
}
