import { BinaryReader } from "./binaryContainer.js";
import type { VhdMetadata, VhdParent } from "./formatMetadata/vhdMetadata.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "./parseFailure.js";

export const VHD_FORMAT = "vhd";
export const VHD_FOOTER_BYTES = 512;
export const VHD_SECTOR_BYTES = 512;
export const VHD_UNUSED_BLOCK = 0xffff_ffff;
const BOOT_SIGNATURE_OFFSET = 510;
const DYNAMIC_HEADER_BYTES = 1024;
const FOOTER_COOKIE = "conectix";
const DYNAMIC_COOKIE = "cxsparse";
const FOOTER_CHECKSUM_OFFSET = 64;
const HEADER_CHECKSUM_OFFSET = 36;
const EPOCH_SECONDS = Date.UTC(2000, 0, 1) / 1000;
const TABLE_READ_BYTES = 64 * 1024;
const PARENT_NAME_OFFSET = 64;
const PARENT_NAME_BYTES = 512;
const LOCATOR_COUNT = 8;
const LOCATOR_BYTES = 24;
const LOCATOR_PATH_BYTES = 4096;
const DISK_TYPES: ReadonlyMap<number, VhdMetadata["disk_type"]> = new Map([
  [2, "fixed"],
  [3, "dynamic"],
  [4, "differencing"],
]);

export interface VhdSource {
  readonly read: (offset: number, length: number) => Promise<Buffer>;
  readonly checkpoint: () => Promise<void>;
}

export interface VhdBlocks {
  readonly blockSize: number;
  readonly bitmapBytes: number;
  readonly tableOffset: number;
}

export interface VhdLayout {
  readonly metadata: VhdMetadata;
  readonly blocks: VhdBlocks | null;
  readonly unavailable: string | undefined;
  readonly limitations: readonly string[];
}

export const vhdReader = (bytes: Buffer): BinaryReader =>
  new BinaryReader(bytes, false, VHD_FORMAT);

const cookieAt = (bytes: Uint8Array, cookie: string): boolean =>
  Buffer.from(bytes.subarray(0, cookie.length)).toString("latin1") === cookie;

const checksumMatches = (bytes: Buffer, field: number): boolean => {
  let sum = 0;
  for (let at = 0; at < bytes.length; at += 1)
    if (at < field || at >= field + 4) sum += bytes[at]!;
  return ~sum >>> 0 === vhdReader(bytes).u32(field);
};

const isSoundFooter = (bytes: Buffer): boolean =>
  bytes.length === VHD_FOOTER_BYTES &&
  cookieAt(bytes, FOOTER_COOKIE) &&
  checksumMatches(bytes, FOOTER_CHECKSUM_OFFSET);

export const recognizeVhd = (
  prefix: Buffer,
  suffix: Uint8Array | undefined,
  fileSize: number,
): "vhd" | "needs-suffix" | undefined => {
  if (cookieAt(prefix, FOOTER_COOKIE)) return "vhd";
  if (
    fileSize <= VHD_FOOTER_BYTES ||
    fileSize % VHD_SECTOR_BYTES !== 0 ||
    prefix[BOOT_SIGNATURE_OFFSET] !== 0x55 ||
    prefix[BOOT_SIGNATURE_OFFSET + 1] !== 0xaa
  )
    return undefined;
  if (suffix === undefined) return "needs-suffix";
  return isSoundFooter(Buffer.from(suffix.subarray(-VHD_FOOTER_BYTES)))
    ? "vhd"
    : undefined;
};

const utcSecond = (value: number): string =>
  new Date((EPOCH_SECONDS + value) * 1000)
    .toISOString()
    .replace(/\.\d+Z$/u, "Z");

const guidText = (bytes: Buffer): string =>
  bytes
    .toString("hex")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, "$1-$2-$3-$4-$5");

const codeText = (bytes: Buffer): string => {
  const text = bytes.toString("latin1");
  return /^[\x20-\x7e]{4}$/u.test(text)
    ? text.trimEnd()
    : `0x${bytes.toString("hex")}`;
};

const utf16Text = (bytes: Buffer, little: boolean): string => {
  const even = Buffer.from(bytes.subarray(0, bytes.length & ~1));
  if (!little) even.swap16();
  const text = even.toString("utf16le").split("\0", 1)[0]!;
  return Buffer.from(text).toString();
};

