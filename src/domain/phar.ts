import type {
  PharCompression,
  PharEntryMetadata,
  PharMetadata,
} from "./formatMetadata/pharMetadata.js";
import { MemberPathClaims } from "./memberPathClaims.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
  truncatedInput,
  unsupportedInput,
} from "./parseFailure.js";
import {
  findPharStubEnd,
  PHAR_FORMAT,
  pharReader,
  readPharSignature,
  type PharSignatureRecord,
  type PharSource,
} from "./pharLayout.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";

const HAS_SIGNATURE = 0x0001_0000;
const COMPRESSION_MASK = 0xf000;
const PERMISSION_MASK = 0x01ff;
const COMPRESSIONS: ReadonlyMap<number, PharCompression> = new Map([
  [0, "none"],
  [0x1000, "deflate"],
  [0x2000, "bzip2"],
]);
const ENTRIES_PER_CHECKPOINT = 4096;
export const PHAR_MANIFEST_LIMIT = "phar-manifest-bytes";
export const PHAR_MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

export interface PharLimits {
  readonly maxManifestBytes?: number;
}

export interface PharEntry {
  readonly path: string;
  readonly kind: "file" | "directory";
  readonly size: number;
  readonly storedSize: number;
  readonly offset: number;
  readonly unavailable: string | undefined;
  readonly metadata: PharEntryMetadata;
}

export interface PharLayout {
  readonly entries: readonly PharEntry[];
  readonly decodedBytes: bigint;
  readonly limitations: readonly string[];
  readonly signature: PharSignatureRecord | null;
  readonly metadata: Omit<PharMetadata, "signature">;
}

class ManifestCursor {
  #position = 0;

  constructor(
    readonly bytes: Buffer,
    readonly offset: number,
  ) {}

  get position(): number {
    return this.#position;
  }

