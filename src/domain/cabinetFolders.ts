import { BinaryReader } from "./binaryContainer.js";
import type { CabinetCompression } from "./formatMetadata/cabinetMetadata.js";
import { decodeLimit, malformedInput } from "./parseFailure.js";

export const CABINET_FORMAT = "cabinet";
export const CABINET_BLOCK_COUNT_LIMIT = "cabinet.data_blocks";
export const CABINET_BLOCK_BYTES = 32_768;
export const CABINET_BLOCK_HEADER_BYTES = 8;
const MAX_STORED_BLOCK_BYTES = CABINET_BLOCK_BYTES + 6_144;
const MAX_BLOCKS = 1_048_576;
const WINDOW_BYTES = 64 * 1024;
const CODECS = ["none", "mszip", "quantum", "lzx"] as const;

export interface CabinetSource {
  readonly read: (offset: number, length: number) => Promise<Buffer>;
  readonly checkpoint: () => Promise<void>;
}

export interface CabinetLimits {
  readonly maxBlocks?: number;
}

export interface CabinetFolderRecord {
  readonly index: number;
  readonly offset: number;
  readonly blocks: number;
  readonly codec: number;
}

export interface CabinetFolder {
  readonly index: number;
  readonly offset: number;
  readonly storedEnd: number;
  readonly decodedSize: number;
  readonly compression: CabinetCompression;
  readonly blockReserve: number;
  readonly issue: string | undefined;
}

export interface CabinetBlock {
  readonly checksum: number;
  readonly storedSize: number;
  readonly size: number;
}

export const cabinetReader = (bytes: Buffer): BinaryReader =>
  new BinaryReader(bytes, true, CABINET_FORMAT);

export const readCabinetBlock = (bytes: Buffer): CabinetBlock => {
  const header = cabinetReader(bytes);
  return {
    checksum: header.u32(0),
    storedSize: header.u16(4),
    size: header.u16(6),
  };
};

const xorWords = (bytes: Buffer, seed: number): number => {
  let sum = seed;
  const words = bytes.length - (bytes.length % 4);
  const reader = cabinetReader(bytes);
  for (let at = 0; at < words; at += 4) sum ^= reader.u32(at);
  let tail = 0;
  for (const byte of bytes.subarray(words)) tail = (tail << 8) | byte;
  return (sum ^ tail) >>> 0;
};

export const cabinetBlockChecksum = (header: Buffer, stored: Buffer): number =>
  xorWords(header.subarray(4, CABINET_BLOCK_HEADER_BYTES), xorWords(stored, 0));

class HeaderWindow {
  #start = 0;
  #bytes: Buffer = Buffer.alloc(0);

  constructor(
    private readonly fileSize: number,
    private readonly source: CabinetSource,
  ) {}

  async blockHeader(offset: number): Promise<Buffer | undefined> {
    if (offset + CABINET_BLOCK_HEADER_BYTES > this.fileSize) return undefined;
    let at = offset - this.#start;
    if (at < 0 || at + CABINET_BLOCK_HEADER_BYTES > this.#bytes.length) {
      this.#bytes = await this.source.read(
        offset,
        Math.min(WINDOW_BYTES, this.fileSize - offset),
      );
      this.#start = offset;
      at = 0;
    }
    return this.#bytes.subarray(at, at + CABINET_BLOCK_HEADER_BYTES);
  }
}

const blockIssue = (
  block: CabinetBlock | undefined,
  dataStart: number,
  fileSize: number,
  compression: CabinetCompression,
): string | undefined => {
  if (block === undefined || dataStart + block.storedSize > fileSize)
    return "its data blocks run past the end of the file";
  if (block.size === 0)
    return "its last data block continues in another cabinet";
  if (
    block.size > CABINET_BLOCK_BYTES ||
    block.storedSize > MAX_STORED_BLOCK_BYTES ||
    (compression === "none" && block.storedSize !== block.size)
  )
    return "it has a data block with an invalid size";
  return undefined;
};

export const readCabinetFolders = async (
  {
    records,
    blockReserve,
  }: {
    readonly records: readonly CabinetFolderRecord[];
    readonly blockReserve: number;
  },
  fileSize: number,
  source: CabinetSource,
  { maxBlocks = MAX_BLOCKS }: CabinetLimits,
): Promise<readonly CabinetFolder[]> => {
  const blocks = records.reduce((sum, record) => sum + record.blocks, 0);
  if (blocks > maxBlocks)
    throw decodeLimit(
      CABINET_FORMAT,
      `Cabinet declares ${String(blocks)} data blocks, more than the ${String(maxBlocks)}-block allowance`,
      {
        name: CABINET_BLOCK_COUNT_LIMIT,
        maximum: maxBlocks,
        required: blocks,
      },
    );
  const window = new HeaderWindow(fileSize, source);
  const folders: CabinetFolder[] = [];
  let previousEnd = 0;
  let visited = 0;
  for (const record of [...records].sort((a, b) => a.offset - b.offset)) {
    if (record.blocks > 0 && record.offset < previousEnd)
      throw malformedInput(
        CABINET_FORMAT,
        `Cabinet folder ${String(record.index)} overlaps the data of another folder`,
        { offset: record.offset, field: "folder_data_offset" },
      );
    const compression = CODECS[record.codec & 0xf] ?? "unknown";
    let position = record.offset;
    let decodedSize = 0;
    let issue: string | undefined;
    for (let index = 0; index < record.blocks; index++) {
      if (visited++ % 256 === 0) await source.checkpoint();
      const header = await window.blockHeader(position);
      const block = header && readCabinetBlock(header);
      const dataStart = position + CABINET_BLOCK_HEADER_BYTES + blockReserve;
      issue = blockIssue(block, dataStart, fileSize, compression);
      if (block === undefined) break;
      if (issue !== undefined) {
        if (block.size === 0) position = dataStart + block.storedSize;
        break;
      }
      position = dataStart + block.storedSize;
      decodedSize += block.size;
    }
    if (record.blocks > 0) previousEnd = position;
    folders.push({
      index: record.index,
      offset: record.offset,
      storedEnd: position,
      decodedSize,
      compression,
      blockReserve,
      issue,
    });
  }
  return folders.sort((a, b) => a.index - b.index);
};
