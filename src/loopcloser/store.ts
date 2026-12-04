/**
 * Thin Firestore access seam for the MCP tools.
 *
 * The seam exists for testability (fake store in unit tests) and so every
 * read/write flows through one rule-respecting path: the Firestore client
 * SDK as the signed-in user. Admin SDK is never used (REQ-MCP-002).
 *
 * Mutation writes use narrow field updates (updateDoc) so a concurrent edit
 * in the app is never silently reverted by a full-record replacement; only
 * createQuestionSet replaces whole-doc (with a collision-resistant id).
 */
import { getFirestore, type Firestore } from 'firebase/firestore';
import { collection, deleteField, doc, getDoc, getDocs, setDoc, updateDoc, writeBatch } from 'firebase/firestore';
import type { SessionHandle } from '../auth/firebaseSession.js';
import { notebookDocPath } from './paths.js';

export interface NotebookStore {
  /** Read one document; undefined when absent. */
  getDoc<T>(path: string): Promise<T | undefined>;
  /** List all documents in a collection as {id, ...data}. */
  listDocs<T>(path: string): Promise<(T & { id: string })[]>;
  /** Create-or-replace a document (the repository's upsert semantics). */
  setDoc(path: string, data: object): Promise<void>;
  /**
   * Update only the given fields; a value of deleteField() clears the key.
   * Fails when the document does not exist (Firestore updateDoc contract).
   */
  updateFields(path: string, fields: Record<string, unknown>): Promise<void>;
  /**
   * Batched create-or-replace, chunked at 400 ops per commit: each CHUNK is
   * atomic, but a multi-chunk batch can leave earlier chunks committed if a
   * later chunk fails. Callers should keep batches within one chunk (the
   * registration layer caps assign_reviewers at 400 pairs) when they need
   * all-or-nothing semantics.
   */
  batchSet(docs: { path: string; data: object }[]): Promise<void>;
}

/** Doc paths have an even segment count; collection paths are odd. */
export function validatePath(path: string, kind: 'doc' | 'collection'): string[] {
  const parts = path.split('/').filter((s) => s.length > 0);
  const wantedEven = kind === 'doc';
  if (parts.length < 2 || (parts.length % 2 === 0) !== wantedEven) {
    throw new Error(`expected a ${kind} path (odd segments for collection, even for doc), got ${parts.length} segments`);
  }
  return parts;
}

export function firestoreStore(session: SessionHandle, firestore?: Firestore): NotebookStore {
  const db = firestore ?? getFirestore(session.app);
  return {
    async getDoc<T>(path: string): Promise<T | undefined> {
      validatePath(path, 'doc');
      const snapshot = await getDoc(doc(db, path));
      return snapshot.exists() ? (snapshot.data() as T) : undefined;
    },
    async listDocs<T>(path: string): Promise<(T & { id: string })[]> {
      validatePath(path, 'collection');
      const snapshot = await getDocs(collection(db, path));
      return snapshot.docs.map((d) => ({ ...(d.data() as T), id: d.id }));
    },
    async setDoc(path: string, data: object): Promise<void> {
      validatePath(path, 'doc');
      await setDoc(doc(db, path), data);
    },
    async updateFields(path: string, fields: Record<string, unknown>): Promise<void> {
      validatePath(path, 'doc');
      await updateDoc(doc(db, path), fields);
    },
    async batchSet(docs: { path: string; data: object }[]): Promise<void> {
      // Fail fast above one atomic batch (Firestore caps at 500 ops): silent
      // multi-chunk writes would break all-or-nothing semantics.
      if (docs.length > 400) {
        throw new Error(`batchSet supports at most 400 documents per atomic batch, got ${docs.length}`);
      }
      for (const entry of docs) validatePath(entry.path, 'doc');
      if (docs.length === 0) return;
      const batch = writeBatch(db);
      for (const entry of docs) {
        batch.set(doc(db, entry.path), entry.data);
      }
      await batch.commit();
    },
  };
}

export interface NotebookContext {
  uid: string;
  generationId: string;
}

/** Resolve the active generation from the notebook header doc. */
export async function resolveNotebookContext(store: NotebookStore, session: SessionHandle): Promise<NotebookContext> {
  const header = await store.getDoc<{ activeGenerationId?: string }>(notebookDocPath(session.uid));
  if (!header?.activeGenerationId) {
    throw new Error('no active notebook generation found for this account');
  }
  return { uid: session.uid, generationId: header.activeGenerationId };
}

export { deleteField };
