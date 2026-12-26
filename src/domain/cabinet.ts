import {
  CABINET_FORMAT,
  cabinetReader,
  readCabinetFolders,
  type CabinetFolder,
  type CabinetFolderRecord,
  type CabinetLimits,
  type CabinetSource,
} from "./cabinetFolders.js";
import type {
  CabinetEntryMetadata,
  CabinetMetadata,
  LinkedCabinet,
} from "./formatMetadata/cabinetMetadata.js";
import { MemberPathClaims } from "./memberPathClaims.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "./parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";
import { unaccountedBytes } from "./unaccountedBytes.js";

const MAGIC = "MSCF";
const HEADER_BYTES = 36;
const FOLDER_BYTES = 8;
const FILE_BYTES = 16;
const MAX_TEXT_BYTES = 256;
const HAS_PREVIOUS = 1;
const HAS_NEXT = 2;
const HAS_RESERVE = 4;
const CONTINUED_FROM_PREVIOUS = 0xfffd;
const CONTINUED_TO_NEXT = 0xfffe;
const CONTINUED_BOTH = 0xffff;
const NAME_IS_UTF8 = 0x80;
const SIGNATURE_RESERVE_BYTES = 20;
const SIGNATURE_RESERVE_MARK = 0x0010_0000;

export interface CabinetEntry {
  readonly path: string;
  readonly sourcePath: string | undefined;
  readonly size: number;
  readonly unavailable: string | undefined;
  readonly metadata: CabinetEntryMetadata;
}

export interface CabinetLayout {
  readonly entries: readonly CabinetEntry[];
  readonly folders: readonly CabinetFolder[];
  readonly decodedBytes: bigint;
  readonly limitations: readonly string[];
  readonly metadata: CabinetMetadata;
}

interface FileRecord {
  readonly index: number;
  readonly size: number;
  readonly folderOffset: number;
  readonly folderCode: number;
  readonly date: number;
  readonly time: number;
  readonly attributes: number;
  readonly name: Buffer;
}

export const hasCabinetHeader = (prefix: Buffer, fileSize: number): boolean =>
  prefix.toString("latin1", 0, 4) === MAGIC &&
  (fileSize < HEADER_BYTES || (prefix.length >= 26 && prefix[25] === 1));

const decodeText = (
  bytes: Buffer,
): { readonly text: string; readonly hex?: string } => {
  const utf8 = decodeUtf8PreservingBomOrNull(bytes);
  return utf8 === null
    ? {
        text: new TextDecoder("windows-1252").decode(bytes),
        hex: bytes.toString("hex"),
      }
    : { text: utf8 };
};

const dosTimestamp = (date: number, time: number): string | null => {
  const at = new Date(
    Date.UTC(
      1980 + (date >> 9),
      ((date >> 5) & 0xf) - 1,
      date & 0x1f,
      time >> 11,
      (time >> 5) & 0x3f,
      (time & 0x1f) * 2,
    ),
  );
  const valid =
    at.getUTCMonth() === ((date >> 5) & 0xf) - 1 &&
    at.getUTCDate() === (date & 0x1f) &&
    at.getUTCHours() === time >> 11 &&
    at.getUTCMinutes() === ((time >> 5) & 0x3f) &&
    at.getUTCSeconds() === (time & 0x1f) * 2;
  return valid ? at.toISOString().slice(0, 19) : null;
};

class CabinetTables {
  constructor(
    readonly fileSize: number,
    readonly source: CabinetSource,
  ) {}

  async bytes(offset: number, length: number, field: string): Promise<Buffer> {
    if (length > this.fileSize - offset)
      throw this.truncated(offset, length, field);
    return this.source.read(offset, length);
  }

  async upTo(offset: number, length: number): Promise<Buffer> {
    return this.source.read(
      Math.min(offset, this.fileSize),
      Math.max(0, Math.min(length, this.fileSize - offset)),
    );
  }

  truncated(offset: number, length: number, field: string): Error {
    return truncatedInput(
      CABINET_FORMAT,
      `Cabinet ${field} needs ${String(length)} bytes at offset ${String(offset)}, but the file has ${String(this.fileSize)}`,
      {
        offset,
        field,
        extent: {
          availableBytes: Math.max(0, this.fileSize - offset),
          requiredBytes: length,
        },
      },
    );
  }

