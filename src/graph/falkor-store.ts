/**
 * FalkorDB GraphStore. Graph `night_shift`: `(:Service {name})-[:CALLS {count, errorRate, p95, updatedAt}]->(:Service)`.
 * Values always go in as query parameters. Transitive walks are variable-length Cypher patterns run by FalkorDB.
 */
import { FalkorDB, type Graph } from "falkordb";
import { MAX_DEPTH, type CallEdge, type GraphStore } from "./graph-store.js";

const GRAPH = "night_shift";

export function parseRedisUrl(url: string): { host: string; port: number } {
  const u = new URL(url);
  return { host: u.hostname || "localhost", port: Number(u.port || 6379) };
}

export class FalkorGraphStore implements GraphStore {
  readonly kind = "falkordb" as const;

  private constructor(
    private readonly db: FalkorDB,
    private readonly graph: Graph,
  ) {}

  static async connect(url: string, graphName = GRAPH, timeoutMs = 3000): Promise<FalkorGraphStore> {
    const { host, port } = parseRedisUrl(url);
    const db = await FalkorDB.connect({
      socket: { host, port, connectTimeout: timeoutMs, reconnectStrategy: false },
    });
    const graph = db.selectGraph(graphName);
    await graph.query("CREATE INDEX FOR (s:Service) ON (s.name)").catch(() => undefined); // already exists
    return new FalkorGraphStore(db, graph);
  }

  async replaceEdges(edges: CallEdge[]): Promise<void> {
    await this.graph.query("MATCH ()-[c:CALLS]->() DELETE c");
    if (edges.length === 0) return;
    await this.graph.query(
      `UNWIND $edges AS e
       MERGE (a:Service {name: e.caller})
       MERGE (b:Service {name: e.callee})
       CREATE (a)-[:CALLS {count: e.count, errorRate: e.errorRate, p95: e.p95, updatedAt: timestamp()}]->(b)`,
      { params: { edges: edges.map((e) => ({ ...e })) } },
    );
  }

  async edges(): Promise<CallEdge[]> {
    const r = await this.graph.roQuery<CallEdge>(
      `MATCH (a:Service)-[c:CALLS]->(b:Service)
       RETURN a.name AS caller, b.name AS callee, c.count AS count, c.errorRate AS errorRate, c.p95 AS p95
       ORDER BY caller, callee`,
    );
    return r.data ?? [];
  }

  async dependenciesOf(service: string, depth = MAX_DEPTH): Promise<string[]> {
    return this.names(
      `MATCH (s:Service {name: $s})-[:CALLS*1..${depthOf(depth)}]->(d:Service) WHERE d.name <> $s
       RETURN DISTINCT d.name AS name ORDER BY name`,
      service,
    );
  }

  async dependentsOf(service: string, depth = MAX_DEPTH): Promise<string[]> {
    return this.names(
      `MATCH (u:Service)-[:CALLS*1..${depthOf(depth)}]->(s:Service {name: $s}) WHERE u.name <> $s
       RETURN DISTINCT u.name AS name ORDER BY name`,
      service,
    );
  }

  private async names(cypher: string, s: string): Promise<string[]> {
    const r = await this.graph.roQuery<{ name: string }>(cypher, { params: { s } });
    return (r.data ?? []).map((x) => x.name);
  }

  async close(): Promise<void> {
    await this.db.close();
  }
}

/** Path length bounds cannot be parameters in Cypher, so the integer is validated before it is inlined. */
function depthOf(depth: number): number {
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_DEPTH) throw new Error(`bad depth ${depth}`);
  return depth;
}
