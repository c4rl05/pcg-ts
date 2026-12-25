import type { GeometryItem } from "../graph/data.js";

/**
 * Key by the immutable input revision, never by its Geometry alone. A
 * caller can wrap the same geometry in a new item after editing it.
 * Remember only one variant per item and admit it on its second use.
 * A weak map cannot report collected bytes, so conservatively start a
 * new generation when cumulative admissions reach the payload budget.
 */
export class GeometryMemo<T> {
  private entries = new WeakMap<GeometryItem, { variant: string; value?: T }>();
  private used = 0;

  private readonly budget: number;

  constructor(budget: number) {
    this.budget = budget;
  }

  get(item: GeometryItem, variant = ""): T | undefined {
    const entry = this.entries.get(item);
    return entry?.variant === variant ? entry.value : undefined;
  }

  remember(item: GeometryItem, bytes: number, prepare: () => T, variant = ""): void {
    if (bytes > this.budget) return;
    const entry = this.entries.get(item);
    if (entry?.variant !== variant) {
      this.entries.set(item, { variant });
      return;
    }
    if (entry.value !== undefined) return;
    if (this.used + bytes > this.budget) {
      this.entries = new WeakMap();
      this.used = 0;
    }
    this.entries.set(item, { variant, value: prepare() });
    this.used += bytes;
  }
}
