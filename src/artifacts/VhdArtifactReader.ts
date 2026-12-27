import type { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { isAborted } from "../domain/analysisErrorCore.js";
import type { VhdMetadata } from "../domain/formatMetadata/vhdMetadata.js";
import {
  parseVhd,
  VHD_FORMAT,
  VHD_SECTOR_BYTES,
  VHD_UNUSED_BLOCK,
  vhdReader,
  type VhdBlocks,
  type VhdLayout,
} from "../domain/vhd.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  admitArtifactExpansion,
  ArtifactEntryContentUnavailable,
  type ArtifactEntry,
  type ArtifactReaderFailure,
} from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  decodedArtifactMemberSource,
  type ArtifactMemberLifecycle,
  type DecodedMemberReadState,
} from "./OwnedArtifactStream.js";
import {
  PositionalArtifactReader,
  positionalParseFailure,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

const DISK_PATH = "disk.img";
const OUTPUT_BYTES = 256 * 1024;
const TABLE_WINDOW_BYTES = 64 * 1024;
const SMALL_BLOCK_BYTES = 64 * 1024;

type ExactRead = ReturnType<typeof createExactArtifactRead>;

export class VhdArtifactReader extends PositionalArtifactReader<
  VhdMetadata,
  ArtifactEntry
> {
  override readonly format = VHD_FORMAT;
  protected override readonly malformedEntryLabel = "VHD disk";
  #layout: VhdLayout | undefined;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
  ) {
    super(path, "VHD", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<VhdMetadata, ArtifactEntry>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    let layout: VhdLayout;
    try {
      layout = await parseVhd(initial.size, {
        read: createExactArtifactRead(
          this.format,
          handle,
          initial.size,
          signal,
        ),
        checkpoint: async () => {
          await setImmediate();
          this.assertOpen(signal);
        },
      });
    } catch (cause: unknown) {
      throw positionalParseFailure(cause, new Map(), signal);
    }
    const { blocks, limitations, metadata, unavailable } = layout;
    if (unavailable === undefined)
      admitArtifactExpansion(
        metadata.disk_size,
        initial.size,
        this.expandedBytes,
      );
    this.#layout = layout;
    return {
      entries: [
        {
          path: DISK_PATH,
          kind: "file",
          declaredSize: metadata.disk_size,
          compressedSize: null,
          byteOffset: blocks === null ? 0 : null,
          executable: false,
          encrypted: false,
          declaredIntegrity: null,
          unpacked: false,
          limitations:
            unavailable === undefined
              ? []
              : [`Disk bytes are unavailable: ${unavailable}.`],
          adapterKey: `${this.format}:${DISK_PATH}`,
        },
      ],
      coverage: {
        status: limitations.length === 0 ? "complete" : "unknown",
        limitations,
      },
      formatMetadata: metadata,
    };
  }

  protected override contentRefusal(
    entry: ArtifactEntry,
  ): ArtifactReaderFailure | undefined {
    const reason = this.#layout?.unavailable;
    return reason === undefined
      ? super.contentRefusal(entry)
      : new ArtifactEntryContentUnavailable(
          `VHD disk ${entry.path} cannot be read: ${reason}`,
          `Disk bytes are unavailable: ${reason}.`,
        );
  }

  protected override entrySource(
    entry: ArtifactEntry,
    { handle, initial }: StableRegularFileDescriptor,
    member: ArtifactMemberLifecycle,
  ): Readable | undefined {
    const blocks = this.#layout?.blocks;
    if (blocks === null || blocks === undefined) return undefined;
    const read = createExactArtifactRead(
      this.format,
      handle,
      initial.size,
      () => {
        if (isAborted(member.signal))
          throw member.cancellationFailure(member.signal.reason);
      },
    );
    return decodedArtifactMemberSource(member, (onStateChange) =>
      diskBytes(blocks, entry.declaredSize!, read, onStateChange),
    );
  }
}

async function* diskBytes(
  blocks: VhdBlocks,
  diskSize: number,
  read: ExactRead,
  onStateChange: (state: DecodedMemberReadState) => void,
): AsyncGenerator<Buffer> {
  const disk = new BlockReader(blocks, diskSize, read);
  try {
    for (let start = 0; start < diskSize; start += OUTPUT_BYTES) {
      onStateChange("pending");
      const output = Buffer.alloc(Math.min(OUTPUT_BYTES, diskSize - start));
      if (!(await disk.fill(output, start))) await setImmediate();
      onStateChange("idle");
      yield output;
    }
  } catch (cause: unknown) {
    onStateChange("failed");
    throw cause;
  }
}

class BlockReader {
  #table = vhdReader(Buffer.alloc(0));
  #tableStart = 0;
  #block = -1;
  #dataOffset: number | undefined;
  #bitmap: Buffer = Buffer.alloc(0);
  #small: Buffer | undefined;
  #storedOffset = -1;

  constructor(
    private readonly blocks: VhdBlocks,
    private readonly diskSize: number,
    private readonly read: ExactRead,
  ) {}

  async fill(output: Buffer, start: number): Promise<boolean> {
    const { blockSize } = this.blocks;
    let touched = false;
    for (let done = 0; done < output.length;) {
      const position = start + done;
      const block = Math.floor(position / blockSize);
      const within = position - block * blockSize;
      const length = Math.min(output.length - done, blockSize - within);
      await this.#select(block);
      if (this.#dataOffset !== undefined) {
        touched = true;
        await this.#copy(output.subarray(done, done + length), within);
      }
      done += length;
    }
    return touched;
  }

  async #select(block: number): Promise<void> {
    if (block === this.#block) return;
    const { bitmapBytes, blockSize, tableOffset } = this.blocks;
    const entry = block * 4;
    if (
      entry < this.#tableStart ||
      entry >= this.#tableStart + this.#table.bytes.length
    ) {
      const tableBytes = Math.ceil(this.diskSize / blockSize) * 4;
      this.#table = vhdReader(
        await this.read(
          tableOffset + entry,
          Math.min(TABLE_WINDOW_BYTES, tableBytes - entry),
        ),
      );
      this.#tableStart = entry;
    }
    const sector = this.#table.u32(entry - this.#tableStart);
    this.#block = block;
    if (sector === VHD_UNUSED_BLOCK) {
      this.#dataOffset = undefined;
      return;
    }
    const offset = sector * VHD_SECTOR_BYTES;
    this.#dataOffset = offset + bitmapBytes;
    if (offset === this.#storedOffset) return;
    const small = blockSize <= SMALL_BLOCK_BYTES;
    const stored = await this.read(
      offset,
      bitmapBytes + (small ? blockSize : 0),
    );
    this.#storedOffset = offset;
    this.#bitmap = stored.subarray(0, bitmapBytes);
    this.#small = small ? stored.subarray(bitmapBytes) : undefined;
  }

  async #copy(target: Buffer, within: number): Promise<void> {
    const stored = (at: number): boolean => {
      const sector = Math.floor((within + at) / VHD_SECTOR_BYTES);
      return (this.#bitmap[sector >> 3]! & (0x80 >> (sector & 7))) !== 0;
    };
    for (let at = 0; at < target.length;) {
      const present = stored(at);
      let end = at + VHD_SECTOR_BYTES;
      while (end < target.length && stored(end) === present)
        end += VHD_SECTOR_BYTES;
      end = Math.min(end, target.length);
      if (present && this.#small !== undefined)
        this.#small.copy(target, at, within + at, within + end);
      else if (present)
        await this.read(
          this.#dataOffset! + within + at,
          end - at,
          target.subarray(at, end),
        );
      at = end;
    }
  }
}
