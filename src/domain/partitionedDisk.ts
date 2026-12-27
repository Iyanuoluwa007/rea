import { byteToHex } from "../kernel/byteToHex.js";
import type {
  DiskPartitionMetadata,
  PartitionedDiskMetadata,
} from "./formatMetadata/partitionedDiskMetadata.js";
import {
  gptTypeName,
  readGptCopy,
  type DiskSource,
  type GptCopy,
  type GptEntry,
} from "./gptTable.js";
import {
  isExtended,
  MBR_BYTES,
  mbrTypeName,
  PARTITIONED_DISK_FORMAT,
  PROTECTIVE_TYPE,
  readMbrEntries,
  type MbrEntry,
} from "./mbrTable.js";
import { decodeLimit, malformedInput } from "./parseFailure.js";

export const LOGICAL_PARTITION_LIMIT = "partitioned disk logical partitions";
const LOGICAL_PARTITIONS = 1024;

export interface DiskPartition {
  readonly path: string;
  readonly offset: number;
  readonly length: number;
  readonly unavailable: string | undefined;
  readonly metadata: DiskPartitionMetadata;
}

export interface DiskLayout {
  readonly partitions: readonly DiskPartition[];
  readonly metadata: PartitionedDiskMetadata;
  readonly limitations: readonly string[];
}

interface ByteRange {
  readonly offset: number;
  readonly length: number;
}

const placed = (
  metadata: DiskPartitionMetadata,
  sectorSize: number,
  fileSize: number,
): DiskPartition => {
  const offset = metadata.first_sector * sectorSize;
  const length = metadata.sector_count * sectorSize;
  return {
    path: `partition-${String(metadata.number)}.img`,
    offset,
    length,
    unavailable:
      offset + length <= fileSize
        ? undefined
        : `the partition ends at byte ${String(offset + length)}, past the end of the ${String(fileSize)}-byte file`,
    metadata,
  };
};

const mbrMetadata = (
  entry: MbrEntry,
  number: number,
  role: "primary" | "logical",
  first: number,
): DiskPartitionMetadata => ({
  kind: "disk-partition",
  number,
  role,
  type: `0x${byteToHex(entry.type)}`,
  type_name: mbrTypeName(entry.type),
  first_sector: first,
  sector_count: entry.count,
  active: entry.active,
  name: null,
  unique_id: null,
  attributes: null,
});

const readLogical = async (
  extended: MbrEntry,
  firstNumber: number,
  fileSize: number,
  { read }: DiskSource,
  limitations: string[],
): Promise<readonly DiskPartitionMetadata[]> => {
  const found: DiskPartitionMetadata[] = [];
  const visited = new Set<number>();
  const incomplete = (sector: number, reason: string): void => {
    limitations.push(
      `The logical partition list stops at sector ${String(sector)}: ${reason}.`,
    );
  };
  for (let sector: number | undefined = extended.first; sector !== undefined;) {
    if (visited.has(sector)) {
      incomplete(sector, "it repeats");
      break;
    }
    if (visited.size === LOGICAL_PARTITIONS)
      throw decodeLimit(
        PARTITIONED_DISK_FORMAT,
        `Disk has more than ${String(LOGICAL_PARTITIONS)} logical partition records`,
        {
          name: LOGICAL_PARTITION_LIMIT,
          maximum: LOGICAL_PARTITIONS,
          required: LOGICAL_PARTITIONS + 1,
        },
        { offset: sector * 512, field: "extended partition" },
      );
    visited.add(sector);
    const offset = sector * 512;
    if (offset + MBR_BYTES > fileSize) {
      incomplete(sector, "it is outside the file");
      break;
    }
    const entries = readMbrEntries(await read(offset, MBR_BYTES));
    if (entries === undefined) {
      incomplete(sector, "it holds no partition record");
      break;
    }
    for (const entry of entries.filter((item) => !isExtended(item)))
      found.push(
        mbrMetadata(
          entry,
          firstNumber + found.length,
          "logical",
          sector + entry.first,
        ),
      );
    const next = entries.find(isExtended);
    sector = next === undefined ? undefined : extended.first + next.first;
  }
  return found;
};

const unpartitionedRanges = (
  used: readonly ByteRange[],
  fileSize: number,
): ByteRange[] => {
  const gaps: ByteRange[] = [];
  let end = 0;
  for (const { offset, length } of [...used].sort(
    (left, right) => left.offset - right.offset,
  )) {
    const start = Math.min(offset, fileSize);
    if (start > end) gaps.push({ offset: end, length: start - end });
    end = Math.max(end, Math.min(fileSize, offset + length));
  }
  if (end < fileSize) gaps.push({ offset: end, length: fileSize - end });
  return gaps;
};

const overlapLimitation = (partitions: readonly DiskPartition[]): string[] => {
  const sorted = [...partitions].sort(
    (left, right) => left.offset - right.offset,
  );
  let end = 0;
  for (const { offset, length } of sorted) {
    if (offset < end) return ["Some partitions overlap."];
    end = Math.max(end, offset + length);
  }
  return [];
};

