/** In-memory GraphStore: the fallback when FalkorDB is unreachable. Same answers, no persistence. */
import { MAX_DEPTH, type CallEdge, type GraphStore } from "./graph-store.js";

/** Breadth-first walk over `next`, excluding the start node. */
export function walk(start: string, next: (n: string) => string[], depth: number): string[] {
  const seen = new Set([start]);
  let frontier = [start];
  for (let d = 0; d < depth && frontier.length > 0; d++) {
    const nextFrontier: string[] = [];
    for (const n of frontier) {
      for (const m of next(n)) {
        if (seen.has(m)) continue;
        seen.add(m);
        nextFrontier.push(m);
      }
    }
    frontier = nextFrontier;
  }
  seen.delete(start);
  return [...seen].sort((a, b) => a.localeCompare(b));
}

export class MemoryGraphStore implements GraphStore {
  readonly kind = "memory" as const;
  private current: CallEdge[] = [];

  async replaceEdges(edges: CallEdge[]): Promise<void> {
    this.current = edges.map((e) => ({ ...e }));
  }

  async edges(): Promise<CallEdge[]> {
    return this.current.map((e) => ({ ...e }));
  }

  async dependenciesOf(service: string, depth = MAX_DEPTH): Promise<string[]> {
    return walk(service, (n) => this.current.filter((e) => e.caller === n).map((e) => e.callee), depth);
  }

  async dependentsOf(service: string, depth = MAX_DEPTH): Promise<string[]> {
    return walk(service, (n) => this.current.filter((e) => e.callee === n).map((e) => e.caller), depth);
  }

  async close(): Promise<void> {}
}