  text(bytes: Buffer, at: number, offset: number, field: string): Buffer {
    const limited = bytes.subarray(at, at + MAX_TEXT_BYTES + 1);
    const end = limited.indexOf(0);
    if (end >= 0) return limited.subarray(0, end);
    if (limited.length <= MAX_TEXT_BYTES)
      throw this.truncated(offset + at, limited.length + 1, field);
    throw malformedInput(
      CABINET_FORMAT,
      `Cabinet ${field} at offset ${String(offset + at)} is longer than ${String(MAX_TEXT_BYTES)} bytes`,
      { offset: offset + at, field },
    );
  }
}

const readHeader = async (tables: CabinetTables) => {
  const header = cabinetReader(await tables.bytes(0, HEADER_BYTES, "header"));
  if (header.range(0, 4, "signature").toString("latin1") !== MAGIC)
    throw malformedInput(
      CABINET_FORMAT,
      "File does not start with an MSCF signature",
      { offset: 0, field: "signature" },
    );
  const [minor, major] = [header.u8(24), header.u8(25)];
  if (major !== 1)
    throw unsupportedInput(
      CABINET_FORMAT,
      `Cabinet version ${String(major)}.${String(minor)} is unsupported; version 1 is supported`,
      { offset: 24, field: "version" },
    );
  const flags = header.u16(30);
  let position = HEADER_BYTES;
  let folderReserve = 0;
  let blockReserve = 0;
  let reserve: Buffer = Buffer.alloc(0);
  if ((flags & HAS_RESERVE) !== 0) {
    const sizes = cabinetReader(
      await tables.bytes(position, 4, "reserve sizes"),
    );
    folderReserve = sizes.u8(2);
    blockReserve = sizes.u8(3);
    reserve = await tables.bytes(position + 4, sizes.u16(0), "header reserve");
    position += 4 + reserve.length;
  }
  const links = await tables.upTo(position, 4 * (MAX_TEXT_BYTES + 1));
  let consumed = 0;
  const link = (field: string): LinkedCabinet => {
    const next = (): string => {
      const text = tables.text(links, consumed, position, field);
      consumed += text.length + 1;
      return decodeText(text).text;
    };
    const name = next();
    return { name, disk: next() };
  };
  const previous =
    (flags & HAS_PREVIOUS) === 0 ? null : link("previous cabinet name");
  const next = (flags & HAS_NEXT) === 0 ? null : link("next cabinet name");
  const declaredSize = header.u32(8);
  const metadata: CabinetMetadata = {
    kind: "cabinet",
    file_size: tables.fileSize,
    declared_size: declaredSize,
    set_id: header.u16(32),
    set_index: header.u16(34),
    folder_count: header.u16(26),
    declared_file_count: header.u16(28),
    previous_cabinet: previous,
    next_cabinet: next,
    signature: signatureRange(reserve, declaredSize, tables.fileSize),
  };
  return {
    metadata,
    filesOffset: header.u32(16),
    foldersOffset: position + consumed,
    folderReserve,
    blockReserve,
  };
};

const signatureRange = (
  reserve: Buffer,
  declaredSize: number,
  fileSize: number,
): CabinetMetadata["signature"] => {
  if (reserve.length !== SIGNATURE_RESERVE_BYTES) return null;
  const fields = cabinetReader(reserve);
  const [offset, length] = [fields.u32(4), fields.u32(8)];
  return fields.u32(0) === SIGNATURE_RESERVE_MARK &&
    length > 0 &&
    offset >= declaredSize &&
    offset + length <= fileSize
    ? { offset, length }
    : null;
};

const readFileTable = async (
  tables: CabinetTables,
  offset: number,
  count: number,
): Promise<{
  readonly files: readonly FileRecord[];
  readonly size: number;
}> => {
  const bytes = await tables.upTo(
    offset,
    count * (FILE_BYTES + MAX_TEXT_BYTES + 1),
  );
  const table = cabinetReader(bytes);
  const files: FileRecord[] = [];
  let at = 0;
  for (let index = 0; index < count; index++) {
    if (index % 256 === 0) await tables.source.checkpoint();
    if (at + FILE_BYTES > bytes.length)
      throw tables.truncated(offset + at, FILE_BYTES, "file record");
    const name = tables.text(bytes, at + FILE_BYTES, offset, "file name");
    files.push({
      index,
      size: table.u32(at),
      folderOffset: table.u32(at + 4),
      folderCode: table.u16(at + 8),
      date: table.u16(at + 10),
      time: table.u16(at + 12),
      attributes: table.u16(at + 14),
      name,
    });
    at += FILE_BYTES + name.length + 1;
  }
  return { files, size: at };
};