const readGpt = async (
  fileSize: number,
  source: DiskSource,
): Promise<{ primary: GptCopy; backup: GptCopy } | undefined> => {
  const damaged: { primary: GptCopy; backup: GptCopy }[] = [];
  for (const sectorSize of [512, 4096] as const) {
    const primary = await readGptCopy(fileSize, 1, sectorSize, source);
    const backup = await readGptCopy(
      fileSize,
      Math.floor(fileSize / sectorSize) - 1,
      sectorSize,
      source,
    );
    if (primary.state === "valid" || backup.state === "valid")
      return { primary, backup };
    if (primary.state === "damaged" || backup.state === "damaged")
      damaged.push({ primary, backup });
  }
  return damaged[0];
};

const gptMetadata = (entry: GptEntry): DiskPartitionMetadata | undefined => {
  const count = entry.last - entry.first + 1n;
  if (count <= 0n || entry.last * 4096n > BigInt(Number.MAX_SAFE_INTEGER))
    return undefined;
  return {
    kind: "disk-partition",
    number: entry.slot + 1,
    role: "gpt",
    type: entry.type,
    type_name: gptTypeName(entry.type),
    first_sector: Number(entry.first),
    sector_count: Number(count),
    active: null,
    name: entry.name,
    unique_id: entry.uniqueId,
    attributes: entry.attributes,
  };
};

const layoutOf = (
  partitions: readonly DiskPartition[],
  extended: ByteRange[],
  facts: Pick<
    PartitionedDiskMetadata,
    "scheme" | "sector_size" | "file_size" | "disk_signature" | "gpt"
  >,
  limitations: readonly string[],
): DiskLayout => ({
  partitions,
  limitations: [
    ...limitations,
    ...partitions.flatMap(({ path, unavailable }) =>
      unavailable === undefined ? [] : [`${path}: ${unavailable}.`],
    ),
    ...overlapLimitation(partitions),
  ],
  metadata: {
    kind: "partitioned-disk",
    ...facts,
    partition_count: partitions.length,
    extended_partitions: extended,
    unpartitioned: unpartitionedRanges(partitions, facts.file_size),
  },
});

const gptLayout = (
  fileSize: number,
  signature: string,
  hybrid: boolean,
  { primary, backup }: { primary: GptCopy; backup: GptCopy },
): DiskLayout | undefined => {
  const chosen = primary.state === "valid" ? primary : backup;
  if (chosen.state !== "valid") return undefined;
  const limitations: string[] = [];
  if (chosen === backup)
    limitations.push(
      `The primary GPT header is ${primary.state}, so the backup at the end of the disk was used.`,
    );
  if (!chosen.entriesMatch)
    limitations.push("The GPT entry array does not match its checksum.");
  const partitions: DiskPartition[] = [];
  for (const entry of chosen.entries!) {
    const metadata = gptMetadata(entry);
    if (metadata === undefined)
      limitations.push(
        `GPT entry ${String(entry.slot + 1)} has an invalid sector range and is not listed.`,
      );
    else partitions.push(placed(metadata, chosen.sectorSize, fileSize));
  }
  return layoutOf(
    partitions,
    [],
    {
      scheme: "gpt",
      sector_size: chosen.sectorSize,
      file_size: fileSize,
      disk_signature: signature,
      gpt: {
        disk_id: chosen.diskId!,
        header_source: chosen === primary ? "primary" : "backup",
        primary: primary.state,
        backup: backup.state,
        entries_checksum_matches: chosen.entriesMatch!,
        entry_count: chosen.entryCount!,
        hybrid_mbr: hybrid,
      },
    },
    limitations,
  );
};

export const parsePartitionedDisk = async (
  fileSize: number,
  source: DiskSource,
): Promise<DiskLayout> => {
  const sector =
    fileSize < MBR_BYTES ? Buffer.alloc(0) : await source.read(0, MBR_BYTES);
  const entries = readMbrEntries(sector);
  if (entries === undefined || entries.length === 0)
    throw malformedInput(
      PARTITIONED_DISK_FORMAT,
      "Disk has no partition table in its first sector",
      { offset: 0, field: "partition table" },
    );
  const signature = Buffer.from(sector.subarray(440, 444))
    .swap32()
    .toString("hex");
  const limitations: string[] = [];
  const protective = entries.some(({ type }) => type === PROTECTIVE_TYPE);
  if (protective) {
    const copies = await readGpt(fileSize, source);
    const layout =
      copies === undefined
        ? undefined
        : gptLayout(fileSize, signature, entries.length > 1, copies);
    if (layout !== undefined) return layout;
    limitations.push(
      "The disk declares a GPT, but neither of its headers is valid. Only the MBR entries are listed.",
    );
  }
  const metadata = entries
    .filter((entry) => !isExtended(entry))
    .map((entry) => mbrMetadata(entry, entry.slot + 1, "primary", entry.first));
  const extended = entries.filter(isExtended);
  for (const entry of extended)
    metadata.push(
      ...(await readLogical(
        entry,
        5 + metadata.filter(({ role }) => role === "logical").length,
        fileSize,
        source,
        limitations,
      )),
    );
  return layoutOf(
    metadata.map((entry) => placed(entry, 512, fileSize)),
    extended.map(({ first, count }) => ({
      offset: first * 512,
      length: count * 512,
    })),
    {
      scheme: "mbr",
      sector_size: 512,
      file_size: fileSize,
      disk_signature: signature,
      gpt: null,
    },
    limitations,
  );
};