  take(length: number, field: string): Buffer {
    if (length > this.bytes.length - this.#position)
      throw malformedInput(
        PHAR_FORMAT,
        `PHAR ${field} needs ${String(length)} bytes at offset ${String(this.offset + this.#position)}, past the end of the manifest`,
        { offset: this.offset + this.#position, field },
      );
    const taken = this.bytes.subarray(this.#position, this.#position + length);
    this.#position += length;
    return taken;
  }

  u32(field: string): number {
    return pharReader(this.take(4, field)).u32(0);
  }

  range(field: string) {
    const length = this.u32(`${field} size`);
    const offset = this.offset + this.#position;
    this.take(length, field);
    return length === 0 ? null : { offset, length };
  }
}

interface ManifestRecord {
  readonly name: Buffer;
  readonly size: number;
  readonly storedSize: number;
  readonly offset: number;
  readonly metadata: Omit<PharEntryMetadata, "stored_name" | "stored_name_hex">;
}

const readManifest = async (
  fileSize: number,
  start: number,
  source: PharSource,
  maximum: number,
): Promise<Buffer> => {
  const truncated = (field: string, requiredBytes: number): Error =>
    truncatedInput(
      PHAR_FORMAT,
      `PHAR ${field} needs ${String(requiredBytes)} bytes at offset ${String(start)}, but the file has ${String(fileSize)}`,
      {
        offset: start,
        field,
        extent: { availableBytes: fileSize - start, requiredBytes },
      },
    );
  if (fileSize - start < 4) throw truncated("manifest size", 4);
  const length = pharReader(await source.read(start, 4)).u32(0);
  if (length > fileSize - start - 4) throw truncated("manifest", length + 4);
  if (length > maximum)
    throw decodeLimit(
      PHAR_FORMAT,
      `PHAR manifest holds ${String(length)} bytes, more than ${String(maximum)}`,
      { name: PHAR_MANIFEST_LIMIT, maximum, required: length },
      { offset: start, field: "manifest" },
    );
  return source.read(start + 4, length);
};

const readVersion = (bytes: Buffer, offset: number): string => {
  const [major, minor, patch] = [
    bytes[0]! >> 4,
    bytes[0]! & 0xf,
    bytes[1]! >> 4,
  ];
  const version = [major, minor, patch].join(".");
  if (major !== 1)
    throw unsupportedInput(
      PHAR_FORMAT,
      `PHAR API version ${version} is unsupported; version 1 is supported`,
      { offset, field: "api_version" },
    );
  return version;
};

const readRecords = async (
  cursor: ManifestCursor,
  count: number,
  contentsOffset: number,
  source: PharSource,
): Promise<readonly ManifestRecord[]> => {
  const records: ManifestRecord[] = [];
  let offset = contentsOffset;
  for (let index = 0; index < count; index += 1) {
    if (index % ENTRIES_PER_CHECKPOINT === 0) await source.checkpoint();
    const name = cursor.take(cursor.u32("member name size"), "member name");
    const size = cursor.u32("member size");
    const time = cursor.u32("member time");
    const storedSize = cursor.u32("member stored size");
    const crc32 = cursor.u32("member checksum");
    const flags = cursor.u32("member flags");
    records.push({
      name,
      size,
      storedSize,
      offset,
      metadata: {
        kind: "phar-entry",
        index,
        compression: COMPRESSIONS.get(flags & COMPRESSION_MASK) ?? "unknown",
        flags,
        permissions: flags & PERMISSION_MASK,
        modified_utc: `${new Date(time * 1000).toISOString().slice(0, 19)}Z`,
        crc32: crc32.toString(16).padStart(8, "0"),
        serialized_metadata: cursor.range("member metadata"),
      },
    });
    offset += storedSize;
  }
  return records;
};

const unavailableReason = (
  { size, storedSize, offset, metadata }: ManifestRecord,
  contentsEnd: number,
): string | undefined => {
  if (offset + storedSize > contentsEnd)
    return "its stored bytes run past the end of the file";
  if (metadata.compression === "bzip2")
    return "bzip2 decompression is not supported";
  if (metadata.compression === "unknown")
    return "its compression flags are not defined";
  return metadata.compression === "none" && size !== storedSize
    ? "its stored and unpacked sizes differ without compression"
    : undefined;
};

const describeRecords = (
  records: readonly ManifestRecord[],
  contentsEnd: number,
) => {
  const claims = new MemberPathClaims();
  const names = records.map(({ name }) => {
    const text = decodeUtf8PreservingBomOrNull(name);
    const isDirectory = text?.endsWith("/") ?? false;
    return {
      text,
      isDirectory,
      path:
        text === null
          ? undefined
          : claims.claim(isDirectory ? text.slice(0, -1) : text),
    };
  });
  const fallback = claims.unusedDirectory();
  const renamed: string[] = [];
  const refused = new Map<string, number>();
  let decodedBytes = 0n;
  const entries = records.map((record, order): PharEntry => {
    const { text, isDirectory, path: claimed } = names[order]!;
    const path = claimed ?? `${fallback}/${String(order).padStart(5, "0")}.bin`;
    if (claimed === undefined) renamed.push(path);
    const unavailable = unavailableReason(record, contentsEnd);
    if (unavailable !== undefined)
      refused.set(unavailable, (refused.get(unavailable) ?? 0) + 1);
    else decodedBytes += BigInt(record.size);
    const { index, ...facts } = record.metadata;
    return {
      path,
      kind:
        isDirectory && record.size === 0 && record.storedSize === 0
          ? "directory"
          : "file",
      size: record.size,
      storedSize: record.storedSize,
      offset: record.offset,
      unavailable,
      metadata: {
        ...facts,
        index,
        stored_name: text === "" ? null : text,
        ...(text === null
          ? { stored_name_hex: record.name.toString("hex") }
          : {}),
      },
    };
  });
  const limitations = [...refused].map(
    ([reason, count]) =>
      `${String(count)} PHAR member(s) are listed without readable bytes because of this: ${reason}.`,
  );
  if (renamed.length > 0)
    limitations.push(
      `${String(renamed.length)} PHAR member(s) have a missing, repeated, conflicting, unsafe, too long or too deeply nested name and are listed by index; the first is ${renamed[0]!}.`,
    );
  return { entries, limitations, decodedBytes };
};

const signatureOrLimitation = async (
  fileSize: number,
  contentsEnd: number,
  source: PharSource,
): Promise<PharSignatureRecord | string> => {
  try {
    return await readPharSignature(fileSize, contentsEnd, source);
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    return `The PHAR signature was not read: ${cause.message}.`;
  }
};

export const parsePhar = async (
  fileSize: number,
  source: PharSource,
  { maxManifestBytes = PHAR_MAX_MANIFEST_BYTES }: PharLimits = {},
): Promise<PharLayout> => {
  const start = await findPharStubEnd(fileSize, source);
  const bytes = await readManifest(fileSize, start, source, maxManifestBytes);
  const cursor = new ManifestCursor(bytes, start + 4);
  const count = cursor.u32("member count");
  const versionOffset = cursor.offset + cursor.position;
  const version = readVersion(cursor.take(2, "API version"), versionOffset);
  const flags = cursor.u32("flags");
  const alias = cursor.take(cursor.u32("alias size"), "alias");
  const serialized = cursor.range("metadata");
  const contentsOffset = start + 4 + bytes.length;
  const records = await readRecords(cursor, count, contentsOffset, source);
  const last = records.at(-1);
  const contentsEnd =
    last === undefined ? contentsOffset : last.offset + last.storedSize;

  const issues: string[] = [];
  const unread = bytes.length - cursor.position;
  if (unread > 0)
    issues.push(
      `${String(unread)} byte(s) at the end of the PHAR manifest belong to no member.`,
    );
  let signature: PharSignatureRecord | null = null;
  if ((flags & HAS_SIGNATURE) !== 0) {
    const read = await signatureOrLimitation(fileSize, contentsEnd, source);
    if (typeof read === "string") issues.push(read);
    else signature = read;
    if (signature?.algorithm === "unknown")
      issues.push(
        `The PHAR signature type ${String(signature.type)} is not known.`,
      );
  }
  const end = signature?.range.offset ?? fileSize;
  if (end > contentsEnd)
    issues.push(
      `${String(end - contentsEnd)} byte(s) starting at offset ${String(contentsEnd)} follow the last PHAR member and belong to no member or known signature.`,
    );
  const { entries, limitations, decodedBytes } = describeRecords(
    records,
    fileSize,
  );
  return {
    entries,
    decodedBytes,
    limitations: [...limitations, ...issues],
    signature,
    metadata: {
      kind: "phar",
      file_size: fileSize,
      stub_size: start,
      manifest: { offset: start, length: bytes.length + 4 },
      api_version: version,
      flags,
      alias: alias.length === 0 ? null : alias.toString("utf8"),
      declared_file_count: count,
      serialized_metadata: serialized,
    },
  };
};
