import type { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { isAborted } from "../domain/analysisErrorCore.js";
import type { Qcow2Metadata } from "../domain/formatMetadata/qcow2Metadata.js";
import {
  parseQcow2Header,
  QCOW2_FORMAT,
  type Qcow2Header,
} from "../domain/qcow2.js";
import {
  countQcow2Clusters,
  Qcow2ClusterMap,
} from "../domain/qcow2Clusters.js";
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
import { decodeQcow2Cluster } from "./Qcow2ClusterDecoder.js";

const DISK_PATH = "disk.img";
const OUTPUT_BYTES = 256 * 1024;
const PAGE_BYTES = 4096;
const CACHED_PAGES = 1024;

type ExactRead = ReturnType<typeof createExactArtifactRead>;

export class Qcow2ArtifactReader extends PositionalArtifactReader<
  Qcow2Metadata,
  ArtifactEntry
> {
  override readonly format = QCOW2_FORMAT;
  protected override readonly malformedEntryLabel = "qcow2 disk";
  #header: Qcow2Header | undefined;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
  ) {
    super(path, "qcow2", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<Qcow2Metadata, ArtifactEntry>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const source = {
      read: createExactArtifactRead(this.format, handle, initial.size, signal),
    };
    const checkpoint = async () => {
      await setImmediate();
      this.assertOpen(signal);
    };
    let header: Qcow2Header;
    try {
      header = await parseQcow2Header(initial.size, source);
    } catch (cause: unknown) {
      throw positionalParseFailure(cause, new Map(), signal);
    }
    const { geometry, metadata, unavailable } = header;
    const limitations = [...header.limitations];
    let clusters: Qcow2Metadata["clusters"] = null;
    if (unavailable === undefined) {
      admitArtifactExpansion(
        geometry.diskSize,
        initial.size,
        this.expandedBytes,
      );
      try {
        const { counts, cut } = await countQcow2Clusters(
          geometry,
          source,
          checkpoint,
        );
        clusters = counts;
        if (cut > 0)
          limitations.push(
            `${String(cut)} cluster(s) are cut off by the end of the file; their missing bytes read as 0.`,
          );
      } catch (cause: unknown) {
        throw positionalParseFailure(cause, new Map(), signal);
      }
    }
    this.#header = header;
    return {
      entries: [
        {
          path: DISK_PATH,
          kind: "file",
          declaredSize: geometry.diskSize,
          compressedSize: null,
          byteOffset: null,
          executable: false,
          encrypted: metadata.encryption !== "none",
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
      formatMetadata: { ...metadata, clusters },
    };
  }

  protected override contentRefusal(
    entry: ArtifactEntry,
  ): ArtifactReaderFailure | undefined {
    const reason = this.#header?.unavailable;
    return reason === undefined
      ? super.contentRefusal(entry)
      : new ArtifactEntryContentUnavailable(
          `qcow2 disk ${entry.path} cannot be read: ${reason}`,
          `Disk bytes are unavailable: ${reason}.`,
        );
  }

  protected override entrySource(
    _entry: ArtifactEntry,
    { handle, initial }: StableRegularFileDescriptor,
    member: ArtifactMemberLifecycle,
  ): Readable | undefined {
    const header = this.#header;
    if (header === undefined) return undefined;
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
      diskBytes(header, read, onStateChange),
    );
  }
}

async function* diskBytes(
  header: Qcow2Header,
  read: ExactRead,
  onStateChange: (state: DecodedMemberReadState) => void,
): AsyncGenerator<Buffer> {
  const { diskSize } = header.geometry;
  const disk = new ClusterReader(header, read);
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

class ClusterReader {
  readonly #map: Qcow2ClusterMap;
  readonly #pages: PageCache;
  #decodedOffset = -1;
  #decoded: Buffer = Buffer.alloc(0);
  #runOffset = 0;
  #run: Buffer = Buffer.alloc(0);

  constructor(
    private readonly header: Qcow2Header,
    read: ExactRead,
  ) {
    this.#map = new Qcow2ClusterMap(header.geometry, { read });
    this.#pages = new PageCache(read, header.geometry.fileSize);
  }

  async fill(output: Buffer, start: number): Promise<void> {
    const { clusterSize } = this.#map;
    const last = Math.floor((start + output.length - 1) / clusterSize);
    let done = 0;
    for (let index = Math.floor(start / clusterSize); index <= last;)
      for (const cluster of await this.#map.lookup(index, last - index + 1)) {
        const within = start + done - index * clusterSize;
        const length = Math.min(output.length - done, clusterSize - within);
        if (cluster.kind === "stored") {
          if (!this.#extend(output, done, cluster.offset + within, length)) {
            await this.#flush();
            this.#runOffset = cluster.offset + within;
            this.#run = output.subarray(done, done + length);
          }
        } else if (cluster.kind === "compressed")
          (await this.#decode(cluster)).copy(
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
    const available = this.header.geometry.fileSize - this.#runOffset;
    const target = this.#run.subarray(0, Math.max(0, available));
    this.#run = Buffer.alloc(0);
    if (target.length > 0) await this.#pages.fill(target, this.#runOffset);
  }

  async #decode({
    offset,
    length,
  }: {
    readonly offset: number;
    readonly length: number;
  }): Promise<Buffer> {
    if (offset === this.#decodedOffset) return this.#decoded;
    const { clusterSize } = this.#map;
    const stored = Buffer.alloc(length);
    await this.#pages.fill(stored, offset);
    const decoded = decodeQcow2Cluster(
      stored,
      this.header.metadata.compression === "zstd" ? "zstd" : "zlib",
      clusterSize,
    );
    if (decoded === undefined) {
      const limitation = `The compressed cluster at byte ${String(offset)} does not decompress to ${String(clusterSize)} bytes.`;
      throw new ArtifactEntryContentUnavailable(limitation, limitation, {
        traversal: { status: "unknown", limitations: [limitation] },
      });
    }
    this.#decodedOffset = offset;
    this.#decoded = decoded;
    return decoded;
  }
}
