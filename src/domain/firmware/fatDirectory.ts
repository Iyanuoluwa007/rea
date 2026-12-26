import { FAT_ENTRY_BYTES, fatFields } from "./fatImage.js";

const END_OF_DIRECTORY = 0x00;
const DELETED = 0xe5;
const ESCAPED_E5 = 0x05;
const VOLUME_LABEL = 0x08;
const DIRECTORY = 0x10;
const LONG_NAME = 0x0f;
const ATTRIBUTE_MASK = 0x3f;
const LAST_LONG_ENTRY = 0x40;
const MAXIMUM_LONG_ENTRIES = 20;
const LOWERCASE_BASE = 0x08;
const LOWERCASE_EXTENSION = 0x10;

export interface FatRecord {
  readonly offset: number;
  readonly name: Buffer;
  readonly label: boolean;
  readonly directory: boolean;
  readonly attributes: number;
  readonly firstCluster: number;
  readonly size: number;
  readonly modified: number;
}

interface PendingLongName {
  readonly checksum: number;
  readonly parts: Buffer[];
  next: number;
}

const shortNameChecksum = (name: Buffer): number =>
  name.reduce((sum, byte) => (((sum & 1) << 7) + (sum >>> 1) + byte) & 0xff, 0);

const withoutPadding = (bytes: Buffer): Buffer => {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0x20) end -= 1;
  return bytes.subarray(0, end);
};

const lowercased = (bytes: Buffer, lowercase: boolean): Buffer =>
  lowercase
    ? Buffer.from(
        bytes.map((byte) => (byte >= 0x41 && byte <= 0x5a ? byte + 32 : byte)),
      )
    : bytes;

const shortName = (entry: Buffer, label: boolean): Buffer => {
  const stored = Buffer.from(entry.subarray(0, 11));
  if (stored[0] === ESCAPED_E5) stored[0] = DELETED;
  if (label) return withoutPadding(stored);
  const base = lowercased(
    withoutPadding(stored.subarray(0, 8)),
    (entry[12]! & LOWERCASE_BASE) !== 0,
  );
  const extension = lowercased(
    withoutPadding(stored.subarray(8)),
    (entry[12]! & LOWERCASE_EXTENSION) !== 0,
  );
  return extension.length === 0
    ? base
    : Buffer.concat([base, Buffer.from("."), extension]);
};

export class FatDirectoryParser {
  #longName: PendingLongName | undefined;
  ended = false;

  constructor(private readonly wideClusters: boolean) {}

  *records(block: Buffer, blockOffset: number): Generator<FatRecord> {
    for (
      let at = 0;
      at + FAT_ENTRY_BYTES <= block.length && !this.ended;
      at += FAT_ENTRY_BYTES
    ) {
      const entry = block.subarray(at, at + FAT_ENTRY_BYTES);
      const first = entry[0]!;
      if (first === END_OF_DIRECTORY) {
        this.ended = true;
        return;
      }
      const attributes = entry[11]!;
      if (first === DELETED) this.#longName = undefined;
      else if ((attributes & ATTRIBUTE_MASK) === LONG_NAME)
        this.#addLongName(entry);
      else yield this.#record(entry, blockOffset + at, attributes);
    }
  }

  #addLongName(entry: Buffer): void {
    const order = entry[0]!;
    const checksum = entry[13]!;
    const index = order & ~LAST_LONG_ENTRY;
    if ((order & LAST_LONG_ENTRY) !== 0)
      this.#longName =
        index >= 1 && index <= MAXIMUM_LONG_ENTRIES
          ? { checksum, parts: [], next: index }
          : undefined;
    const pending = this.#longName;
    if (pending === undefined) return;
    if (pending.next !== index || pending.checksum !== checksum) {
      this.#longName = undefined;
      return;
    }
    pending.parts.unshift(
      Buffer.concat([
        entry.subarray(1, 11),
        entry.subarray(14, 26),
        entry.subarray(28, 32),
      ]),
    );
    pending.next -= 1;
  }

  #record(entry: Buffer, offset: number, attributes: number): FatRecord {
    const pending = this.#longName;
    this.#longName = undefined;
    const label = (attributes & VOLUME_LABEL) !== 0;
    const fields = fatFields(entry);
    const high = this.wideClusters ? fields.u16(20) : 0;
    return {
      offset,
      name:
        (label ? undefined : completeLongName(pending, entry)) ??
        shortName(entry, label),
      label,
      directory: (attributes & DIRECTORY) !== 0,
      attributes,
      firstCluster: high * 0x1_0000 + fields.u16(26),
      size: fields.u32(28),
      modified: fields.u32(22),
    };
  }
}

const completeLongName = (
  pending: PendingLongName | undefined,
  entry: Buffer,
): Buffer | undefined => {
  if (
    pending?.next !== 0 ||
    pending.checksum !== shortNameChecksum(entry.subarray(0, 11))
  )
    return undefined;
  const text = Buffer.concat(pending.parts).toString("utf16le");
  const end = text.indexOf("\0");
  const name = end < 0 ? text : text.slice(0, end);
  return name === "" || /\p{Surrogate}/u.test(name)
    ? undefined
    : Buffer.from(name);
};

export const fatTimestamp = (packed: number): string | null => {
  const time = packed & 0xffff;
  const date = packed >>> 16;
  const month = ((date >> 5) & 0xf) - 1;
  const day = date & 0x1f;
  const hour = time >> 11;
  const minute = (time >> 5) & 0x3f;
  const second = (time & 0x1f) * 2;
  const at = new Date(
    Date.UTC(1980 + (date >> 9), month, day, hour, minute, second),
  );
  const valid =
    at.getUTCMonth() === month &&
    at.getUTCDate() === day &&
    at.getUTCHours() === hour &&
    at.getUTCMinutes() === minute &&
    at.getUTCSeconds() === second;
  return valid ? at.toISOString().slice(0, 19) : null;
};
