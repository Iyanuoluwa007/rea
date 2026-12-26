import type {
  FilesystemImageRecord,
  FilesystemImageSource,
} from "../filesystemImage.js";
import {
  CRAMFS_BLOCK_BYTES,
  CRAMFS_INODE_BYTES,
  cramfsDirectoryRecords,
  cramfsFields,
  cramfsMalformed,
  cramfsNode,
  cramfsRootOffset,
  type CramfsNode,
  type CramfsSuperblock,
} from "./cramfsImage.js";

const UNCOMPRESSED_BLOCK = 0x8000_0000;
const DIRECT_POINTER = 0x4000_0000;
const POINTER_MASK = 0x3fff_ffff;
const LONGEST_STORED_BLOCK_BYTES = 2 * CRAMFS_BLOCK_BYTES;

export interface CramfsBlock {
  readonly kind: "hole" | "stored" | "compressed";
  readonly offset: number;
  readonly storedBytes: number;
  readonly length: number;
}

export class CramfsVolume {
  readonly #listed = new Set<number>();

  constructor(
    readonly superblock: CramfsSuperblock,
    private readonly source: FilesystemImageSource,
  ) {}

  root(): Promise<CramfsNode> {
    return this.node(cramfsRootOffset(this.superblock));
  }

  async node(offset: number): Promise<CramfsNode> {
    return cramfsNode(
      await this.read(offset, CRAMFS_INODE_BYTES, "inode"),
      offset,
      this.superblock.little,
    );
  }

  async *records(directory: CramfsNode): AsyncGenerator<FilesystemImageRecord> {
    const { dataOffset, size } = directory;
    if (size === 0) return;
    if (this.#listed.has(dataOffset))
      throw cramfsMalformed(
        `the directory data at byte ${String(dataOffset)} is already listed at another path`,
        directory.offset,
        "offset",
      );
    this.#listed.add(dataOffset);
    yield* cramfsDirectoryRecords(
      await this.read(dataOffset, size, "directory data"),
      directory,
      this.superblock.little,
    );
  }

  async *blocks(file: CramfsNode): AsyncGenerator<CramfsBlock> {
    const count = Math.ceil(file.size / CRAMFS_BLOCK_BYTES);
    if (count === 0) return;
    const tableBytes = count * 4;
    this.source.chargeMapping(tableBytes);
    const table = cramfsFields(
      await this.read(file.dataOffset, tableBytes, "block pointers"),
      this.superblock.little,
    );
    let start = file.dataOffset + tableBytes;
    for (let index = 0; index < count; index += 1) {
      const length = Math.min(
        CRAMFS_BLOCK_BYTES,
        file.size - index * CRAMFS_BLOCK_BYTES,
      );
      const { block, end } = await this.#block(
        table.u32(index * 4),
        start,
        length,
      );
      const limit =
        block.kind === "stored" ? length : LONGEST_STORED_BLOCK_BYTES;
      if (block.storedBytes < 0 || block.storedBytes > limit)
        throw cramfsMalformed(
          `block ${String(index)} of the file at byte ${String(file.offset)} has a stored size of ${String(block.storedBytes)} bytes`,
          file.dataOffset + index * 4,
          "block_pointer",
        );
      this.#assertPresent(block.offset, block.storedBytes, "file data");
      yield block.storedBytes === 0 ? { ...block, kind: "hole" } : block;
      start = end;
    }
  }

  async read(offset: number, length: number, what: string): Promise<Buffer> {
    this.#assertPresent(offset, length, what);
    return this.source.read(offset, length);
  }

  async #block(
    pointer: number,
    start: number,
    length: number,
  ): Promise<{ readonly block: CramfsBlock; readonly end: number }> {
    if (!this.superblock.extendedPointers)
      return {
        block: {
          kind: "compressed",
          offset: start,
          storedBytes: pointer - start,
          length,
        },
        end: pointer,
      };
    const uncompressed = (pointer & UNCOMPRESSED_BLOCK) !== 0;
    const kind = uncompressed ? "stored" : "compressed";
    const target = pointer & POINTER_MASK;
    if ((pointer & DIRECT_POINTER) === 0)
      return {
        block: { kind, offset: start, storedBytes: target - start, length },
        end: target,
      };
    const direct = target * 4;
    if (uncompressed)
      return {
        block: { kind, offset: direct, storedBytes: length, length },
        end: direct + CRAMFS_BLOCK_BYTES,
      };
    const storedBytes = cramfsFields(
      await this.read(direct, 2, "block length"),
      this.superblock.little,
    ).u16(0);
    return {
      block: { kind, offset: direct + 2, storedBytes, length },
      end: direct + 2 + storedBytes,
    };
  }

  #assertPresent(offset: number, length: number, what: string): void {
    if (offset + length > this.source.fileSize)
      throw cramfsMalformed(
        `${what} at byte ${String(offset)} is past the ${String(this.source.fileSize)} available image bytes`,
        offset,
        "offset",
      );
  }
}