const folderIndex = (code: number, folderCount: number): number => {
  if (code === CONTINUED_FROM_PREVIOUS || code === CONTINUED_BOTH) return 0;
  return code === CONTINUED_TO_NEXT ? Math.max(0, folderCount - 1) : code;
};

const startsInPreviousCabinet = ({ folderCode }: FileRecord): boolean =>
  folderCode === CONTINUED_FROM_PREVIOUS || folderCode === CONTINUED_BOTH;

const unavailableReason = (
  file: FileRecord,
  folder: CabinetFolder | undefined,
  resumedFolder: number | undefined,
): string | undefined => {
  if (file.folderCode >= CONTINUED_FROM_PREVIOUS)
    return "its data continues in another cabinet of the set";
  if (folder === undefined) return "it names a folder that does not exist";
  if (file.size === 0) return undefined;
  if (folder.index === resumedFolder)
    return "its folder starts in an earlier cabinet of the set";
  if (folder.compression !== "none" && folder.compression !== "mszip")
    return folder.compression === "unknown"
      ? "its compression method is unknown"
      : `its ${folder.compression === "lzx" ? "LZX" : "Quantum"} compression is not decoded`;
  return file.folderOffset + file.size > folder.decodedSize
    ? (folder.issue ?? "its range runs past the end of its folder")
    : undefined;
};

const byFolderPosition = (left: FileRecord, right: FileRecord): number =>
  left.folderCode - right.folderCode ||
  left.folderOffset - right.folderOffset ||
  left.size - right.size ||
  left.index - right.index;

export const parseCabinet = async (
  fileSize: number,
  source: CabinetSource,
  limits: CabinetLimits = {},
): Promise<CabinetLayout> => {
  const tables = new CabinetTables(fileSize, source);
  const header = await readHeader(tables);
  const { metadata, foldersOffset, filesOffset } = header;
  const recordBytes = FOLDER_BYTES + header.folderReserve;
  const folderTableBytes = metadata.folder_count * recordBytes;
  const folderTable = cabinetReader(
    await tables.bytes(foldersOffset, folderTableBytes, "folder table"),
  );
  const records = Array.from(
    { length: metadata.folder_count },
    (_, index): CabinetFolderRecord => ({
      index,
      offset: folderTable.u32(index * recordBytes),
      blocks: folderTable.u16(index * recordBytes + 4),
      codec: folderTable.u16(index * recordBytes + 6),
    }),
  );
  const table = await readFileTable(
    tables,
    filesOffset,
    metadata.declared_file_count,
  );
  const folders = await readCabinetFolders(
    { records, blockReserve: header.blockReserve },
    fileSize,
    source,
    limits,
  );
  const files = [...table.files].sort(byFolderPosition);
  const resumedFolder = files.some(startsInPreviousCabinet) ? 0 : undefined;
  const { entries, limitations, decodedBytes } = describeFiles(
    files,
    folders,
    resumedFolder,
  );
  if (metadata.declared_size > fileSize)
    limitations.push(
      `The cabinet declares ${String(metadata.declared_size)} bytes, but the file has ${String(fileSize)}.`,
    );
  limitations.push(...folderLimitations(files, folders, resumedFolder));
  const gaps = unaccountedBytes(0, fileSize, [
    { offset: 0, size: foldersOffset + folderTableBytes },
    { offset: filesOffset, size: table.size },
    ...folders.map(({ offset, storedEnd }) => ({
      offset,
      size: storedEnd - offset,
    })),
    ...(metadata.signature === null
      ? []
      : [
          {
            offset: metadata.signature.offset,
            size: metadata.signature.length,
          },
        ]),
  ]);
  if (gaps.firstOffset !== null)
    limitations.push(
      `${String(gaps.bytes)} byte(s) in ${String(gaps.ranges)} range(s) starting at offset ${String(gaps.firstOffset)} belong to no cabinet table, data block or signature.`,
    );
  return { entries, folders, decodedBytes, limitations, metadata };
};

