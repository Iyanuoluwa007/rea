import { crc32 } from "node:zlib";

import { BinaryReader } from "../binaryContainer.js";
import {
  filesystemFeatureNames,
  filesystemNodeType,
  type FilesystemImageNode,
  type FilesystemImageRecord,
  type FilesystemImageSource,
} from "../filesystemImage.js";
import {
  malformedInput,
  unrecognizedInput,
  unsupportedInput,
} from "../parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

export const CRAMFS_FORMAT = "cramfs" as const;
export const CRAMFS_INODE_BYTES = 12;
export const CRAMFS_BLOCK_BYTES = 4_096;

const MAGIC = 0x28cd3d45;
const SIGNATURE = Buffer.from("Compressed ROMFS");
const SUPERBLOCK_BYTES = 76;
const BOOT_BYTES = 512;
const SUPERBLOCK_OFFSETS = [0, BOOT_BYTES] as const;
const CHECKSUM_CHUNK_BYTES = 1024 * 1024;
const FSID_VERSION_2 = 0x1;
const EXTENDED_POINTERS = 0x800;
const FEATURES = [
  "fsid_version_2",
  "sorted_dirs",
  null,
  null,
  null,
  null,
  null,
  null,
  "holes",
  "wrong_signature",
  "shifted_root_offset",
  "ext_block_pointers",
];

export interface CramfsNode extends FilesystemImageNode {
  readonly dataOffset: number;
}

export interface CramfsSuperblock {
  readonly offset: number;
  readonly little: boolean;
  readonly declaredSize: number;
  readonly volumeName: string | null;
  readonly features: readonly string[];
  readonly unknownFeatures: readonly string[];
  readonly extendedPointers: boolean;
  readonly identity:
    | {
        readonly edition: number;
        readonly blocks: number;
        readonly files: number;
      }
    | undefined;
  readonly checksum: "matched" | "mismatched" | null;
}

export const cramfsMalformed = (
  detail: string,
  offset: number,
  field: string,
) =>
  malformedInput(CRAMFS_FORMAT, `cramfs image is malformed: ${detail}`, {
    offset,
    field,
  });

export const cramfsFields = (bytes: Buffer, little: boolean): BinaryReader =>
  new BinaryReader(bytes, little, CRAMFS_FORMAT);

const superblockPlace = (
  prefix: Buffer,
): Pick<CramfsSuperblock, "offset" | "little"> | undefined => {
  for (const offset of SUPERBLOCK_OFFSETS) {
    if (
      offset + SUPERBLOCK_BYTES > prefix.length ||
      !prefix.subarray(offset + 16, offset + 32).equals(SIGNATURE)
    )
      continue;
    for (const little of [true, false])
      if (cramfsFields(prefix, little).u32(offset) === MAGIC)
        return { offset, little };
  }
  return undefined;
};

export const hasCramfsSuperblock = (prefix: Buffer): boolean =>
  superblockPlace(prefix) !== undefined;

const storedChecksumMatches = async (
  { offset, declaredSize }: { offset: number; declaredSize: number },
  expected: number,
  read: FilesystemImageSource["read"],
): Promise<boolean> => {
  let sum = 0;
  for (let at = offset; at < declaredSize; at += CHECKSUM_CHUNK_BYTES) {
    const chunk = await read(
      at,
      Math.min(CHECKSUM_CHUNK_BYTES, declaredSize - at),
    );
    if (at === offset) chunk.fill(0, 32, 36);
    sum = crc32(chunk, sum);
  }
  return sum === expected;
};

