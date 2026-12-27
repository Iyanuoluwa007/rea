import { BinaryReader } from "./binaryContainer.js";
import type {
  Qcow2Metadata,
  Qcow2Snapshot,
} from "./formatMetadata/qcow2Metadata.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "./parseFailure.js";

export const QCOW2_FORMAT = "qcow2";
const MAGIC = 0x514649fb;
const V2_HEADER_BYTES = 72;
const V3_HEADER_BYTES = 104;
const MIN_CLUSTER_BITS = 9;
const MAX_CLUSTER_BITS = 21;
const MAX_BACKING_NAME_BYTES = 1023;
const DIRTY = 1n;
const CORRUPT = 2n;
const EXTERNAL_DATA = 4n;
const COMPRESSION_TYPE = 8n;
const EXTENDED_L2 = 16n;
const KNOWN_FEATURES =
  DIRTY | CORRUPT | EXTERNAL_DATA | COMPRESSION_TYPE | EXTENDED_L2;
const BACKING_FORMAT_EXTENSION = 0xe2792aca;
const DATA_FILE_EXTENSION = 0x44415441;
const SNAPSHOT_HEADER_BYTES = 40;
const LISTED_SNAPSHOTS = 256;
const ENCRYPTION: ReadonlyMap<number, Qcow2Metadata["encryption"]> = new Map([
  [0, "none"],
  [1, "aes"],
  [2, "luks"],
]);
const COMPRESSION: ReadonlyMap<number, Qcow2Metadata["compression"]> = new Map([
  [0, "zlib"],
  [1, "zstd"],
]);

export interface Qcow2Source {
  readonly read: (offset: number, length: number) => Promise<Buffer>;
}

export interface Qcow2Geometry {
  readonly version: 2 | 3;
  readonly clusterBits: number;
  readonly diskSize: number;
  readonly l1Offset: number;
  readonly fileSize: number;
}

export interface Qcow2Header {
  readonly geometry: Qcow2Geometry;
  readonly metadata: Omit<Qcow2Metadata, "clusters">;
  readonly unavailable: string | undefined;
  readonly limitations: readonly string[];
}

export const qcow2Reader = (bytes: Buffer): BinaryReader =>
  new BinaryReader(bytes, false, QCOW2_FORMAT);

export const hasQcow2Magic = (prefix: Buffer): boolean =>
  prefix.length >= 4 && qcow2Reader(prefix).u32(0) === MAGIC;

export const requireQcow2Range = (
  fileSize: number,
  offset: number,
  length: number,
  field: string,
): void => {
  if (offset + length <= fileSize) return;
  throw truncatedInput(
    QCOW2_FORMAT,
    `qcow2 ${field} needs ${String(length)} bytes at offset ${String(offset)}, but the file has ${String(fileSize)}`,
    {
      offset,
      field,
      extent: {
        availableBytes: Math.max(0, fileSize - offset),
        requiredBytes: length,
      },
    },
  );
};

