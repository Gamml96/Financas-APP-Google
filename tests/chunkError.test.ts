import { describe, expect, it } from 'vitest';
import {
  CHUNK_RELOAD_STORAGE_KEY,
  CHUNK_RELOAD_WINDOW_MS,
  claimChunkReload,
  isChunkLoadError,
  type ChunkReloadStorage,
} from '../src/services/chunkError';

function fakeStorage(initial: Record<string, string> = {}): ChunkReloadStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
  };
}

describe('isChunkLoadError', () => {
  it('reconhece as mensagens dos navegadores', () => {
    expect(isChunkLoadError(new Error(
      'Failed to fetch dynamically imported module: https://financas-app-google.vercel.app/assets/AnalysisView-ZrqmR4D0.js',
    ))).toBe(true);
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('error loading dynamically imported module'))).toBe(true);
    const chunkError = new Error('Loading chunk 42 failed.');
    chunkError.name = 'ChunkLoadError';
    expect(isChunkLoadError(chunkError)).toBe(true);
    expect(isChunkLoadError('Failed to fetch dynamically imported module')).toBe(true);
  });

  it('não confunde com erro comum do app', () => {
    expect(isChunkLoadError(new Error('permission-denied'))).toBe(false);
    expect(isChunkLoadError(new Error('Network request failed'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
  });
});

describe('claimChunkReload (trava anti-loop)', () => {
  it('libera o primeiro reload e registra o momento', () => {
    const storage = fakeStorage();
    expect(claimChunkReload(storage, 1_000_000)).toBe(true);
    expect(storage.data.get(CHUNK_RELOAD_STORAGE_KEY)).toBe('1000000');
  });

  it('bloqueia segundo reload dentro da janela de 60s', () => {
    const storage = fakeStorage({ [CHUNK_RELOAD_STORAGE_KEY]: '1000000' });
    expect(claimChunkReload(storage, 1_000_000 + CHUNK_RELOAD_WINDOW_MS - 1)).toBe(false);
    // Não sobrescreve o registro quando bloqueia.
    expect(storage.data.get(CHUNK_RELOAD_STORAGE_KEY)).toBe('1000000');
  });

  it('libera de novo depois que a janela expira', () => {
    const storage = fakeStorage({ [CHUNK_RELOAD_STORAGE_KEY]: '1000000' });
    const later = 1_000_000 + CHUNK_RELOAD_WINDOW_MS;
    expect(claimChunkReload(storage, later)).toBe(true);
    expect(storage.data.get(CHUNK_RELOAD_STORAGE_KEY)).toBe(String(later));
  });

  it('storage ausente ou quebrado libera o reload', () => {
    expect(claimChunkReload(null, 1_000_000)).toBe(true);
    const broken: ChunkReloadStorage = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
    };
    expect(claimChunkReload(broken, 1_000_000)).toBe(true);
    const garbage = fakeStorage({ [CHUNK_RELOAD_STORAGE_KEY]: 'não-é-número' });
    expect(claimChunkReload(garbage, 1_000_000)).toBe(true);
  });
});
