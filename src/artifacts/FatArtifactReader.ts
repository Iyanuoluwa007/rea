import {
  DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS,
  type FilesystemImageReaderLimits,
} from "../domain/artifactReaderLimits.js";
import type {
  FilesystemImageRecord,
  FilesystemImageSource,
} from "../domain/filesystemImage.js";
import { fatTimestamp } from "../domain/firmware/fatDirectory.js";
import {
  FAT_FORMAT,
  fatMalformed,
  readFatGeometry,
  type FatGeometry,
} from "../domain/firmware/fatImage.js";
import { FatVolume, type FatNode } from "../domain/firmware/fatVolume.js";
import type {
  FatEntryMetadata,
  FatMetadata,
} from "../domain/formatMetadata/fatMetadata.js";
import { decodeUtf8PreservingBomOrNull } from "../domain/strictUtf8.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactSegmentChunks } from "./ArtifactSegmentStream.js";
import {
  FilesystemImageArtifactReader,
  type FilesystemEntryFacts,
  type FilesystemFileContent,
  type FilesystemImageCounts,
  type FilesystemImageVolume,
} from "./FilesystemImageArtifactReader.js";

export class FatArtifactReader extends FilesystemImageArtifactReader<
  FatNode,
  FatImageVolume,
  FatMetadata
> {
  #geometry: FatGeometry | undefined;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    limits: FilesystemImageReaderLimits = DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS,
    expandedBytes?: number,
  ) {
    super(path, { format: FAT_FORMAT, limits, expandedBytes }, admitted);
  }

  protected override async openVolume(
    source: FilesystemImageSource,
  ): Promise<FatImageVolume> {
    this.#geometry ??= await readFatGeometry(source.fileSize, source.read);
    return new FatImageVolume(this.#geometry, source);
  }

  protected override describeEntry({
    uid,
    gid,
    mtime,
    layout,
    name_hex,
  }: FilesystemEntryFacts): FatEntryMetadata {
    return {
      kind: "fat-entry",
      first_cluster: uid,
      attributes: gid,
      modified_local: fatTimestamp(mtime),
      ...(layout === undefined || layout === "sparse" || layout === "compressed"
        ? {}
        : { layout }),
      ...(name_hex === undefined ? {} : { name_hex }),
    };
  }

  protected override describeVolume(
    { volume }: FatImageVolume,
    { directory_count, file_count }: FilesystemImageCounts,
  ): FatMetadata {
    const { geometry, volumeLabel } = volume;
    return {
      kind: "fat",
      variant: geometry.variant,
      oem_name: geometry.oemName,
      volume_label:
        volumeLabel === undefined
          ? null
          : decodeUtf8PreservingBomOrNull(volumeLabel),
      volume_serial: geometry.volumeSerial,
      sector_size: geometry.sectorSize,
      cluster_size: geometry.clusterSize,
      cluster_count: geometry.clusterCount,
      declared_size: geometry.declaredSize,
      directory_count,
      file_count,
    };
  }

  protected override volumeLimitations(
    { volume }: FatImageVolume,
    fileSize: number,
  ): string[] {
    const declared = volume.geometry.declaredSize;
    if (fileSize < declared)
      return [
        `The FAT boot sector declares ${String(declared)} bytes but only ${String(fileSize)} are present.`,
      ];
    return fileSize > declared
      ? [
          `${String(fileSize - declared)} byte(s) after the FAT filesystem, starting at offset ${String(declared)}, were not examined.`,
        ]
      : [];
  }
}

class FatImageVolume implements FilesystemImageVolume<FatNode> {
  readonly volume: FatVolume;

  constructor(
    geometry: FatGeometry,
    private readonly source: FilesystemImageSource,
  ) {
    this.volume = new FatVolume(geometry, source);
  }

  root(): Promise<FatNode> {
    return this.volume.root();
  }

  node(number: number): Promise<FatNode> {
    return this.volume.node(number);
  }

  records(directory: FatNode): AsyncIterable<FilesystemImageRecord> {
    return this.volume.records(directory);
  }

  chunks(file: FatNode): AsyncIterable<Buffer> {
    return artifactSegmentChunks(this.volume.segments(file), this.source.read);
  }

  async content(file: FatNode): Promise<FilesystemFileContent> {
    let firstStored: FilesystemFileContent["firstStored"];
    let runs = 0;
    for await (const segment of this.volume.segments(file)) {
      this.volume.claim(segment, file);
      runs += 1;
      firstStored ??= segment;
    }
    if (firstStored === undefined) return { layout: "empty", firstStored };
    return { layout: runs === 1 ? "contiguous" : "fragmented", firstStored };
  }

  async target(link: FatNode): Promise<Buffer> {
    throw fatMalformed(
      "FAT directories hold no symbolic links",
      link.offset,
      "attributes",
    );
  }
}
