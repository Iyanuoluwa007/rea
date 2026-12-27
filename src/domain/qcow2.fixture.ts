import { deflateRawSync, zstdCompressSync } from "node:zlib";

export const QCOW2_FIXTURE_CLUSTER = 4096;

export type Qcow2FixtureCluster =
  | { readonly stored: Buffer }
  | { readonly packed: Buffer }
  | { readonly entry: bigint }
  | "zero"
  | "unallocated";

export interface Qcow2Fixture {
  readonly clusters: readonly Qcow2FixtureCluster[];
  readonly diskSize?: number;
  readonly version?: number;
  readonly features?: bigint;
  readonly encryption?: number;
  readonly compression?: number;
  readonly backing?: { readonly name: string; readonly format: string };
  readonly dataFile?: string;
  readonly snapshots?: readonly {
    readonly id: string;
    readonly name: string;
  }[];
}

const extension = (type: number, text: string): Buffer => {
  const bytes = Buffer.from(text);
  const block = Buffer.alloc(8 + Math.ceil(bytes.length / 8) * 8);
  block.writeUInt32BE(type, 0);
  block.writeUInt32BE(bytes.length, 4);
  bytes.copy(block, 8);
  return block;
};

const snapshotTable = (
  snapshots: readonly { readonly id: string; readonly name: string }[],
): Buffer =>
  Buffer.concat(
    snapshots.map(({ id, name }) => {
      const text = Buffer.from(id + name);
      const entry = Buffer.alloc(Math.ceil((40 + 16 + text.length) / 8) * 8);
      entry.writeUInt16BE(Buffer.byteLength(id), 12);
      entry.writeUInt16BE(Buffer.byteLength(name), 14);
      entry.writeUInt32BE(86_400, 16);
      entry.writeUInt32BE(5, 32);
      entry.writeUInt32BE(16, 36);
      text.copy(entry, 56);
      return entry;
    }),
  );

export const qcow2Image = ({
  clusters,
  diskSize = clusters.length * QCOW2_FIXTURE_CLUSTER,
  version = 3,
  features = 0n,
  encryption = 0,
  compression = 0,
  backing,
  dataFile,
  snapshots = [],
}: Qcow2Fixture): Buffer => {
  const size = QCOW2_FIXTURE_CLUSTER;
  const header = Buffer.alloc(size);
  header.write("QFI\u00fb", 0, "latin1");
  header.writeUInt32BE(version, 4);
  header.writeUInt32BE(12, 20);
  header.writeBigUInt64BE(BigInt(diskSize), 24);
  header.writeUInt32BE(encryption, 32);
  header.writeUInt32BE(1, 36);
  header.writeBigUInt64BE(BigInt(size), 40);
  header.writeUInt32BE(snapshots.length, 60);
  header.writeBigUInt64BE(BigInt(size * 3), 64);
  if (version === 3) {
    header.writeBigUInt64BE(features | (compression === 0 ? 0n : 8n), 72);
    header.writeUInt32BE(4, 96);
    header.writeUInt32BE(112, 100);
    header[104] = compression;
  }
  let at = version === 3 ? 112 : 72;
  if (backing !== undefined) {
    at += extension(0xe2792aca, backing.format).copy(header, at);
    header.write(backing.name, 2048);
    header.writeBigUInt64BE(2048n, 8);
    header.writeUInt32BE(Buffer.byteLength(backing.name), 16);
  }
  if (dataFile !== undefined) extension(0x44415441, dataFile).copy(header, at);

  const l1 = Buffer.alloc(size);
  l1.writeBigUInt64BE(BigInt(size * 2) | (1n << 63n), 0);
  const l2 = Buffer.alloc(size);
  const table = Buffer.alloc(size);
  snapshotTable(snapshots).copy(table);
  const parts: Buffer[] = [header, l1, l2, table];
  let end = size * 4;
  const append = (bytes: Buffer): number => {
    const start = end;
    parts.push(bytes);
    end += bytes.length;
    return start;
  };
  const align = (): void => {
    if (end % size !== 0) append(Buffer.alloc(size - (end % size)));
  };
  for (const [index, cluster] of clusters.entries()) {
    let entry = 0n;
    if (cluster === "zero") entry = 1n;
    else if (cluster === "unallocated") entry = 0n;
    else if ("entry" in cluster) entry = cluster.entry;
    else if ("stored" in cluster) {
      align();
      entry = BigInt(append(cluster.stored)) | (1n << 63n);
    } else {
      const packed =
        compression === 1
          ? zstdCompressSync(cluster.packed)
          : deflateRawSync(cluster.packed);
      const start = append(packed);
      const sectors =
        Math.floor((start + packed.length - 1) / 512) - Math.floor(start / 512);
      entry = BigInt(start) | (BigInt(sectors) << 58n) | (1n << 62n);
    }
    l2.writeBigUInt64BE(entry, index * 8);
  }
  align();
  return Buffer.concat(parts);
};
