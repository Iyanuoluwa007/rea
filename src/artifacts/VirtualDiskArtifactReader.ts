import type { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { isAborted } from "../domain/analysisErrorCore.js";
import type { ArtifactFormatMetadata } from "../domain/artifactFormatMetadata.js";
import type { VirtualDiskBlockCounts } from "../domain/formatMetadata/virtualDiskBlocks.js";
import {
  countDiskBlocks,
  type CompressedDiskBlock,
  type VirtualDiskMap,
  type VirtualDiskSource,
} from "../domain/virtualDisk.js";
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
const PAGE_BYTES = 4096;
const CACHED_PAGES = 1024;

type ExactRead = ReturnType<typeof createExactArtifactRead>;
export type DiskBytesLoader = (
  offset: number,
  length: number,
) => Promise<Buffer>;

export interface VirtualDiskLayout<
  Metadata extends ArtifactFormatMetadata,
  Compressed extends CompressedDiskBlock,
> {
  readonly diskSize: number;
  readonly encrypted: boolean;
  readonly unavailable: string | undefined;
  readonly limitations: readonly string[];
  readonly metadata: (counts: VirtualDiskBlockCounts | null) => Metadata;
  readonly map: (source: VirtualDiskSource) => VirtualDiskMap<Compressed>;
  readonly decode?: (
    block: Compressed,
    index: number,
    load: DiskBytesLoader,
  ) => Promise<Buffer | undefined>;
}

export abstract class VirtualDiskArtifactReader<
  Metadata extends ArtifactFormatMetadata,
  Compressed extends CompressedDiskBlock = never,
> extends PositionalArtifactReader<Metadata, ArtifactEntry> {
  protected abstract readonly blockName: string;
  #layout: VirtualDiskLayout<Metadata, Compressed> | undefined;

  constructor(
    path: string,
    label: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
  ) {
    super(path, label, admitted);
  }

  protected abstract parse(
    fileSize: number,
    source: VirtualDiskSource,
  ): Promise<VirtualDiskLayout<Metadata, Compressed>>;

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<Metadata, ArtifactEntry>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const source = {
      read: createExactArtifactRead(this.format, handle, initial.size, signal),
    };
    const parsed = async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        return await work();
      } catch (cause: unknown) {
        throw positionalParseFailure(cause, new Map(), signal);
      }
    };
    const layout = await parsed(() => this.parse(initial.size, source));
    const { diskSize, unavailable } = layout;
    const limitations = [...layout.limitations];
    let counts: VirtualDiskBlockCounts | null = null;
    if (unavailable === undefined) {
      admitArtifactExpansion(diskSize, initial.size, this.expandedBytes);
      const counted = await parsed(() =>
        countDiskBlocks(layout.map(source), async () => {
          await setImmediate();
          this.assertOpen(signal);
        }),
      );
      counts = counted.counts;
      if (counted.cut > 0)
        limitations.push(
          `${String(counted.cut)} ${this.blockName}(s) are cut off by the end of the file; their missing bytes read as 0.`,
        );
    } else limitations.push(`The disk contents are not read: ${unavailable}.`);
    this.#layout = layout;
    return {
      entries: [
        {
          path: DISK_PATH,
          kind: "file",
          declaredSize: diskSize,
          compressedSize: null,
          byteOffset: null,
          executable: false,
          encrypted: layout.encrypted,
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
      formatMetadata: layout.metadata(counts),
    };
  }

  protected override contentRefusal(
    entry: ArtifactEntry,
  ): ArtifactReaderFailure | undefined {
    const reason = this.#layout?.unavailable;
    return reason === undefined
      ? super.contentRefusal(entry)
      : new ArtifactEntryContentUnavailable(
          `${this.format} disk ${entry.path} cannot be read: ${reason}`,
          `Disk bytes are unavailable: ${reason}.`,
        );
  }

  protected override entrySource(
    _entry: ArtifactEntry,
    { handle, initial }: StableRegularFileDescriptor,
    member: ArtifactMemberLifecycle,
  ): Readable | undefined {
    const layout = this.#layout;
    if (layout === undefined) return undefined;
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
      diskBytes(
        new DiskBlockReader(layout, read, this.blockName),
        layout.diskSize,
        onStateChange,
      ),
    );
  }
}

interface DiskFiller {
  readonly fill: (output: Buffer, start: number) => Promise<void>;
}

