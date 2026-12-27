import { malformedInput } from "./parseFailure.js";
import { QCOW2_FORMAT, type Qcow2Geometry } from "./qcow2.js";
import {
  DiskTableWindow,
  requireDiskRange,
  UNALLOCATED_BLOCK,
  unallocatedBlocks,
  ZERO_BLOCK,
  type CompressedDiskBlock,
  type VirtualDiskBlock,
  type VirtualDiskMap,
  type VirtualDiskSource,
} from "./virtualDisk.js";

const OFFSET_MASK = 0x00ff_ffff_ffff_fe00n;
const COMPRESSED = 1n << 62n;
const READS_ZERO = 1n;
const SECTOR_BYTES = 512;

export interface Qcow2CompressedCluster extends CompressedDiskBlock {
  readonly length: number;
}
type Cluster = VirtualDiskBlock<Qcow2CompressedCluster>;

export class Qcow2ClusterMap implements VirtualDiskMap<Qcow2CompressedCluster> {
  readonly blockSize: number;
  readonly diskSize: number;
  readonly fileSize: number;
  readonly #perTable: number;
  readonly #l1: DiskTableWindow;
  readonly #l2: DiskTableWindow;

  constructor(
    private readonly geometry: Qcow2Geometry,
    source: VirtualDiskSource,
  ) {
    this.blockSize = 2 ** geometry.clusterBits;
    this.diskSize = geometry.diskSize;
    this.fileSize = geometry.fileSize;
    this.#perTable = this.blockSize / 8;
    this.#l1 = new DiskTableWindow(source, 8, false, QCOW2_FORMAT);
    this.#l2 = new DiskTableWindow(source, 8, false, QCOW2_FORMAT);
  }

  async lookup(cluster: number, limit: number): Promise<readonly Cluster[]> {
    const within = cluster % this.#perTable;
    const wanted = Math.min(limit, this.#perTable - within);
    const table = await this.#tableOffset(cluster);
    if (table === undefined) return unallocatedBlocks(wanted);
    const at = table + within * 8;
    const loaded = await this.#l2.load(at, table + this.blockSize);
    return Array.from({ length: Math.min(wanted, loaded) }, (_, index) => {
      const entry = this.#l2.u64(at + index * 8);
      return (entry & COMPRESSED) === 0n
        ? this.#standard(entry, cluster + index)
        : this.#compressed(entry, cluster + index);
    });
  }

  async #tableOffset(cluster: number): Promise<number | undefined> {
    const { l1Offset } = this.geometry;
    const index = Math.floor(cluster / this.#perTable);
    const entries = Math.ceil(this.diskSize / this.blockSize / this.#perTable);
    const at = l1Offset + index * 8;
    await this.#l1.load(at, l1Offset + entries * 8);
    const offset = Number(this.#l1.u64(at) & OFFSET_MASK);
    if (offset === 0) return undefined;
    const field = `L2 table ${String(index)}`;
    this.#requireAligned(offset, field);
    requireDiskRange(
      QCOW2_FORMAT,
      this.fileSize,
      offset,
      this.blockSize,
      field,
    );
    return offset;
  }

  #standard(entry: bigint, cluster: number): Cluster {
    if (this.geometry.version === 3 && (entry & READS_ZERO) !== 0n)
      return ZERO_BLOCK;
    const offset = Number(entry & OFFSET_MASK);
    if (offset === 0) return UNALLOCATED_BLOCK;
    this.#requireAligned(offset, `cluster ${String(cluster)}`);
    this.#requireStart(offset, cluster);
    return { kind: "stored", offset };
  }

  #compressed(entry: bigint, cluster: number): Cluster {
    const offsetBits = BigInt(62 - (this.geometry.clusterBits - 8));
    const offset = Number(entry & ((1n << offsetBits) - 1n));
    const sectors = Number((entry & (COMPRESSED - 1n)) >> offsetBits) + 1;
    this.#requireStart(offset, cluster);
    const end = sectors * SECTOR_BYTES + offset - (offset % SECTOR_BYTES);
    return {
      kind: "compressed",
      offset,
      length: Math.min(end, this.fileSize) - offset,
    };
  }

  #requireStart(offset: number, cluster: number): void {
    requireDiskRange(
      QCOW2_FORMAT,
      this.fileSize,
      offset,
      1,
      `cluster ${String(cluster)}`,
    );
  }

  #requireAligned(offset: number, field: string): void {
    if (offset % this.blockSize !== 0)
      throw malformedInput(
        QCOW2_FORMAT,
        `qcow2 ${field} at offset ${String(offset)} is not aligned to a cluster`,
        { offset, field },
      );
  }
}
