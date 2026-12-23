import { useState } from 'react';
import type { ProjectLibrary } from '@ic/shared';
import { createDraftStore, currentSessionId, libraryToDraft } from '../draft-store.ts';
import type { DraftState } from './draft.ts';
import type { LibraryLocation } from './types.ts';

/** 浏览器草稿要比目录提交更早落盘。 */
const DRAFT_DEBOUNCE_MS = 120;

export function useLocalDraft() {
  const [draftError, setDraftError] = useState<string | null>(null);
  const [local] = useState(() => {
    const store = createDraftStore();
    const sessionId = currentSessionId();
    let timer: number | null = null;

    function cancelPending() {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
    }

    async function save({ library, libraryId, baseRevision, seq }: DraftState) {
      const record = libraryToDraft(library, { libraryId, sessionId, baseRevision, localRevision: seq });
      const result = await store.save(record);
      setDraftError(result.ok ? null : (result.message ?? '写本机草稿失败'));
    }

    return {
      available: store.available,
      load: (libraryId: string) => store.load(libraryId, sessionId),
      loadLatestLibrary: () => store.loadLatestLibrary(),
      cacheLibrary({ libraryId, root, revision }: LibraryLocation, library: ProjectLibrary) {
        return store.saveLibrary({ libraryId, root, revision, library, updatedAt: Date.now() });
      },
      persist(state: DraftState) {
        if (!store.available) return;
        cancelPending();
        timer = window.setTimeout(() => {
          timer = null;
          void save(state);
        }, DRAFT_DEBOUNCE_MS);
      },
      // 只有收到对应修订的回执或明确放弃本地变更时才清草稿。
      clear(libraryId: string) {
        cancelPending();
        return store.remove(libraryId, sessionId);
      },
    };
  });
  return { local, draftError };
}