const safeNumber = (value: bigint, field: string, offset: number): number => {
  if (value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  throw malformedInput(QCOW2_FORMAT, `qcow2 ${field} is too large`, {
    offset,
    field,
  });
};

const readExtensions = (
  header: Buffer,
  start: number,
): ReadonlyMap<number, string> => {
  const reader = qcow2Reader(header);
  const found = new Map<number, string>();
  for (let at = start; at + 8 <= header.length;) {
    const type = reader.u32(at);
    const length = reader.u32(at + 4);
    if (type === 0 || at + 8 + length > header.length) break;
    if (type === BACKING_FORMAT_EXTENSION || type === DATA_FILE_EXTENSION)
      found.set(type, header.toString("utf8", at + 8, at + 8 + length));
    at += 8 + Math.ceil(length / 8) * 8;
  }
  return found;
};

const readSnapshots = async (
  start: number,
  count: number,
  fileSize: number,
  { read }: Qcow2Source,
): Promise<readonly Qcow2Snapshot[]> => {
  const snapshots: Qcow2Snapshot[] = [];
  let at = start;
  for (let index = 0; index < Math.min(count, LISTED_SNAPSHOTS); index += 1) {
    requireQcow2Range(fileSize, at, SNAPSHOT_HEADER_BYTES, "snapshot table");
    const entry = qcow2Reader(await read(at, SNAPSHOT_HEADER_BYTES));
    const idBytes = entry.u16(12);
    const nameBytes = entry.u16(14);
    const names = at + SNAPSHOT_HEADER_BYTES + entry.u32(36);
    requireQcow2Range(fileSize, names, idBytes + nameBytes, "snapshot name");
    const text = await read(names, idBytes + nameBytes);
    snapshots.push({
      id: text.toString("utf8", 0, idBytes),
      name: text.toString("utf8", idBytes),
      created_utc: new Date(entry.u32(16) * 1000)
        .toISOString()
        .replace(/\.\d+Z$/u, "Z"),
      vm_state_bytes: entry.u32(32),
    });
    const end = names + idBytes + nameBytes;
    at += Math.ceil((end - at) / 8) * 8;
  }
  return snapshots;
};

const unavailableReason = (
  metadata: Omit<Qcow2Metadata, "clusters">,
  features: bigint,
): string | undefined => {
  if ((features & ~KNOWN_FEATURES) !== 0n)
    return "the image needs a feature REA does not know";
  if (metadata.encryption !== "none") return "the disk is encrypted";
  if (metadata.external_data_file !== null)
    return "the image keeps its data in a separate file";
  if (metadata.backing_file !== null)
    return "the image stores only the clusters that differ from its backing file";
  if (metadata.extended_l2)
    return "the image uses extended L2 entries, which REA does not read";
  if (metadata.compression === "unknown")
    return "the image uses an unknown compression type";
  return undefined;
};

export const parseQcow2Header = async (
  fileSize: number,
  source: Qcow2Source,
): Promise<Qcow2Header> => {
  requireQcow2Range(fileSize, 0, V2_HEADER_BYTES, "header");
  const start = qcow2Reader(await source.read(0, V2_HEADER_BYTES));
  if (start.u32(0) !== MAGIC)
    throw malformedInput(QCOW2_FORMAT, "qcow2 file has no QFI magic", {
      offset: 0,
      field: "magic",
    });
  const version = start.u32(4);
  if (version !== 2 && version !== 3)
    throw unsupportedInput(
      QCOW2_FORMAT,
      `QCOW version ${String(version)} is not supported`,
      { offset: 4, field: "version" },
    );
  const clusterBits = start.u32(20);
  if (clusterBits < MIN_CLUSTER_BITS || clusterBits > MAX_CLUSTER_BITS)
    throw malformedInput(
      QCOW2_FORMAT,
      `qcow2 cluster size exponent ${String(clusterBits)} is not between ${String(MIN_CLUSTER_BITS)} and ${String(MAX_CLUSTER_BITS)}`,
      { offset: 20, field: "cluster_bits" },
    );
  const clusterSize = 2 ** clusterBits;
  if (version === 3) requireQcow2Range(fileSize, 0, V3_HEADER_BYTES, "header");
  const headerCluster = await source.read(0, Math.min(fileSize, clusterSize));
  const reader = qcow2Reader(headerCluster);
  const headerBytes = version === 2 ? V2_HEADER_BYTES : reader.u32(100);
  if (
    version === 3 &&
    (headerBytes < V3_HEADER_BYTES || headerBytes > headerCluster.length)
  )
    throw malformedInput(
      QCOW2_FORMAT,
      `qcow2 header length ${String(headerBytes)} is not valid`,
      { offset: 100, field: "header_length" },
    );
  const features = version === 2 ? 0n : reader.word(72, 64);
  const diskSize = safeNumber(reader.word(24, 64), "disk size", 24);
  const l1Offset = safeNumber(reader.word(40, 64), "L1 table offset", 40);
  const l1Entries = reader.u32(36);
  const extendedL2 = (features & EXTENDED_L2) !== 0n;
  const neededL1 = Math.ceil(
    diskSize / (clusterSize * (clusterSize / (extendedL2 ? 16 : 8))),
  );
  if (l1Entries < neededL1)
    throw malformedInput(
      QCOW2_FORMAT,
      `qcow2 L1 table has ${String(l1Entries)} entries, but the disk needs ${String(neededL1)}`,
      { offset: 36, field: "l1_size" },
    );
  requireQcow2Range(fileSize, l1Offset, neededL1 * 8, "L1 table");

  const extensions = readExtensions(headerCluster, headerBytes);
  const backingOffset = safeNumber(reader.word(8, 64), "backing name", 8);
  const backingBytes = reader.u32(16);
  if (backingOffset !== 0) {
    if (backingBytes > MAX_BACKING_NAME_BYTES)
      throw malformedInput(
        QCOW2_FORMAT,
        `qcow2 backing file name of ${String(backingBytes)} bytes is longer than ${String(MAX_BACKING_NAME_BYTES)}`,
        { offset: 16, field: "backing_file_size" },
      );
    requireQcow2Range(fileSize, backingOffset, backingBytes, "backing name");
  }
  const snapshotCount = reader.u32(60);
  const compressionType =
    (features & COMPRESSION_TYPE) !== 0n && headerBytes > V3_HEADER_BYTES
      ? reader.u8(V3_HEADER_BYTES)
      : 0;
  const metadata: Omit<Qcow2Metadata, "clusters"> = {
    kind: "qcow2",
    version,
    file_size: fileSize,
    disk_size: diskSize,
    cluster_size: clusterSize,
    compression: COMPRESSION.get(compressionType) ?? "unknown",
    encryption: ENCRYPTION.get(reader.u32(32)) ?? "unknown",
    incompatible_features: `0x${features.toString(16).padStart(16, "0")}`,
    dirty: (features & DIRTY) !== 0n,
    corrupt: (features & CORRUPT) !== 0n,
    extended_l2: extendedL2,
    backing_file:
      backingOffset === 0
        ? null
        : {
            name: (await source.read(backingOffset, backingBytes)).toString(),
            format: extensions.get(BACKING_FORMAT_EXTENSION) ?? null,
          },
    external_data_file:
      (features & EXTERNAL_DATA) === 0n
        ? null
        : { name: extensions.get(DATA_FILE_EXTENSION) ?? null },
    snapshot_count: snapshotCount,
    snapshots: [
      ...(await readSnapshots(
        safeNumber(reader.word(64, 64), "snapshot table offset", 64),
        snapshotCount,
        fileSize,
        source,
      )),
    ],
  };
  const unavailable = unavailableReason(metadata, features);
  const limitations: string[] = [];
  if (metadata.corrupt)
    limitations.push(
      "The image is marked corrupt by the program that wrote it.",
    );
  if (unavailable !== undefined)
    limitations.push(`The disk contents are not read: ${unavailable}.`);
  if (snapshotCount > 0)
    limitations.push(
      `${String(snapshotCount)} internal snapshot(s) are not extracted; only the current disk is.`,
    );
  if (snapshotCount > LISTED_SNAPSHOTS)
    limitations.push(
      `Only the first ${String(LISTED_SNAPSHOTS)} snapshots are listed.`,
    );
  return {
    geometry: { version, clusterBits, diskSize, l1Offset, fileSize },
    metadata,
    unavailable,
    limitations,
  };
};