async function* diskBytes(
  disk: DiskFiller,
  diskSize: number,
  onStateChange: (state: DecodedMemberReadState) => void,
): AsyncGenerator<Buffer> {
  try {
    for (let start = 0; start < diskSize; start += OUTPUT_BYTES) {
      onStateChange("pending");
      const output = Buffer.alloc(Math.min(OUTPUT_BYTES, diskSize - start));
      await disk.fill(output, start);
      await setImmediate();
      onStateChange("idle");
      yield output;
    }
  } catch (cause: unknown) {
    onStateChange("failed");
    throw cause;
  }
}

class PageCache {
  readonly #pages = new Map<number, Buffer>();

  constructor(
    private readonly read: ExactRead,
    private readonly fileSize: number,
  ) {}

  async fill(target: Buffer, offset: number): Promise<void> {
    if (target.length >= PAGE_BYTES) {
      await this.read(offset, target.length, target);
      return;
    }
    for (let done = 0; done < target.length;) {
      const position = offset + done;
      const page = Math.floor(position / PAGE_BYTES);
      const bytes = this.#pages.get(page) ?? (await this.#load(page));
      done += bytes.copy(target, done, position - page * PAGE_BYTES);
    }
  }

  async #load(page: number): Promise<Buffer> {
    const start = page * PAGE_BYTES;
    const bytes = await this.read(
      start,
      Math.min(PAGE_BYTES, this.fileSize - start),
    );
    if (this.#pages.size === CACHED_PAGES)
      this.#pages.delete(this.#pages.keys().next().value!);
    this.#pages.set(page, bytes);
    return bytes;
  }
}

class DiskBlockReader<
  Metadata extends ArtifactFormatMetadata,
  Compressed extends CompressedDiskBlock,
> implements DiskFiller {
  readonly #map: VirtualDiskMap<Compressed>;
  readonly #pages: PageCache;
  #decodedOffset = -1;
  #decoded: Buffer = Buffer.alloc(0);
  #runOffset = 0;
  #run: Buffer = Buffer.alloc(0);

  constructor(
    private readonly layout: VirtualDiskLayout<Metadata, Compressed>,
    read: ExactRead,
    private readonly blockName: string,
  ) {
    this.#map = layout.map({ read });
    this.#pages = new PageCache(read, this.#map.fileSize);
  }

  async fill(output: Buffer, start: number): Promise<void> {
    const { blockSize } = this.#map;
    const last = Math.floor((start + output.length - 1) / blockSize);
    let done = 0;
    for (let index = Math.floor(start / blockSize); index <= last;)
      for (const block of await this.#map.lookup(index, last - index + 1)) {
        const within = start + done - index * blockSize;
        const length = Math.min(output.length - done, blockSize - within);
        if (block.kind === "stored") {
          if (!this.#extend(output, done, block.offset + within, length)) {
            await this.#flush();
            this.#runOffset = block.offset + within;
            this.#run = output.subarray(done, done + length);
          }
        } else if (block.kind === "compressed")
          (await this.#decode(block, index)).copy(
            output,
            done,
            within,
            within + length,
          );
        done += length;
        index += 1;
      }
    await this.#flush();
  }

  #extend(output: Buffer, at: number, offset: number, length: number): boolean {
    const queued = this.#run;
    if (
      queued.length === 0 ||
      this.#runOffset + queued.length !== offset ||
      queued.byteOffset + queued.length !== output.byteOffset + at
    )
      return false;
    this.#run = output.subarray(at - queued.length, at + length);
    return true;
  }

  async #flush(): Promise<void> {
    const available = this.#map.fileSize - this.#runOffset;
    const target = this.#run.subarray(0, Math.max(0, available));
    this.#run = Buffer.alloc(0);
    if (target.length > 0) await this.#pages.fill(target, this.#runOffset);
  }

  async #decode(block: Compressed, index: number): Promise<Buffer> {
    if (block.offset === this.#decodedOffset) return this.#decoded;
    const decoded = await this.layout.decode?.(
      block,
      index,
      async (offset, length) => {
        const stored = Buffer.alloc(length);
        await this.#pages.fill(stored, offset);
        return stored;
      },
    );
    if (decoded === undefined) {
      const limitation = `The compressed ${this.blockName} at byte ${String(block.offset)} does not decompress to ${String(this.#map.blockSize)} bytes.`;
      throw new ArtifactEntryContentUnavailable(limitation, limitation, {
        traversal: { status: "unknown", limitations: [limitation] },
      });
    }
    this.#decodedOffset = block.offset;
    this.#decoded = decoded;
    return decoded;
  }
}
