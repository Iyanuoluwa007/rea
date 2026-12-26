import type { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { inflateRawSync } from "node:zlib";

import { isAborted } from "../domain/analysisErrorCore.js";
import { parseCabinet, type CabinetLayout } from "../domain/cabinet.js";
import {
  CABINET_BLOCK_BYTES,
  CABINET_BLOCK_COUNT_LIMIT,
  CABINET_BLOCK_HEADER_BYTES,
  CABINET_FORMAT,
  cabinetBlockChecksum,
  readCabinetBlock,
  type CabinetFolder,
  type CabinetLimits,
} from "../domain/cabinetFolders.js";
import type {
  CabinetEntryMetadata,
  CabinetMetadata,
} from "../domain/formatMetadata/cabinetMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  admitArtifactExpansion,
  ArtifactEntryContentUnavailable,
  type ArtifactEntry,
  type ArtifactReaderFailure,
  malformedArtifact,
} from "../resources/index.js";
import {
  createExactArtifactRead,
  readArtifactFileBytes,
} from "./ArtifactFileRange.js";
import {
  decodedArtifactMemberSource,
  type ArtifactMemberLifecycle,
  type DecodedMemberReadState,
} from "./OwnedArtifactStream.js";
import {
  PositionalArtifactReader,
  positionalParseFailure,
  type PositionalArtifactEntries,
  type PositionalParserAllowance,
} from "./PositionalArtifactReader.js";

type CabinetReaderEntry = ArtifactEntry & {
  readonly declaredSize: number;
  readonly formatMetadata: CabinetEntryMetadata;
};

interface FolderPosition {
  readonly folder: number;
  readonly nextBlock: number;
  readonly decodedEnd: number;
  readonly window: Buffer;
}

export class CabinetArtifactReader extends PositionalArtifactReader<
  CabinetMetadata,
  CabinetReaderEntry
> {
  override readonly format = CABINET_FORMAT;
  protected override readonly malformedEntryLabel = "Cabinet member";
  readonly #unavailable = new Map<string, string>();
  #folders: readonly CabinetFolder[] = [];
  #position: FolderPosition | undefined;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
    private readonly parserLimits?: CabinetLimits,
  ) {
    super(path, "Cabinet", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<CabinetMetadata, CabinetReaderEntry>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    let layout: CabinetLayout;
    try {
      layout = await parseCabinet(
        initial.size,
        {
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
        },
        this.parserLimits,
      );
    } catch (cause: unknown) {
      throw positionalParseFailure(cause, ALLOWANCES, signal);
    }
    admitArtifactExpansion(
      layout.decodedBytes,
      initial.size,
      this.expandedBytes,
    );
    this.#folders = layout.folders;
    this.#position = undefined;
    this.#unavailable.clear();
    return {
      entries: layout.entries.map((entry): CabinetReaderEntry => {
        const adapterKey = `${this.format}:${String(entry.metadata.index)}`;
        if (entry.unavailable !== undefined)
          this.#unavailable.set(adapterKey, entry.unavailable);
        return {
          path: entry.path,
          ...(entry.sourcePath === undefined
            ? {}
            : { sourcePath: entry.sourcePath }),
          kind: "file",
          declaredSize: entry.size,
          compressedSize: null,
          byteOffset: null,
          executable: false,
          encrypted: false,
          declaredIntegrity: null,
          unpacked: false,
          limitations:
            entry.unavailable === undefined
              ? []
              : [`Member bytes are unavailable: ${entry.unavailable}.`],
          adapterKey,
          formatMetadata: entry.metadata,
        };
      }),
      coverage: {
        status: layout.limitations.length === 0 ? "complete" : "unknown",
        limitations: [...layout.limitations],
      },
      formatMetadata: layout.metadata,
    };
  }

  protected override contentRefusal(
    entry: CabinetReaderEntry,
  ): ArtifactReaderFailure | undefined {
    const reason = this.#unavailable.get(entry.adapterKey);
    return reason === undefined
      ? super.contentRefusal(entry)
      : new ArtifactEntryContentUnavailable(
          `Cabinet member ${entry.path} cannot be read: ${reason}`,
          `Member bytes are unavailable: ${reason}.`,
        );
  }

  protected override entrySource(
    entry: CabinetReaderEntry,
    carrier: StableRegularFileDescriptor,
    member: ArtifactMemberLifecycle,
  ): Readable {
    return decodedArtifactMemberSource(member, (onStateChange) =>
      this.#memberBytes(entry, carrier, member, onStateChange),
    );
  }

  async *#memberBytes(
    entry: CabinetReaderEntry,
    carrier: StableRegularFileDescriptor,
    { signal, cancellationFailure }: ArtifactMemberLifecycle,
    onStateChange: (state: DecodedMemberReadState) => void,
  ): AsyncGenerator<Buffer> {
    if (entry.declaredSize === 0) return;
    const { folder: folderIndex, folder_offset: start } = entry.formatMetadata;
    const folder = this.#folders[folderIndex]!;
    const end = start + entry.declaredSize;
    const saved = this.#position;
    let position: FolderPosition =
      saved?.folder === folderIndex &&
      saved.decodedEnd - saved.window.length <= start
        ? saved
        : {
            folder: folderIndex,
            nextBlock: folder.offset,
            decodedEnd: 0,
            window: Buffer.alloc(0),
          };
    let delivered = start;
    try {
      while (delivered < end) {
        const windowStart = position.decodedEnd - position.window.length;
        if (position.decodedEnd > delivered) {
          const chunk = position.window.subarray(
            delivered - windowStart,
            end - windowStart,
          );
          delivered += chunk.length;
          onStateChange("idle");
          yield Buffer.from(chunk);
          continue;
        }
        onStateChange("pending");
        if (isAborted(signal)) throw cancellationFailure(signal.reason);
        position = await decodeNextBlock(folder, position, carrier, signal);
        this.#position = position;
      }
      onStateChange("idle");
    } catch (cause: unknown) {
      onStateChange("failed");
      if (isAborted(signal)) throw cancellationFailure(signal.reason);
      throw cause;
    }
  }
}

