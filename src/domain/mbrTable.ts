import { BinaryReader } from "./binaryContainer.js";

export const PARTITIONED_DISK_FORMAT = "partitioned-disk";
export const MBR_BYTES = 512;
const TABLE_OFFSET = 446;
const ENTRY_BYTES = 16;
export const PROTECTIVE_TYPE = 0xee;
const EXTENDED_TYPES: ReadonlySet<number> = new Set([0x05, 0x0f, 0x85]);

export interface MbrEntry {
  readonly slot: number;
  readonly active: boolean;
  readonly type: number;
  readonly first: number;
  readonly count: number;
}

export const isExtended = ({ type }: MbrEntry): boolean =>
  EXTENDED_TYPES.has(type);

export const hasBootSignature = (bytes: Uint8Array): boolean =>
  bytes[510] === 0x55 && bytes[511] === 0xaa;

export const readMbrEntries = (
  sector: Buffer,
): readonly MbrEntry[] | undefined => {
  if (sector.length < MBR_BYTES || !hasBootSignature(sector)) return undefined;
  const reader = new BinaryReader(sector, true, PARTITIONED_DISK_FORMAT);
  const entries: MbrEntry[] = [];
  for (let slot = 0; slot < 4; slot += 1) {
    const at = TABLE_OFFSET + slot * ENTRY_BYTES;
    const status = reader.u8(at);
    if (status !== 0 && status !== 0x80) return undefined;
    const type = reader.u8(at + 4);
    const count = reader.u32(at + 12);
    if (type === 0 || count === 0) continue;
    entries.push({
      slot,
      active: status === 0x80,
      type,
      first: reader.u32(at + 8),
      count,
    });
  }
  return entries;
};

const overlaps = (entries: readonly MbrEntry[]): boolean => {
  const sorted = [...entries].sort((left, right) => left.first - right.first);
  return sorted.some(
    ({ first }, index) =>
      index > 0 && first < sorted[index - 1]!.first + sorted[index - 1]!.count,
  );
};

export const recognizesPartitionedDisk = (
  prefix: Buffer,
  fileSize: number,
): boolean => {
  if (fileSize < 2 * MBR_BYTES) return false;
  const entries = readMbrEntries(prefix.subarray(0, MBR_BYTES));
  if (entries === undefined || entries.length === 0) return false;
  if (entries.some(({ first }) => first === 0 || first * 512 >= fileSize))
    return false;
  return (
    entries.some(
      ({ type, first }) => type === PROTECTIVE_TYPE && first === 1,
    ) || !overlaps(entries)
  );
};

const MBR_TYPE_NAMES: ReadonlyMap<number, string> = new Map([
  [0x01, "FAT12"],
  [0x04, "FAT16 under 32 MB"],
  [0x06, "FAT16"],
  [0x07, "NTFS, exFAT or HPFS"],
  [0x0b, "FAT32"],
  [0x0c, "FAT32 (LBA)"],
  [0x0e, "FAT16 (LBA)"],
  [0x11, "Hidden FAT12"],
  [0x14, "Hidden FAT16 under 32 MB"],
  [0x16, "Hidden FAT16"],
  [0x17, "Hidden NTFS or exFAT"],
  [0x1b, "Hidden FAT32"],
  [0x1c, "Hidden FAT32 (LBA)"],
  [0x27, "Windows recovery"],
  [0x42, "Windows dynamic disk"],
  [0x82, "Linux swap"],
  [0x83, "Linux"],
  [0x8e, "Linux LVM"],
  [0xa5, "FreeBSD"],
  [0xa6, "OpenBSD"],
  [0xa8, "Apple UFS"],
  [0xa9, "NetBSD"],
  [0xaf, "Apple HFS or HFS+"],
  [0xee, "GPT protective"],
  [0xef, "EFI system"],
  [0xfb, "VMware VMFS"],
  [0xfd, "Linux RAID"],
]);

export const mbrTypeName = (type: number): string | null =>
  MBR_TYPE_NAMES.get(type) ?? null;
