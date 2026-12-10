/**
 * Lightweight fixed-width time-bucket spatial index for fast viewport queries
 * and overlap lookups across large scores (up to 500,000+ notes) without GPU readbacks.
 */

export interface SpatialItem {
  id: number;
  startSec: number;
  endSec: number;
  log2Freq: number;
}

export class NoteSpatialIndex {
  private readonly bucketSec: number;
  private buckets = new Map<number, SpatialItem[]>();
  private items = new Map<number, SpatialItem>();

  constructor(bucketSec = 2.0) {
    this.bucketSec = Math.max(0.05, bucketSec);
  }

  clear(): void {
    this.buckets.clear();
    this.items.clear();
  }

  rebuild(list: Iterable<SpatialItem>): void {
    this.clear();
    for (const item of list) this.upsert(item);
  }

  upsert(item: SpatialItem): void {
    if (this.items.has(item.id)) this.remove(item.id);
    if (!Number.isFinite(item.startSec) || !Number.isFinite(item.endSec)) return;
    const b0 = Math.floor(item.startSec / this.bucketSec);
    const b1 = Math.floor(Math.max(item.startSec, item.endSec) / this.bucketSec);
    const spanCap = Math.min(b1, b0 + 512);
    this.items.set(item.id, item);
    for (let b = b0; b <= spanCap; b++) {
      let arr = this.buckets.get(b);
      if (!arr) { arr = []; this.buckets.set(b, arr); }
      arr.push(item);
    }
  }

  remove(id: number): void {
    const prev = this.items.get(id);
    if (!prev) return;
    this.items.delete(id);
    const b0 = Math.floor(prev.startSec / this.bucketSec);
    const b1 = Math.min(Math.floor(Math.max(prev.startSec, prev.endSec) / this.bucketSec), b0 + 512);
    for (let b = b0; b <= b1; b++) {
      const arr = this.buckets.get(b);
      if (!arr) continue;
      const idx = arr.findIndex((x) => x.id === id);
      if (idx >= 0) arr.splice(idx, 1);
      if (arr.length === 0) this.buckets.delete(b);
    }
  }

  queryRange(minSec: number, maxSec: number, minLog2 = -Infinity, maxLog2 = Infinity): SpatialItem[] {
    const b0 = Math.floor(minSec / this.bucketSec);
    const b1 = Math.floor(maxSec / this.bucketSec);
    const seen = new Set<number>();
    const out: SpatialItem[] = [];
    for (let b = b0; b <= b1; b++) {
      const arr = this.buckets.get(b);
      if (!arr) continue;
      for (const it of arr) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        if (it.endSec >= minSec && it.startSec <= maxSec && it.log2Freq >= minLog2 && it.log2Freq <= maxLog2) {
          out.push(it);
        }
      }
    }
    return out;
  }

  get size(): number {
    return this.items.size;
  }
}