export const readCramfsSuperblock = async ({
  fileSize,
  read,
}: FilesystemImageSource): Promise<CramfsSuperblock> => {
  const prefix = await read(
    0,
    Math.min(fileSize, BOOT_BYTES + SUPERBLOCK_BYTES),
  );
  const place = superblockPlace(prefix);
  if (place === undefined)
    throw unrecognizedInput(
      CRAMFS_FORMAT,
      "File does not contain a cramfs superblock",
      { offset: 0, field: "magic" },
    );
  const { offset, little } = place;
  const fields = cramfsFields(
    prefix.subarray(offset, offset + SUPERBLOCK_BYTES),
    little,
  );
  const declaredSize = fields.u32(4);
  const flags = fields.u32(8);
  const { known, unknown } = filesystemFeatureNames(flags, FEATURES, "flag");
  if (flags >>> FEATURES.length !== 0)
    throw unsupportedInput(
      CRAMFS_FORMAT,
      `cramfs image uses unsupported features: ${unknown.join(", ")}`,
      { offset: offset + 8, field: "flags" },
    );
  const identified = (flags & FSID_VERSION_2) !== 0;
  const present =
    declaredSize >= offset + SUPERBLOCK_BYTES && declaredSize <= fileSize;
  let checksum: CramfsSuperblock["checksum"] = null;
  if (identified && present)
    checksum = (await storedChecksumMatches(
      { offset, declaredSize },
      fields.u32(32),
      read,
    ))
      ? "matched"
      : "mismatched";
  const name = fields.range(48, 16, "volume name");
  const end = name.indexOf(0);
  return {
    offset,
    little,
    declaredSize,
    volumeName:
      decodeUtf8PreservingBomOrNull(end < 0 ? name : name.subarray(0, end)) ||
      null,
    features: known,
    unknownFeatures: unknown,
    extendedPointers: (flags & EXTENDED_POINTERS) !== 0,
    identity: identified
      ? {
          edition: fields.u32(36),
          blocks: fields.u32(40),
          files: fields.u32(44),
        }
      : undefined,
    checksum,
  };
};

export const cramfsRootOffset = ({ offset }: CramfsSuperblock): number =>
  offset + SUPERBLOCK_BYTES - CRAMFS_INODE_BYTES;

const packedFields = (fields: BinaryReader) => {
  const sizes = fields.u32(4);
  const places = fields.u32(8);
  return fields.little
    ? {
        size: sizes & 0xff_ffff,
        gid: sizes >>> 24,
        nameWords: places & 0x3f,
        dataOffset: (places >>> 6) * 4,
      }
    : {
        size: sizes >>> 8,
        gid: sizes & 0xff,
        nameWords: places >>> 26,
        dataOffset: (places & 0x3ff_ffff) * 4,
      };
};

export const cramfsNode = (
  bytes: Buffer,
  offset: number,
  little: boolean,
): CramfsNode => {
  const fields = cramfsFields(bytes, little);
  const mode = fields.u16(0);
  const type = filesystemNodeType(mode);
  if (type === undefined)
    throw cramfsMalformed(
      `the inode at byte ${String(offset)} has unknown file type 0x${(mode >>> 12).toString(16)}`,
      offset,
      "mode",
    );
  const { size, gid, dataOffset } = packedFields(fields);
  return {
    number: offset,
    offset,
    type,
    mode: mode & 0xfff,
    uid: fields.u16(2),
    gid,
    size,
    links: 1,
    modified: 0,
    encrypted: false,
    dataOffset,
  };
};

export function* cramfsDirectoryRecords(
  bytes: Buffer,
  directory: CramfsNode,
  little: boolean,
): Generator<FilesystemImageRecord> {
  let at = 0;
  while (at < bytes.length) {
    const offset = directory.dataOffset + at;
    if (at + CRAMFS_INODE_BYTES > bytes.length)
      throw cramfsMalformed(
        `the directory record at byte ${String(offset)} is cut off`,
        offset,
        "directory_entry",
      );
    const { nameWords } = packedFields(
      cramfsFields(bytes.subarray(at, at + CRAMFS_INODE_BYTES), little),
    );
    const start = at + CRAMFS_INODE_BYTES;
    at = start + nameWords * 4;
    if (nameWords === 0 || at > bytes.length)
      throw cramfsMalformed(
        `the directory record at byte ${String(offset)} has no complete name`,
        offset,
        "namelen",
      );
    const stored = bytes.subarray(start, at);
    const end = stored.indexOf(0);
    yield { inode: offset, name: end < 0 ? stored : stored.subarray(0, end) };
  }
}
