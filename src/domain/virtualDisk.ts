import { BinaryReader } from "./binaryContainer.js";
import type { VirtualDiskBlockCounts } from "./formatMetadata/virtualDiskBlocks.js";
import { malformedInput, truncatedInput } from "./parseFailure.js";

const WINDOW_BYTES = 64 * 1024;
const LOOKUP_BLOCKS = 8192;

export interface VirtualDiskSource {
  readonly read: (offset: number, length: number) => Promise<Buffer>;
}

export interface CompressedDiskBlock {
  readonly kind: "compressed";
  readonly offset: number;
}

export type VirtualDiskBlock<
  Compressed extends CompressedDiskBlock = CompressedDiskBlock,
> =
  | { readonly kind: "unallocated" | "zero" }
  | { readonly kind: "stored"; readonly offset: number }
  | Compressed;

export interface VirtualDiskMap<
  Compressed extends CompressedDiskBlock = CompressedDiskBlock,
> {
  readonly blockSize: number;
  readonly diskSize: number;
  readonly fileSize: number;
  readonly lookup: (
    block: number,
    limit: number,
  ) => Promise<readonly VirtualDiskBlock<Compressed>[]>;
}

export const UNALLOCATED_BLOCK: VirtualDiskBlock<never> = {
  kind: "unallocated",
};
export const ZERO_BLOCK: VirtualDiskBlock<never> = { kind: "zero" };

export const unallocatedBlocks = (
  count: number,
): readonly VirtualDiskBlock<never>[] =>
  Array.from({ length: count }, () => UNALLOCATED_BLOCK);

export const requireDiskRange = (
  format: string,
  fileSize: number,
  offset: number,
  length: number,
  field: string,
): void => {
  if (offset + length <= fileSize) return;
  throw truncatedInput(
    format,
    `${format} ${field} needs ${String(length)} bytes at offset ${String(offset)}, but the file has ${String(fileSize)}`,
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

export const safeDiskNumber = (
  format: string,
  value: bigint,
  field: string,
  offset: number,
): number => {
  if (value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  throw malformedInput(format, `${format} ${field} is too large`, {
    offset,
    field,
  });
};

export class DiskTableWindow {
  #start = 0;
  #reader: BinaryReader;

  constructor(
    private readonly source: VirtualDiskSource,
    private readonly entryBytes: 4 | 8,
    private readonly little: boolean,
    private readonly format: string,
  ) {
    this.#reader = new BinaryReader(Buffer.alloc(0), little, format);
  }

  async load(at: number, tableEnd: number): Promise<number> {
    const end = this.#start + this.#reader.bytes.length;
    if (at >= this.#start && at + this.entryBytes <= end)
      return (end - at) / this.entryBytes;
    const bytes = await this.source.read(
      at,
      Math.min(WINDOW_BYTES, tableEnd - at),
    );
    this.#reader = new BinaryReader(bytes, this.little, this.format);
    this.#start = at;
    return bytes.length / this.entryBytes;
  }

  u32(at: number): number {
    return this.#reader.u32(at - this.#start);
  }

  u64(at: number): bigint {
    return this.#reader.word(at - this.#start, 64);
  }
}

export const countDiskBlocks = async (
  map: VirtualDiskMap,
  checkpoint: () => Promise<void>,
): Promise<{ counts: VirtualDiskBlockCounts; cut: number }> => {
  const { blockSize, diskSize, fileSize } = map;
  const total = Math.ceil(diskSize / blockSize);
  const counts: VirtualDiskBlockCounts = {
    total,
    stored: 0,
    compressed: 0,
    zero: 0,
    unallocated: 0,
  };
  let cut = 0;
  let unchecked = LOOKUP_BLOCKS;
  for (let index = 0; index < total;) {
    if (unchecked >= LOOKUP_BLOCKS) {
      await checkpoint();
      unchecked = 0;
    }
    const blocks = await map.lookup(
      index,
      Math.min(LOOKUP_BLOCKS, total - index),
    );
    for (const block of blocks) {
      counts[block.kind] += 1;
      if (
        block.kind === "stored" &&
        block.offset + Math.min(blockSize, diskSize - index * blockSize) >
          fileSize
      )
        cut += 1;
      index += 1;
    }
    unchecked += blocks.length;
  }
  return { counts, cut };
};
