/**
 * Counts how many pieces of work are in progress per id. An id stays active
 * until every piece of work that entered has left, so two overlapping pieces
 * of work on the same id don't clear each other's mark.
 */
export interface ActiveCounter {
  /** Mark one more piece of work in progress for `id`. */
  enter(id: string): void;
  /** Mark one piece of work for `id` finished. */
  leave(id: string): void;
  has(id: string): boolean;
}

export const createActiveCounter = (): ActiveCounter => {
  const counts = new Map<string, number>();
  return {
    enter: (id) => { counts.set(id, (counts.get(id) ?? 0) + 1); },
    leave: (id) => {
      const next = (counts.get(id) ?? 0) - 1;
      if (next > 0) counts.set(id, next);
      else counts.delete(id);
    },
    has: (id) => counts.has(id),
  };
};
