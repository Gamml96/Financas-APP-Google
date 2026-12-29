import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runLogoutFlow, type LogoutFlowDeps } from '../src/services/logoutFlow';

/**
 * Logout nunca morto (resíduo do PR #34): falha/trava na espera das
 * escritas pendentes ou na limpeza de cache/IndexedDB não impede o
 * signOut nem o feedback; signOut falho sempre avisa e restaura a
 * persistência, sem reload.
 */

function deps(overrides: Partial<LogoutFlowDeps> = {}): LogoutFlowDeps & {
  calls: string[];
} {
  const calls: string[] = [];
  const base: LogoutFlowDeps = {
    clearLocalCaches: () => calls.push('clear-local'),
    waitForPendingWrites: async () => {
      calls.push('wait');
    },
    signOut: async () => {
      calls.push('sign-out');
    },
    resumeCachePersist: () => calls.push('resume'),
    clearIndexedDb: async () => {
      calls.push('clear-idb');
    },
    reload: () => calls.push('reload'),
    onSignOutError: () => calls.push('feedback'),
    waitTimeoutMs: 20,
    clearTimeoutMs: 20,
  };
  return { ...base, ...overrides, calls };
}

describe('runLogoutFlow', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('caminho feliz: limpa, espera, sai, limpa de novo, IndexedDB, reload', async () => {
    const d = deps();
    await expect(runLogoutFlow(d)).resolves.toBe('signed-out');
    expect(d.calls).toEqual([
      'clear-local',
      'wait',
      'sign-out',
      'clear-local',
      'clear-idb',
      'reload',
    ]);
  });

  it('waitForPendingWrites rejeitando não impede o signOut (bug antigo)', async () => {
    const d = deps({
      waitForPendingWrites: async () => {
        throw new Error('firestore indisponível');
      },
    });
    await expect(runLogoutFlow(d)).resolves.toBe('signed-out');
    expect(d.calls).toContain('sign-out');
    expect(d.calls).toContain('reload');
    expect(d.calls).not.toContain('feedback');
  });

  it('waitForPendingWrites travado estoura o teto e sai mesmo assim', async () => {
    const d = deps({
      waitForPendingWrites: () => new Promise(() => {}),
    });
    await expect(runLogoutFlow(d)).resolves.toBe('signed-out');
    expect(d.calls).toContain('sign-out');
    expect(d.calls).toContain('reload');
  });

  it('clearLocalCaches lançando não impede o signOut', async () => {
    let first = true;
    const d = deps({
      clearLocalCaches: () => {
        if (first) {
          first = false;
          throw new Error('storage quebrado');
        }
        d.calls.push('clear-local');
      },
    });
    await expect(runLogoutFlow(d)).resolves.toBe('signed-out');
    expect(d.calls).toContain('sign-out');
    expect(d.calls).toContain('reload');
  });

  it('clearIndexedDb rejeitando não segura o reload', async () => {
    const d = deps({
      clearIndexedDb: async () => {
        throw new Error('failed-precondition: outra aba aberta');
      },
    });
    await expect(runLogoutFlow(d)).resolves.toBe('signed-out');
    expect(d.calls).toContain('sign-out');
    expect(d.calls).toContain('reload');
  });

  it('clearIndexedDb travado estoura o teto e recarrega mesmo assim', async () => {
    const d = deps({
      clearIndexedDb: () => new Promise(() => {}),
    });
    await expect(runLogoutFlow(d)).resolves.toBe('signed-out');
    expect(d.calls).toContain('reload');
  });

  it('signOut falho: feedback, persistência restaurada, sem reload', async () => {
    const onSignOutError = vi.fn();
    const d = deps({
      signOut: async () => {
        throw new Error('rede caiu');
      },
      onSignOutError,
    });
    await expect(runLogoutFlow(d)).resolves.toBe('sign-out-failed');
    expect(onSignOutError).toHaveBeenCalledTimes(1);
    expect(d.calls).toContain('resume');
    expect(d.calls).not.toContain('clear-idb');
    expect(d.calls).not.toContain('reload');
  });

  it('feedback acontece mesmo se restaurar a persistência falhar', async () => {
    const onSignOutError = vi.fn();
    const d = deps({
      signOut: async () => {
        throw new Error('rede caiu');
      },
      resumeCachePersist: () => {
        throw new Error('storage quebrado');
      },
      onSignOutError,
    });
    await expect(runLogoutFlow(d)).resolves.toBe('sign-out-failed');
    expect(onSignOutError).toHaveBeenCalledTimes(1);
    expect(d.calls).not.toContain('reload');
  });

  it('tudo falhando ao redor: signOut ainda é tentado e há feedback', async () => {
    const signOut = vi.fn(async () => {
      throw new Error('rede caiu');
    });
    const onSignOutError = vi.fn();
    const d = deps({
      clearLocalCaches: () => {
        throw new Error('storage quebrado');
      },
      waitForPendingWrites: async () => {
        throw new Error('firestore indisponível');
      },
      signOut,
      onSignOutError,
    });
    await expect(runLogoutFlow(d)).resolves.toBe('sign-out-failed');
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(onSignOutError).toHaveBeenCalledTimes(1);
  });
});
