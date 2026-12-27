import { crc32 } from "node:zlib";

import { BinaryReader } from "./binaryContainer.js";
import { PARTITIONED_DISK_FORMAT } from "./mbrTable.js";
import { decodeLimit } from "./parseFailure.js";

export const GPT_ENTRIES_LIMIT = "partitioned disk GPT entry array";
const GPT_ENTRIES_BYTES = 1024 * 1024;
const HEADER_BYTES = 92;
const MIN_ENTRY_BYTES = 128;
const SIGNATURE = "EFI PART";
const NAME_OFFSET = 56;
const NAME_BYTES = 72;

export interface DiskSource {
  readonly read: (offset: number, length: number) => Promise<Buffer>;
}

export interface GptEntry {
  readonly slot: number;
  readonly type: string;
  readonly uniqueId: string;
  readonly first: bigint;
  readonly last: bigint;
  readonly attributes: string;
  readonly name: string;
}

export interface GptCopy {
  readonly state: "valid" | "damaged" | "missing";
  readonly sectorSize: 512 | 4096;
  readonly diskId?: string;
  readonly entryCount?: number;
  readonly entriesMatch?: boolean;
  readonly entries?: readonly GptEntry[];
}

const guidText = (bytes: Buffer): string => {
  const swapped = Buffer.from(bytes);
  swapped.subarray(0, 4).swap32();
  swapped.subarray(4, 8).swap16();
  return swapped
    .toString("hex")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, "$1-$2-$3-$4-$5");
};

const nameText = (bytes: Buffer): string =>
  Buffer.from(bytes.toString("utf16le").split("\0", 1)[0]!).toString();

const parseEntries = (
  table: Buffer,
  count: number,
  width: number,
): readonly GptEntry[] => {
  const reader = new BinaryReader(table, true, PARTITIONED_DISK_FORMAT);
  const entries: GptEntry[] = [];
  for (let slot = 0; slot < count; slot += 1) {
    const at = slot * width;
    const type = reader.range(at, 16, "GPT partition type");
    if (type.every((byte) => byte === 0)) continue;
    entries.push({
      slot,
      type: guidText(type),
      uniqueId: guidText(reader.range(at + 16, 16, "GPT partition GUID")),
      first: reader.word(at + 32, 64),
      last: reader.word(at + 40, 64),
      attributes: `0x${reader
        .word(at + 48, 64)
        .toString(16)
        .padStart(16, "0")}`,
      name: nameText(
        reader.range(at + NAME_OFFSET, NAME_BYTES, "GPT partition name"),
      ),
    });
  }
  return entries;
};

export const readGptCopy = async (
  fileSize: number,
  sector: number,
  sectorSize: 512 | 4096,
  { read }: DiskSource,
): Promise<GptCopy> => {
  const offset = sector * sectorSize;
  if (sector < 1 || offset + sectorSize > fileSize)
    return { state: "missing", sectorSize };
  const bytes = await read(offset, sectorSize);
  if (bytes.toString("latin1", 0, 8) !== SIGNATURE)
    return { state: "missing", sectorSize };
  const header = new BinaryReader(bytes, true, PARTITIONED_DISK_FORMAT);
  const size = header.u32(12);
  const damaged: GptCopy = { state: "damaged", sectorSize };
  if (size < HEADER_BYTES || size > sectorSize) return damaged;
  const checked = Buffer.from(bytes.subarray(0, size));
  checked.fill(0, 16, 20);
  if (
    crc32(checked) !== header.u32(16) ||
    header.word(24, 64) !== BigInt(sector)
  )
    return damaged;
  const count = header.u32(80);
  const width = header.u32(84);
  if (width < MIN_ENTRY_BYTES || width % 8 !== 0) return damaged;
  const length = count * width;
  const start = header.word(72, 64) * BigInt(sectorSize);
  if (start + BigInt(length) > BigInt(fileSize)) return damaged;
  if (length > GPT_ENTRIES_BYTES)
    throw decodeLimit(
      PARTITIONED_DISK_FORMAT,
      `GPT entry array holds ${String(length)} bytes, more than ${String(GPT_ENTRIES_BYTES)}`,
      {
        name: GPT_ENTRIES_LIMIT,
        maximum: GPT_ENTRIES_BYTES,
        required: length,
      },
      { offset: Number(start), field: "GPT entries" },
    );
  const table = await read(Number(start), length);
  return {
    state: "valid",
    sectorSize,
    diskId: guidText(header.range(56, 16, "GPT disk GUID")),
    entryCount: count,
    entriesMatch: crc32(table) === header.u32(88),
    entries: parseEntries(table, count, width),
  };
};

const GPT_TYPE_NAMES: ReadonlyMap<string, string> = new Map([
  ["c12a7328-f81f-11d2-ba4b-00a0c93ec93b", "EFI system"],
  ["21686148-6449-6e6f-744e-656564454649", "BIOS boot"],
  ["024dee41-33e7-11d3-9d69-0008c781f39f", "MBR partition scheme"],
  ["e3c9e316-0b5c-4db8-817d-f92df00215ae", "Microsoft reserved"],
  ["ebd0a0a2-b9e5-4433-87c0-68b6b72699c7", "Microsoft basic data"],
  ["de94bba4-06d1-4d40-a16a-bfd50179d6ac", "Windows recovery"],
  ["0fc63daf-8483-4772-8e79-3d69d8477de4", "Linux filesystem"],
  ["0657fd6d-a4ab-43c4-84e5-0933c84b4f4f", "Linux swap"],
  ["e6d6d379-f507-44c2-a23c-238f2a3df928", "Linux LVM"],
  ["a19d880f-05fc-4d3b-a006-743f0f84911e", "Linux RAID"],
  ["4f68bce3-e8cd-4db1-96e7-fbcaf984b709", "Linux root (x86-64)"],
  ["b921b045-1df0-41c3-af44-4c6f280d3fae", "Linux root (ARM64)"],
  ["bc13c2ff-59e6-4262-a352-b275fd6f7172", "Linux extended boot"],
  ["48465300-0000-11aa-aa11-00306543ecac", "Apple HFS+"],
  ["7c3457ef-0000-11aa-aa11-00306543ecac", "Apple APFS"],
  ["426f6f74-0000-11aa-aa11-00306543ecac", "Apple boot"],
  ["fe3a2a5d-4f32-41a7-b725-accc3285a309", "ChromeOS kernel"],
  ["3cb8e202-3b7e-47dd-8a3c-7ff2a13cfcec", "ChromeOS root filesystem"],
]);

export const gptTypeName = (type: string): string | null =>
  GPT_TYPE_NAMES.get(type) ?? null;
