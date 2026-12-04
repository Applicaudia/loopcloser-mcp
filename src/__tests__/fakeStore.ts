/** In-memory NotebookStore for unit tests (rule-respecting logic only). */
import { deleteField, type NotebookStore } from '../loopcloser/store.js';

/**
 * Firestore delete sentinel detection: deleteField() returns a fresh
 * instance per call, so the fake store compares against the sentinel's
 * constructor (survives minification and SDK instance churn).
 */
const DELETE_SENTINEL_CLASS = deleteField().constructor;
function isDeleteSentinel(value: unknown): boolean {
  return typeof value === 'object' && value !== null && value.constructor === DELETE_SENTINEL_CLASS;
}

export function fakeStore(
  seed: Record<string, object> = {},
  hooks: { onGetDoc?: (path: string) => void } = {},
): NotebookStore & { dump(): Record<string, object> } {
  const docs = new Map<string, object>(Object.entries(seed));
  return {
    async getDoc<T>(path: string): Promise<T | undefined> {
      hooks.onGetDoc?.(path);
      const value = docs.get(path);
      return value ? ({ ...(value as object) } as T) : undefined;
    },
    async listDocs<T>(path: string): Promise<(T & { id: string })[]> {
      const prefix = `${path}/`;
      return [...docs.entries()]
        .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
        .map(([key, value]) => ({ ...(value as object), id: key.slice(prefix.length) }) as T & { id: string });
    },
    async setDoc(path: string, data: object): Promise<void> {
      docs.set(path, { ...(data as object) });
    },
    async updateFields(path: string, fields: Record<string, unknown>): Promise<void> {
      const current = docs.get(path);
      if (!current) throw new Error(`updateFields on missing doc: ${path}`);
      const next: Record<string, unknown> = { ...(current as Record<string, unknown>) };
      for (const [key, value] of Object.entries(fields)) {
        if (isDeleteSentinel(value)) delete next[key];
        else next[key] = value;
      }
      docs.set(path, next as object);
    },
    async batchSet(entries: { path: string; data: object }[]): Promise<void> {
      for (const entry of entries) docs.set(entry.path, { ...(entry.data as object) });
    },
    dump: () => Object.fromEntries(docs.entries()),
  };
}

export const TEST_CTX = { uid: 'user-1', generationId: 'gen-1' };
