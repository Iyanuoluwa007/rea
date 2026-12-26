import { BinaryReader } from "./binaryContainer.js";
import type { PharSignature } from "./formatMetadata/pharMetadata.js";
import { malformedInput, truncatedInput } from "./parseFailure.js";

export const PHAR_FORMAT = "phar";
const HALT_TOKEN = Buffer.from("__HALT_COMPILER();");
const CLOSING_TAG_BYTES = 5;
const SIGNATURE_MAGIC = "GBMB";
export const PHAR_SIGNATURE_TRAILER_BYTES = 8;
const SCAN_BYTES = 1024 * 1024;
const MANIFEST_PROBE_BYTES = 22;
const MIN_ENTRY_BYTES = 28;

export interface PharSource {
  readonly read: (offset: number, length: number) => Promise<Buffer>;
  readonly checkpoint: () => Promise<void>;
}

const HASHES: ReadonlyMap<
  number,
  { readonly algorithm: PharSignature["algorithm"]; readonly bytes?: number }
> = new Map([
  [1, { algorithm: "md5", bytes: 16 }],
  [2, { algorithm: "sha1", bytes: 20 }],
  [3, { algorithm: "sha256", bytes: 32 }],
  [4, { algorithm: "sha512", bytes: 64 }],
  [0x10, { algorithm: "openssl-sha1" }],
  [0x11, { algorithm: "openssl-sha256" }],
  [0x12, { algorithm: "openssl-sha512" }],
]);

export const pharReader = (bytes: Buffer): BinaryReader =>
  new BinaryReader(bytes, true, PHAR_FORMAT);

const closingTagBytes = (after: Buffer): number => {
  const text = after.toString("latin1", 0, CLOSING_TAG_BYTES);
  return /^[ \n]\?>(?:\r\n|\n)?/u.exec(text)?.[0].length ?? 0;
};

const stubEndIn = (bytes: Buffer): number | undefined => {
  const at = bytes.indexOf(HALT_TOKEN);
  if (at < 0) return undefined;
  const end = at + HALT_TOKEN.length;
  return end + closingTagBytes(bytes.subarray(end));
};

const startsManifest = (bytes: Buffer): boolean => {
  if (bytes.length < MANIFEST_PROBE_BYTES) return false;
  const reader = pharReader(bytes);
  const room = reader.u32(0) - (MANIFEST_PROBE_BYTES - 4);
  return (
    bytes[8]! >> 4 === 1 &&
    (bytes[9]! & 0xf) === 0 &&
    room >= 0 &&
    reader.u32(4) * MIN_ENTRY_BYTES <= room &&
    reader.u32(14) <= room
  );
};

const hasSignatureTrailer = (suffix: Uint8Array): boolean => {
  if (suffix.length < PHAR_SIGNATURE_TRAILER_BYTES) return false;
  const trailer = Buffer.from(suffix.subarray(-PHAR_SIGNATURE_TRAILER_BYTES));
  return (
    trailer.toString("latin1", 4) === SIGNATURE_MAGIC &&
    HASHES.has(pharReader(trailer).u32(0))
  );
};

export const recognizePhar = (
  prefix: Buffer,
  suffix: Uint8Array | undefined,
): "phar" | "needs-suffix" | undefined => {
  if (
    !prefix.includes("<?") ||
    !/<\?(?:php|=|\s)/iu.test(prefix.toString("latin1"))
  )
    return undefined;
  const stubEnd = stubEndIn(prefix);
  if (stubEnd !== undefined && startsManifest(prefix.subarray(stubEnd)))
    return "phar";
  if (suffix === undefined) return "needs-suffix";
  return hasSignatureTrailer(suffix) ? "phar" : undefined;
};

export const findPharStubEnd = async (
  fileSize: number,
  source: PharSource,
): Promise<number> => {
  const overlap = HALT_TOKEN.length + CLOSING_TAG_BYTES;
  for (let offset = 0; offset < fileSize; offset += SCAN_BYTES) {
    await source.checkpoint();
    const window = await source.read(
      offset,
      Math.min(SCAN_BYTES + overlap, fileSize - offset),
    );
    const end = stubEndIn(window);
    if (end !== undefined) return offset + end;
  }
  throw malformedInput(
    PHAR_FORMAT,
    "PHAR has no __HALT_COMPILER(); token before its manifest",
    { offset: 0, field: "stub" },
  );
};

export type PharSignatureRecord = Omit<PharSignature, "digest_matches">;

export const readPharSignature = async (
  fileSize: number,
  contentsEnd: number,
  source: PharSource,
): Promise<PharSignatureRecord> => {
  const truncated = (field: string, requiredBytes: number): Error =>
    truncatedInput(
      PHAR_FORMAT,
      `PHAR ${field} needs ${String(requiredBytes)} bytes at offset ${String(contentsEnd)}, but the file has ${String(fileSize)}`,
      {
        offset: contentsEnd,
        field,
        extent: {
          availableBytes: Math.max(0, fileSize - contentsEnd),
          requiredBytes,
        },
      },
    );
  const room = fileSize - contentsEnd;
  if (room < PHAR_SIGNATURE_TRAILER_BYTES)
    throw truncated("signature", PHAR_SIGNATURE_TRAILER_BYTES);
  const trailer = await source.read(
    fileSize - PHAR_SIGNATURE_TRAILER_BYTES,
    PHAR_SIGNATURE_TRAILER_BYTES,
  );
  if (trailer.toString("latin1", 4) !== SIGNATURE_MAGIC)
    throw malformedInput(
      PHAR_FORMAT,
      "PHAR declares a signature, but the file does not end with GBMB",
      { offset: fileSize - 4, field: "signature" },
    );
  const type = pharReader(trailer).u32(0);
  const known = HASHES.get(type);
  const lengthField = known !== undefined && known.bytes === undefined ? 4 : 0;
  const tail = PHAR_SIGNATURE_TRAILER_BYTES + lengthField;
  let length = known?.bytes ?? 0;
  if (lengthField > 0) {
    if (room < tail) throw truncated("signature", tail);
    length = pharReader(await source.read(fileSize - tail, 4)).u32(0);
  }
  if (length > room - tail) throw truncated("signature", length + tail);
  const start = fileSize - tail - length;
  return {
    algorithm: known?.algorithm ?? "unknown",
    type,
    range: { offset: start, length: length + tail },
    value_hex: (await source.read(start, Math.min(length, 4096))).toString(
      "hex",
    ),
  };
};