const safeOffset = (value: bigint, field: string, offset: number): number => {
  if (value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  throw malformedInput(VHD_FORMAT, `VHD ${field} is too large`, {
    offset,
    field,
  });
};

const requireRange = (
  fileSize: number,
  offset: number,
  length: number,
  field: string,
): void => {
  if (offset + length <= fileSize) return;
  throw truncatedInput(
    VHD_FORMAT,
    `VHD ${field} needs ${String(length)} bytes at offset ${String(offset)}, but the file has ${String(fileSize)}`,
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

const selectFooter = async (
  fileSize: number,
  { read }: VhdSource,
  limitations: string[],
) => {
  requireRange(fileSize, 0, VHD_FOOTER_BYTES, "footer");
  const endOffset = fileSize - VHD_FOOTER_BYTES;
  const end = await read(endOffset, VHD_FOOTER_BYTES);
  if (isSoundFooter(end))
    return { bytes: end, offset: endOffset, source: "end" as const };
  const start = await read(0, VHD_FOOTER_BYTES);
  if (isSoundFooter(start)) {
    limitations.push(
      "The footer at the end of the file is missing or damaged, so its copy at the start was used.",
    );
    return { bytes: start, offset: 0, source: "start-copy" as const };
  }
  limitations.push("The VHD footer checksum does not match.");
  if (cookieAt(end, FOOTER_COOKIE))
    return { bytes: end, offset: endOffset, source: "end" as const };
  if (cookieAt(start, FOOTER_COOKIE))
    return { bytes: start, offset: 0, source: "start-copy" as const };
  throw malformedInput(VHD_FORMAT, "VHD has no conectix footer", {
    offset: endOffset,
    field: "footer",
  });
};

const readLocators = async (
  header: Buffer,
  fileSize: number,
  { read }: VhdSource,
): Promise<VhdParent["locators"]> => {
  const reader = vhdReader(header);
  const locators: VhdParent["locators"] = [];
  for (let index = 0; index < LOCATOR_COUNT; index += 1) {
    const at = PARENT_NAME_OFFSET + PARENT_NAME_BYTES + index * LOCATOR_BYTES;
    const code = reader.range(at, 4, "parent locator");
    if (code.every((byte) => byte === 0)) continue;
    const length = reader.u32(at + 8);
    const offset = safeOffset(
      reader.word(at + 16, 64),
      "parent locator offset",
      at + 16,
    );
    const platform = codeText(code);
    const readable =
      (platform === "W2ku" || platform === "W2ru") &&
      length <= LOCATOR_PATH_BYTES &&
      offset + length <= fileSize;
    locators.push({
      platform_code: platform,
      offset,
      length,
      path: readable ? utf16Text(await read(offset, length), true) : null,
    });
  }
  return locators;
};

const countStoredBlocks = async (
  { blockSize, bitmapBytes, tableOffset }: VhdBlocks,
  diskBlocks: number,
  fileSize: number,
  { read, checkpoint }: VhdSource,
): Promise<number> => {
  const tableBytes = diskBlocks * 4;
  let stored = 0;
  for (let done = 0; done < tableBytes; done += TABLE_READ_BYTES) {
    await checkpoint();
    const table = vhdReader(
      await read(
        tableOffset + done,
        Math.min(TABLE_READ_BYTES, tableBytes - done),
      ),
    );
    for (let at = 0; at < table.bytes.length; at += 4) {
      const sector = table.u32(at);
      if (sector === VHD_UNUSED_BLOCK) continue;
      requireRange(
        fileSize,
        sector * VHD_SECTOR_BYTES,
        bitmapBytes + blockSize,
        `block ${String((done + at) / 4)}`,
      );
      stored += 1;
    }
  }
  return stored;
};

const readBlocks = async (
  headerOffset: number,
  diskSize: number,
  differencing: boolean,
  fileSize: number,
  source: VhdSource,
  limitations: string[],
) => {
  requireRange(fileSize, headerOffset, DYNAMIC_HEADER_BYTES, "dynamic header");
  const header = await source.read(headerOffset, DYNAMIC_HEADER_BYTES);
  if (!cookieAt(header, DYNAMIC_COOKIE))
    throw malformedInput(VHD_FORMAT, "VHD dynamic header has no cxsparse tag", {
      offset: headerOffset,
      field: "dynamic header",
    });
  const headerMatches = checksumMatches(header, HEADER_CHECKSUM_OFFSET);
  if (!headerMatches)
    limitations.push("The VHD dynamic header checksum does not match.");
  const reader = vhdReader(header);
  const tableEntries = reader.u32(28);
  const blockSize = reader.u32(32);
  if (blockSize < VHD_SECTOR_BYTES || (blockSize & (blockSize - 1)) !== 0)
    throw malformedInput(
      VHD_FORMAT,
      `VHD block size ${String(blockSize)} is not a power of two of at least one sector`,
      { offset: headerOffset + 32, field: "block size" },
    );
  const diskBlocks = Math.ceil(diskSize / blockSize);
  if (tableEntries < diskBlocks)
    throw malformedInput(
      VHD_FORMAT,
      `VHD block table has ${String(tableEntries)} entries, but the disk needs ${String(diskBlocks)}`,
      { offset: headerOffset + 28, field: "block table entries" },
    );
  const tableOffset = safeOffset(
    reader.word(16, 64),
    "block table offset",
    headerOffset + 16,
  );
  requireRange(fileSize, tableOffset, diskBlocks * 4, "block table");
  const blocks: VhdBlocks = {
    blockSize,
    tableOffset,
    bitmapBytes:
      Math.ceil(blockSize / VHD_SECTOR_BYTES / 8 / VHD_SECTOR_BYTES) *
      VHD_SECTOR_BYTES,
  };
  return {
    blocks,
    metadata: {
      block_size: blockSize,
      table_offset: tableOffset,
      table_entries: tableEntries,
      disk_blocks: diskBlocks,
      stored_blocks: await countStoredBlocks(
        blocks,
        diskBlocks,
        fileSize,
        source,
      ),
      header_checksum_matches: headerMatches,
    },
    parent: differencing
      ? {
          unique_id: guidText(reader.range(40, 16, "parent identifier")),
          modified_utc: utcSecond(reader.u32(56)),
          name: utf16Text(
            reader.range(PARENT_NAME_OFFSET, PARENT_NAME_BYTES, "parent name"),
            false,
          ),
          locators: await readLocators(header, fileSize, source),
        }
      : null,
  };
};

export const parseVhd = async (
  fileSize: number,
  source: VhdSource,
): Promise<VhdLayout> => {
  const limitations: string[] = [];
  const footer = await selectFooter(fileSize, source, limitations);
  const reader = vhdReader(footer.bytes);
  const version = reader.u32(12);
  if (version >>> 16 !== 1)
    throw unsupportedInput(
      VHD_FORMAT,
      `VHD format version ${String(version >>> 16)} is not supported`,
      { offset: footer.offset + 12, field: "format version" },
    );
  const type = reader.u32(60);
  const diskType = DISK_TYPES.get(type);
  if (diskType === undefined)
    throw unsupportedInput(
      VHD_FORMAT,
      `VHD disk type ${String(type)} is not supported`,
      { offset: footer.offset + 60, field: "disk type" },
    );
  const diskSize = safeOffset(
    reader.word(48, 64),
    "disk size",
    footer.offset + 48,
  );
  if (diskType === "fixed") {
    const stored = fileSize - VHD_FOOTER_BYTES;
    requireRange(stored, 0, diskSize, "disk data");
    if (stored > diskSize)
      limitations.push(
        `${String(stored - diskSize)} bytes between the disk data and the footer are not part of the disk.`,
      );
  }
  const dynamic =
    diskType === "fixed"
      ? null
      : await readBlocks(
          safeOffset(
            reader.word(16, 64),
            "dynamic header offset",
            footer.offset + 16,
          ),
          diskSize,
          diskType === "differencing",
          fileSize,
          source,
          limitations,
        );
  const unavailable =
    diskType === "differencing"
      ? "a differencing VHD stores only the sectors that differ from its parent"
      : undefined;
  if (unavailable !== undefined)
    limitations.push(
      "The disk contents need the parent VHD, which REA does not read.",
    );
  return {
    blocks: dynamic?.blocks ?? null,
    unavailable,
    limitations,
    metadata: {
      kind: "vhd",
      disk_type: diskType,
      file_size: fileSize,
      disk_size: diskSize,
      original_size: safeOffset(
        reader.word(40, 64),
        "original size",
        footer.offset + 40,
      ),
      footer_source: footer.source,
      footer_checksum_matches: isSoundFooter(footer.bytes),
      features: reader.u32(8),
      created_utc: utcSecond(reader.u32(24)),
      creator_application: codeText(reader.range(28, 4, "creator")),
      creator_version: reader.u32(32),
      creator_host: codeText(reader.range(36, 4, "creator host")),
      geometry: {
        cylinders: reader.u16(56),
        heads: reader.u8(58),
        sectors_per_track: reader.u8(59),
      },
      unique_id: guidText(reader.range(68, 16, "unique identifier")),
      saved_state: reader.u8(84) !== 0,
      blocks: dynamic?.metadata ?? null,
      parent: dynamic?.parent ?? null,
    },
  };
};
