/**
 * The handles of a `GElement` archive: objects are numbered in the order they are first referenced.
 *
 * Port of RvtIO `src/RvtIO/Parsing/GElementArchiveHandles.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md).
 */

import type { Walk } from "./wide-block-walker.ts";

// Null, the document, and the root geometry already occupy handles 0 through 2.
const FirstObject = 3;

export class GElementArchiveHandles {
  private readonly handles = new Map<number, number>();

  assign(identity: number): number {
    if (identity < FirstObject)
      return identity;
    let handle = this.handles.get(identity);
    if (handle === undefined) {
      handle = FirstObject + this.handles.size;
      this.handles.set(identity, handle);
    }
    return handle;
  }

  get count(): number {
    return this.handles.size;
  }
}

export function isCanonical(walk: Walk): boolean {
  const references = walk.archiveReferences;
  if (!walk.exact || references === null)
    return false;
  const handles = new GElementArchiveHandles();
  const owners = new Set<number>();
  for (const reference of references) {
    // An edge can reference a loop before the owning pointer to that loop is stored.
    if (handles.assign(reference.handle) !== reference.handle)
      return false;
    const queued = reference.queuedObject;
    if (queued === null || queued === undefined)
      continue;
    if (reference.handle < FirstObject || queued !== owners.size || owners.has(reference.handle))
      return false;
    owners.add(reference.handle);
  }
  return owners.size === handles.count && owners.size === walk.queue.length;
}
