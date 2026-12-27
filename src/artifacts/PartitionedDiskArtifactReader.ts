import type { PartitionedDiskMetadata } from "../domain/formatMetadata/partitionedDiskMetadata.js";
import { GPT_ENTRIES_LIMIT } from "../domain/gptTable.js";
import { PARTITIONED_DISK_FORMAT } from "../domain/mbrTable.js";
import {
  LOGICAL_PARTITION_LIMIT,
  parsePartitionedDisk,
  type DiskLayout,
} from "../domain/partitionedDisk.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactEntryContentUnavailable,
  type ArtifactReaderFailure,
} from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import { admitPositionalRegionBytes } from "./artifactExpansionAdmission.js";
import {
  PositionalArtifactReader,
  positionalParseFailure,
  positionalRegionEntry,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
  type PositionalParserAllowance,
} from "./PositionalArtifactReader.js";

export class PartitionedDiskArtifactReader extends PositionalArtifactReader<PartitionedDiskMetadata> {
  override readonly format = PARTITIONED_DISK_FORMAT;
  protected override readonly malformedEntryLabel = "Disk partition";
  readonly #unavailable = new Map<string, string>();

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
  ) {
    super(path, "Partitioned disk", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<PartitionedDiskMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    let layout: DiskLayout;
    try {
      layout = await parsePartitionedDisk(initial.size, {
        read: createExactArtifactRead(
          this.format,
          handle,
          initial.size,
          signal,
        ),
      });
    } catch (cause: unknown) {
      throw positionalParseFailure(cause, ALLOWANCES, signal);
    }
    const { limitations, metadata, partitions } = layout;
    admitPositionalRegionBytes(
      partitions.filter(({ unavailable }) => unavailable === undefined),
      initial.size,
      this.expandedBytes,
    );
    this.#unavailable.clear();
    return {
      entries: partitions.map((partition) => {
        const { unavailable } = partition;
        const entry = positionalRegionEntry(
          partition,
          this.format,
          partition.metadata,
          unavailable === undefined
            ? []
            : [`Partition bytes are unavailable: ${unavailable}.`],
        );
        if (unavailable !== undefined)
          this.#unavailable.set(entry.adapterKey, unavailable);
        return entry;
      }),
      coverage: {
        status: limitations.length === 0 ? "complete" : "unknown",
        limitations,
      },
      formatMetadata: metadata,
    };
  }

  protected override contentRefusal(
    entry: PositionalArtifactEntry,
  ): ArtifactReaderFailure | undefined {
    const reason = this.#unavailable.get(entry.adapterKey);
    return reason === undefined
      ? super.contentRefusal(entry)
      : new ArtifactEntryContentUnavailable(
          `Disk partition ${entry.path} cannot be read: ${reason}`,
          `Partition bytes are unavailable: ${reason}.`,
        );
  }
}

const ALLOWANCES: ReadonlyMap<string, PositionalParserAllowance> = new Map([
  [
    GPT_ENTRIES_LIMIT,
    {
      fixedAllowance: {
        name: "The GPT entry array byte allowance",
        unit: "bytes",
      },
      boundary: "memory",
    },
  ],
  [
    LOGICAL_PARTITION_LIMIT,
    {
      fixedAllowance: {
        name: "The logical partition count allowance",
        unit: "records",
      },
      boundary: "capacity",
    },
  ],
]);
