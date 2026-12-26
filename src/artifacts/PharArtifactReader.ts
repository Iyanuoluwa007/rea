import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setImmediate } from "node:timers/promises";
import { crc32, createInflateRaw } from "node:zlib";

import { isAborted } from "../domain/analysisErrorCore.js";
import type {
  PharEntryMetadata,
  PharMetadata,
  PharSignature,
} from "../domain/formatMetadata/pharMetadata.js";
import {
  parsePhar,
  PHAR_MANIFEST_LIMIT,
  type PharEntry,
  type PharLayout,
  type PharLimits,
} from "../domain/phar.js";
import { PHAR_FORMAT } from "../domain/pharLayout.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { reportedSystemCode } from "../kernel/reportedSystemCode.js";
import {
  admitArtifactExpansion,
  ArtifactEntryContentUnavailable,
  type ArtifactEntry,
  type ArtifactReaderFailure,
  malformedArtifact,
  readArtifactFileChunks,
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
  type PositionalParserAllowance,
} from "./PositionalArtifactReader.js";

type PharReaderEntry = ArtifactEntry & {
  readonly formatMetadata: PharEntryMetadata;
};

const HASHED_ALGORITHMS: ReadonlySet<PharSignature["algorithm"]> = new Set([
  "md5",
  "sha1",
  "sha256",
  "sha512",
]);

export class PharArtifactReader extends PositionalArtifactReader<
  PharMetadata,
  PharReaderEntry
> {
  override readonly format = PHAR_FORMAT;
  protected override readonly malformedEntryLabel = "PHAR member";
  readonly #members = new Map<string, PharEntry>();

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
    private readonly parserLimits?: PharLimits,
  ) {
    super(path, "PHAR", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<PharMetadata, PharReaderEntry>> {
    const carrier = await this.verifyCarrier(signal);
    const { handle, initial } = carrier;
    let layout: PharLayout;
    try {
      layout = await parsePhar(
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
    const signature = await verifiedSignature(layout, carrier, signal);
    const limitations = [
      ...layout.limitations,
      ...(signature?.digest_matches === false
        ? [`The PHAR ${signature.algorithm} signature does not match the file.`]
        : []),
    ];
    this.#members.clear();
    return {
      entries: layout.entries.map((entry) => this.#readerEntry(entry)),
      coverage: {
        status: limitations.length === 0 ? "complete" : "unknown",
        limitations,
      },
      formatMetadata: { ...layout.metadata, signature },
    };
  }

  #readerEntry(entry: PharEntry): PharReaderEntry {
    const adapterKey = `${this.format}:${String(entry.metadata.index)}`;
    this.#members.set(adapterKey, entry);
    const { path, kind, size, storedSize, unavailable, metadata } = entry;
    return {
      path,
      ...(metadata.stored_name === null || metadata.stored_name === path
        ? {}
        : { sourcePath: metadata.stored_name }),
      kind,
      declaredSize: size,
      compressedSize: metadata.compression === "none" ? null : storedSize,
      byteOffset: metadata.compression === "none" ? entry.offset : null,
      executable: kind === "file" && (metadata.permissions & 0o111) !== 0,
      encrypted: false,
      declaredIntegrity: null,
      unpacked: false,
      limitations:
        unavailable === undefined
          ? []
          : [`Member bytes are unavailable: ${unavailable}.`],
      adapterKey,
      formatMetadata: metadata,
    };
  }

  protected override contentRefusal(
    entry: PharReaderEntry,
  ): ArtifactReaderFailure | undefined {
    const reason = this.#members.get(entry.adapterKey)?.unavailable;
    return reason === undefined
      ? super.contentRefusal(entry)
      : new ArtifactEntryContentUnavailable(
          `PHAR member ${entry.path} cannot be read: ${reason}`,
          `Member bytes are unavailable: ${reason}.`,
        );
  }

  protected override entrySource(
    entry: PharReaderEntry,
    carrier: StableRegularFileDescriptor,
    member: ArtifactMemberLifecycle,
  ): Readable {
    return decodedArtifactMemberSource(member, (onStateChange) =>
      memberBytes(
        this.#members.get(entry.adapterKey)!,
        carrier,
        member,
        onStateChange,
      ),
    );
  }
}

const verifiedSignature = async (
  { signature }: PharLayout,
  { handle }: StableRegularFileDescriptor,
  signal: AbortSignal | undefined,
): Promise<PharSignature | null> => {
  if (signature === null) return null;
  if (!HASHED_ALGORITHMS.has(signature.algorithm))
    return { ...signature, digest_matches: null };
  const hash = createHash(signature.algorithm);
  for await (const chunk of readArtifactFileChunks(handle, {
    start: 0,
    end: signature.range.offset - 1,
    signal,
  }))
    hash.update(chunk as Buffer);
  return {
    ...signature,
    digest_matches: hash.digest("hex") === signature.value_hex,
  };
};

async function* memberBytes(
  { path, size, storedSize, offset, metadata }: PharEntry,
  { handle }: StableRegularFileDescriptor,
  { signal, cancellationFailure }: ArtifactMemberLifecycle,
  onStateChange: (state: DecodedMemberReadState) => void,
): AsyncGenerator<Buffer> {
  const malformed = (detail: string, cause?: unknown) =>
    malformedArtifact(
      PHAR_FORMAT,
      `PHAR member ${path} ${detail}`,
      cause === undefined ? {} : { cause },
    );
  const input =
    storedSize === 0
      ? Readable.from([])
      : readArtifactFileChunks(handle, {
          start: offset,
          end: offset + storedSize - 1,
          signal,
        });
  const inflater =
    metadata.compression === "deflate" ? createInflateRaw() : undefined;
  const pumping =
    inflater === undefined ? undefined : pipeline(input, inflater);
  void pumping?.catch(() => undefined);
  const decoded: Readable = inflater ?? input;
  let bytes = 0;
  let checksum = 0;
  try {
    onStateChange("pending");
    for await (const raw of decoded) {
      const chunk = raw as Buffer;
      bytes += chunk.length;
      if (bytes > size)
        throw malformed(`unpacks to more than its ${String(size)} bytes`);
      checksum = crc32(chunk, checksum);
      onStateChange("idle");
      yield chunk;
      onStateChange("pending");
    }
    await pumping;
    if (bytes !== size)
      throw malformed(
        `unpacks to ${String(bytes)} bytes instead of ${String(size)}`,
      );
    if (inflater !== undefined && inflater.bytesWritten !== storedSize)
      throw malformed("has bytes after its compressed data");
    if (checksum.toString(16).padStart(8, "0") !== metadata.crc32)
      throw malformed("does not match its checksum");
    onStateChange("idle");
  } catch (cause: unknown) {
    onStateChange("failed");
    if (isAborted(signal)) throw cancellationFailure(signal.reason);
    if (reportedSystemCode(cause)?.startsWith("Z_") === true)
      throw malformed("is not complete DEFLATE data", cause);
    throw cause;
  } finally {
    input.destroy();
    decoded.destroy();
    await pumping?.catch(() => undefined);
  }
}

const ALLOWANCES: ReadonlyMap<string, PositionalParserAllowance> = new Map([
  [
    PHAR_MANIFEST_LIMIT,
    {
      fixedAllowance: {
        name: "The PHAR manifest byte allowance",
        unit: "bytes",
      },
      boundary: "memory",
    },
  ],
]);