const decodeNextBlock = async (
  folder: CabinetFolder,
  { nextBlock, decodedEnd, window }: FolderPosition,
  { handle, initial }: StableRegularFileDescriptor,
  signal: AbortSignal,
): Promise<FolderPosition> => {
  const read = createExactArtifactRead(
    CABINET_FORMAT,
    handle,
    initial.size,
    signal,
  );
  const header = await read(nextBlock, CABINET_BLOCK_HEADER_BYTES);
  const block = readCabinetBlock(header);
  const dataStart =
    nextBlock + CABINET_BLOCK_HEADER_BYTES + folder.blockReserve;
  const stored = await readArtifactFileBytes(
    CABINET_FORMAT,
    handle,
    dataStart,
    block.storedSize,
    initial.size,
    signal,
  );
  const malformed = (detail: string, cause?: unknown) =>
    malformedArtifact(
      CABINET_FORMAT,
      `Cabinet data block at offset ${String(nextBlock)} ${detail}`,
      cause === undefined ? {} : { cause },
    );
  if (
    block.checksum !== 0 &&
    folder.blockReserve === 0 &&
    cabinetBlockChecksum(header, stored) !== block.checksum
  )
    throw malformed("does not match its checksum");
  let decoded = stored;
  if (folder.compression === "mszip") {
    if (stored.toString("latin1", 0, 2) !== "CK")
      throw malformed("has no MSZIP signature");
    try {
      decoded = inflateRawSync(stored.subarray(2), {
        maxOutputLength: CABINET_BLOCK_BYTES,
        ...(window.length === 0 ? {} : { dictionary: window }),
      });
    } catch (cause: unknown) {
      throw malformed("is not a complete MSZIP block", cause);
    }
  }
  if (decoded.length !== block.size)
    throw malformed(
      `holds ${String(decoded.length)} bytes instead of ${String(block.size)}`,
    );
  return {
    folder: folder.index,
    nextBlock: dataStart + block.storedSize,
    decodedEnd: decodedEnd + decoded.length,
    window:
      decoded.length >= CABINET_BLOCK_BYTES
        ? decoded
        : Buffer.concat([window, decoded]).subarray(-CABINET_BLOCK_BYTES),
  };
};

const ALLOWANCES: ReadonlyMap<string, PositionalParserAllowance> = new Map([
  [
    CABINET_BLOCK_COUNT_LIMIT,
    {
      fixedAllowance: {
        name: "The cabinet data block count allowance",
        unit: "blocks",
      },
      boundary: "capacity",
    },
  ],
]);