const describeFiles = (
  files: readonly FileRecord[],
  folders: readonly CabinetFolder[],
  resumedFolder: number | undefined,
) => {
  const claims = new MemberPathClaims();
  const names = files.map(({ name, attributes }) => {
    const decoded = decodeText(name);
    return {
      ...decoded,
      path:
        decoded.hex !== undefined && (attributes & NAME_IS_UTF8) !== 0
          ? undefined
          : claims.claim(decoded.text.replaceAll("\\", "/")),
    };
  });
  const fallback = claims.unusedDirectory();
  const renamed: string[] = [];
  const refused = new Map<string, number>();
  let decodedBytes = 0n;
  let position = { folder: -1, end: 0 };
  const entries = files.map((file, order): CabinetEntry => {
    const name = names[order]!;
    const folderNumber = folderIndex(file.folderCode, folders.length);
    const folder = folders[folderNumber];
    const path =
      name.path ?? `${fallback}/${String(file.index).padStart(5, "0")}.bin`;
    if (name.path === undefined) renamed.push(path);
    const unavailable = unavailableReason(file, folder, resumedFolder);
    if (unavailable !== undefined)
      refused.set(unavailable, (refused.get(unavailable) ?? 0) + 1);
    else if (file.size > 0) {
      const end = file.folderOffset + file.size;
      const sameFolder = position.folder === folderNumber;
      const restarts = sameFolder && position.end > file.folderOffset;
      decodedBytes += BigInt(
        end - (sameFolder && !restarts ? position.end : 0),
      );
      if (restarts) decodedBytes += BigInt(folder!.storedEnd - folder!.offset);
      position = { folder: folderNumber, end };
    }
    return {
      path,
      sourcePath: name.text === "" ? undefined : name.text,
      size: file.size,
      unavailable,
      metadata: {
        kind: "cabinet-entry",
        index: file.index,
        stored_name: name.text === "" ? null : name.text,
        ...(name.hex === undefined ? {} : { stored_name_hex: name.hex }),
        folder: folderNumber,
        folder_offset: file.folderOffset,
        compression: folder?.compression ?? "unknown",
        attributes: file.attributes,
        modified_local: dosTimestamp(file.date, file.time),
      },
    };
  });
  const limitations = [...refused].map(
    ([reason, count]) =>
      `${String(count)} cabinet member(s) are listed without readable bytes because of this: ${reason}.`,
  );
  if (renamed.length > 0)
    limitations.push(
      `${String(renamed.length)} cabinet member(s) have a missing, repeated, conflicting, unsafe, too long or too deeply nested name and are listed by index; the first is ${renamed[0]!}.`,
    );
  return { entries, limitations, decodedBytes };
};

const folderLimitations = (
  files: readonly FileRecord[],
  folders: readonly CabinetFolder[],
  resumedFolder: number | undefined,
): string[] => {
  const ranges = new Map<number, { offset: number; size: number }[]>();
  for (const { folderCode, folderOffset, size } of files) {
    const index = folderIndex(folderCode, folders.length);
    const list = ranges.get(index) ?? [];
    list.push({ offset: folderOffset, size });
    ranges.set(index, list);
  }
  const limitations: string[] = [];
  const damaged = folders.filter(({ issue }) => issue !== undefined);
  if (damaged.length > 0)
    limitations.push(
      `${String(damaged.length)} cabinet folder(s) cannot be read to their declared end; for folder ${String(damaged[0]!.index)}, ${damaged[0]!.issue!}.`,
    );
  let unclaimed = 0;
  let first: number | undefined;
  for (const { index, decodedSize } of folders) {
    if (index === resumedFolder) continue;
    const { bytes } = unaccountedBytes(0, decodedSize, ranges.get(index) ?? []);
    if (bytes > 0) first ??= index;
    unclaimed += bytes;
  }
  if (first !== undefined)
    limitations.push(
      `${String(unclaimed)} decompressed byte(s), the first in folder ${String(first)}, belong to no cabinet member.`,
    );
  return limitations;
};
