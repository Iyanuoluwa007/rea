import type { Qcow2ClusterCounts } from "./formatMetadata/qcow2Metadata.js";
import { malformedInput } from "./parseFailure.js";
import {
  QCOW2_FORMAT,
  qcow2Reader,
  requireQcow2Range,
  type Qcow2Geometry,
  type Qcow2Source,
} from "./qcow2.js";

const OFFSET_MASK = 0x00ff_ffff_ffff_fe00n;
const COMPRESSED = 1n << 62n;
const READS_ZERO = 1n;
const WINDOW_BYTES = 64 * 1024;
const SECTOR_BYTES = 512;
const CHECKPOINT_TABLES = 64;

export type Qcow2Cluster =
  | { readonly kind: "unallocated" | "zero" }
  | { readonly kind: "stored"; readonly offset: number }
  | {
      readonly kind: "compressed";
      readonly offset: number;
      readonly length: number;
    };

const UNALLOCATED: Qcow2Cluster = { kind: "unallocated" };
const ZERO: Qcow2Cluster = { kind: "zero" };

class TableWindow {
  #start = 0;
  #bytes = qcow2Reader(Buffer.alloc(0));

  constructor(private readonly source: Qcow2Source) {}

  async load(at: number, tableEnd: number): Promise<number> {
    const end = this.#start + this.#bytes.bytes.length;
    if (at >= this.#start && at + 8 <= end) return (end - at) / 8;
    this.#bytes = qcow2Reader(
      await this.source.read(at, Math.min(WINDOW_BYTES, tableEnd - at)),
    );
    this.#start = at;
    return this.#bytes.bytes.length / 8;
  }

  entry(at: number): bigint {
    return this.#bytes.word(at - this.#start, 64);
  }
}

export class Qcow2ClusterMap {
  readonly clusterSize: number;
  readonly clusterCount: number;
  readonly clustersPerTable: number;
  readonly #l1: TableWindow;
  readonly #l2: TableWindow;

  constructor(
    private readonly geometry: Qcow2Geometry,
    source: Qcow2Source,
  ) {
    this.clusterSize = 2 ** geometry.clusterBits;
    this.clustersPerTable = this.clusterSize / 8;
    this.clusterCount = Math.ceil(geometry.diskSize / this.clusterSize);
    this.#l1 = new TableWindow(source);
    this.#l2 = new TableWindow(source);
  }

  async tableOffset(cluster: number): Promise<number | undefined> {
    const { fileSize, l1Offset } = this.geometry;
    const index = Math.floor(cluster / this.clustersPerTable);
    const entries = Math.ceil(this.clusterCount / this.clustersPerTable);
    const at = l1Offset + index * 8;
    await this.#l1.load(at, l1Offset + entries * 8);
    const offset = Number(this.#l1.entry(at) & OFFSET_MASK);
    if (offset === 0) return undefined;
    this.#requireAligned(offset, `L2 table ${String(index)}`);
    requireQcow2Range(
      fileSize,
      offset,
      this.clusterSize,
      `L2 table ${String(index)}`,
    );
    return offset;
  }

  async lookup(
    cluster: number,
    limit: number,
  ): Promise<readonly Qcow2Cluster[]> {
    const within = cluster % this.clustersPerTable;
    const wanted = Math.min(limit, this.clustersPerTable - within);
    const table = await this.tableOffset(cluster);
    if (table === undefined)
      return Array.from({ length: wanted }, () => UNALLOCATED);
    const at = table + within * 8;
    const loaded = await this.#l2.load(at, table + this.clusterSize);
    return Array.from({ length: Math.min(wanted, loaded) }, (_, index) => {
      const entry = this.#l2.entry(at + index * 8);
      return (entry & COMPRESSED) === 0n
        ? this.#standard(entry, cluster + index)
        : this.#compressed(entry, cluster + index);
    });
  }

  #standard(entry: bigint, cluster: number): Qcow2Cluster {
    if (this.geometry.version === 3 && (entry & READS_ZERO) !== 0n) return ZERO;
    const offset = Number(entry & OFFSET_MASK);
    if (offset === 0) return UNALLOCATED;
    this.#requireAligned(offset, `cluster ${String(cluster)}`);
    this.#requireStart(offset, cluster);
    return { kind: "stored", offset };
  }

  #compressed(entry: bigint, cluster: number): Qcow2Cluster {
    const offsetBits = BigInt(62 - (this.geometry.clusterBits - 8));
    const offset = Number(entry & ((1n << offsetBits) - 1n));
    const sectors = Number((entry & (COMPRESSED - 1n)) >> offsetBits) + 1;
    this.#requireStart(offset, cluster);
    const end = sectors * SECTOR_BYTES + offset - (offset % SECTOR_BYTES);
    return {
      kind: "compressed",
      offset,
      length: Math.min(end, this.geometry.fileSize) - offset,
    };
  }

  #requireStart(offset: number, cluster: number): void {
    requireQcow2Range(
      this.geometry.fileSize,
      offset,
      1,
      `cluster ${String(cluster)}`,
    );
  }

  #requireAligned(offset: number, field: string): void {
    if (offset % this.clusterSize !== 0)
      throw malformedInput(
        QCOW2_FORMAT,
        `qcow2 ${field} at offset ${String(offset)} is not aligned to a cluster`,
        { offset, field },
      );
  }
}

export const countQcow2Clusters = async (
  geometry: Qcow2Geometry,
  source: Qcow2Source,
  checkpoint: () => Promise<void>,
): Promise<{ counts: Qcow2ClusterCounts; cut: number }> => {
  const map = new Qcow2ClusterMap(geometry, source);
  const counts: Qcow2ClusterCounts = {
    total: map.clusterCount,
    stored: 0,
    compressed: 0,
    zero: 0,
    unallocated: 0,
  };
  let cut = 0;
  let tables = 0;
  for (let first = 0; first < map.clusterCount;) {
    const end = Math.min(map.clusterCount, first + map.clustersPerTable);
    if (tables % CHECKPOINT_TABLES === 0) await checkpoint();
    tables += 1;
    if ((await map.tableOffset(first)) === undefined)
      counts.unallocated += end - first;
    else
      for (let index = first; index < end;) {
        const clusters = await map.lookup(index, end - index);
        for (const cluster of clusters) {
          counts[cluster.kind] += 1;
          const left = geometry.diskSize - index * map.clusterSize;
          if (
            cluster.kind === "stored" &&
            cluster.offset + Math.min(map.clusterSize, left) > geometry.fileSize
          )
            cut += 1;
          index += 1;
        }
      }
    first = end;
  }
  return { counts, cut };
};
