import { BinaryReader } from "../binaryContainer.js";
import { malformedInput, unrecognizedInput } from "../parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

export const FAT_FORMAT = "fat" as const;
export const FAT_BOOT_SECTOR_BYTES = 512;
export const FAT_ENTRY_BYTES = 32;
export const FAT_FIRST_CLUSTER = 2;

const SIGNATURE = 0xaa55;
const MAXIMUM_FAT12_CLUSTERS = 4_084;
const MAXIMUM_FAT16_CLUSTERS = 65_524;
const MAXIMUM_FAT32_CLUSTERS = 0x0fff_fff5;
const EXTENDED_BOOT_SIGNATURES = new Set([0x28, 0x29]);

export type FatVariant = "fat12" | "fat16" | "fat32";

export interface FatGeometry {
  readonly variant: FatVariant;
  readonly sectorSize: number;
  readonly clusterSize: number;
  readonly clusterCount: number;
  readonly declaredSize: number;
  readonly tableOffset: number;
  readonly rootOffset: number;
  readonly rootBytes: number;
  readonly rootCluster: number | undefined;
  readonly dataOffset: number;
  readonly oemName: string | null;
  readonly volumeSerial: string | null;
}

export const fatFields = (bytes: Buffer): BinaryReader =>
  new BinaryReader(bytes, true, FAT_FORMAT);

const powerOfTwo = (value: number): boolean =>
  value > 0 && (value & (value - 1)) === 0;

export const fatMalformed = (detail: string, offset: number, field: string) =>
  malformedInput(FAT_FORMAT, `FAT image is malformed: ${detail}`, {
    offset,
    field,
  });

const tableEntryBits = { fat12: 12, fat16: 16, fat32: 32 } as const;

const variantOf = (clusters: number, tableSectors16: number): FatVariant => {
  if (tableSectors16 === 0) return "fat32";
  return clusters <= MAXIMUM_FAT12_CLUSTERS ? "fat12" : "fat16";
};

const MAXIMUM_CLUSTERS: Readonly<Record<FatVariant, number>> = {
  fat12: MAXIMUM_FAT12_CLUSTERS,
  fat16: MAXIMUM_FAT16_CLUSTERS,
  fat32: MAXIMUM_FAT32_CLUSTERS,
};

const paddedText = (bytes: Buffer): string | null => {
  const text = decodeUtf8PreservingBomOrNull(bytes);
  return text === null ? null : text.replace(/[\0 ]+$/u, "") || null;
};

const hasBootSectorMarks = (boot: BinaryReader): boolean => {
  const jump = boot.u8(0);
  const media = boot.u8(21);
  return (
    boot.u16(510) === SIGNATURE &&
    ((jump === 0xeb && boot.u8(2) === 0x90) || jump === 0xe9) &&
    (media === 0xf0 || media >= 0xf8)
  );
};

const fatGeometry = (sector: Buffer): FatGeometry | undefined => {
  if (sector.length < FAT_BOOT_SECTOR_BYTES) return undefined;
  const boot = fatFields(sector);
  const sectorSize = boot.u16(11);
  const clusterSectors = boot.u8(13);
  const reservedSectors = boot.u16(14);
  const tables = boot.u8(16);
  const rootEntries = boot.u16(17);
  const tableSectors16 = boot.u16(22);
  const sectors = boot.u16(19) || boot.u32(32);
  const tableSectors = tableSectors16 || boot.u32(36);
  if (
    !hasBootSectorMarks(boot) ||
    !powerOfTwo(sectorSize) ||
    sectorSize < 512 ||
    sectorSize > 4_096 ||
    !powerOfTwo(clusterSectors) ||
    reservedSectors === 0 ||
    (tables !== 1 && tables !== 2) ||
    tableSectors === 0 ||
    (tableSectors16 === 0) !== (rootEntries === 0)
  )
    return undefined;
  const rootSectors = Math.ceil((rootEntries * FAT_ENTRY_BYTES) / sectorSize);
  const rootSector = reservedSectors + tables * tableSectors;
  const dataSector = rootSector + rootSectors;
  const clusterCount = Math.floor((sectors - dataSector) / clusterSectors);
  const variant = variantOf(clusterCount, tableSectors16);
  const tableBytes = Math.ceil(
    ((clusterCount + FAT_FIRST_CLUSTER) * tableEntryBits[variant]) / 8,
  );
  if (
    clusterCount < 1 ||
    clusterCount > MAXIMUM_CLUSTERS[variant] ||
    tableBytes > tableSectors * sectorSize
  )
    return undefined;
  const extended = variant === "fat32" ? 64 : 36;
  return {
    variant,
    sectorSize,
    clusterSize: clusterSectors * sectorSize,
    clusterCount,
    declaredSize: sectors * sectorSize,
    tableOffset:
      (reservedSectors + activeTable(boot, variant, tables)) * sectorSize,
    rootOffset: rootSector * sectorSize,
    rootBytes: rootEntries * FAT_ENTRY_BYTES,
    rootCluster: variant === "fat32" ? boot.u32(44) : undefined,
    dataOffset: dataSector * sectorSize,
    oemName: paddedText(boot.range(3, 8, "OEM name")),
    volumeSerial: EXTENDED_BOOT_SIGNATURES.has(boot.u8(extended + 2))
      ? boot
          .u32(extended + 3)
          .toString(16)
          .padStart(8, "0")
      : null,
  };
};

const activeTable = (
  boot: BinaryReader,
  variant: FatVariant,
  tables: number,
): number => {
  if (variant !== "fat32") return 0;
  const flags = boot.u16(40);
  const active = flags & 0xf;
  return (flags & 0x80) !== 0 && active < tables ? active * boot.u32(36) : 0;
};

export const hasFatBootSector = (prefix: Buffer): boolean =>
  fatGeometry(prefix) !== undefined;

export const readFatGeometry = async (
  fileSize: number,
  read: (offset: number, length: number) => Promise<Buffer>,
): Promise<FatGeometry> => {
  const geometry = fatGeometry(
    await read(0, Math.min(fileSize, FAT_BOOT_SECTOR_BYTES)),
  );
  if (geometry === undefined)
    throw unrecognizedInput(
      FAT_FORMAT,
      "File does not start with a FAT boot sector",
      { offset: 0, field: "boot_sector" },
    );
  return geometry;
};
