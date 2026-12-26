import { promisify } from "node:util";
import { inflate } from "node:zlib";

import {
  DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS,
  type FilesystemImageReaderLimits,
} from "../domain/artifactReaderLimits.js";
import type {
  FilesystemImageRecord,
  FilesystemImageSource,
} from "../domain/filesystemImage.js";
import {
  CRAMFS_FORMAT,
  cramfsMalformed,
  readCramfsSuperblock,
  type CramfsNode,
  type CramfsSuperblock,
} from "../domain/firmware/cramfsImage.js";
import {
  CramfsVolume,
  type CramfsBlock,
} from "../domain/firmware/cramfsVolume.js";
import type {
  CramfsEntryMetadata,
  CramfsMetadata,
} from "../domain/formatMetadata/cramfsMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { reportedSystemCode } from "../kernel/reportedSystemCode.js";
import {
  FilesystemImageArtifactReader,
  type FilesystemEntryFacts,
  type FilesystemFileContent,
  type FilesystemImageCounts,
  type FilesystemImageVolume,
} from "./FilesystemImageArtifactReader.js";

const LONGEST_LINK_TARGET_BYTES = 4_096;
const inflateBlock = promisify(inflate);

export class CramfsArtifactReader extends FilesystemImageArtifactReader<
  CramfsNode,
  CramfsImageVolume,
  CramfsMetadata
> {
  #superblock: CramfsSuperblock | undefined;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    limits: FilesystemImageReaderLimits = DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS,
    expandedBytes?: number,
  ) {
    super(path, { format: CRAMFS_FORMAT, limits, expandedBytes }, admitted);
  }

  protected override async openVolume(
    source: FilesystemImageSource,
  ): Promise<CramfsImageVolume> {
    this.#superblock ??= await readCramfsSuperblock(source);
    return new CramfsImageVolume(new CramfsVolume(this.#superblock, source));
  }

  protected override describeEntry({
    inode,
    mode,
    uid,
    gid,
    layout,
    name_hex,
  }: FilesystemEntryFacts): CramfsEntryMetadata {
    return {
      kind: "cramfs-entry",
      inode_offset: inode,
      mode,
      uid,
      gid,
      ...(layout === undefined ? {} : { layout }),
      ...(name_hex === undefined ? {} : { name_hex }),
    };
  }

  protected override describeVolume(
    { volume: { superblock } }: CramfsImageVolume,
    counts: FilesystemImageCounts,
  ): CramfsMetadata {
    const { identity } = superblock;
    return {
      kind: "cramfs",
      byte_order: superblock.little ? "little" : "big",
      superblock_offset: superblock.offset,
      volume_name: superblock.volumeName,
      declared_size: superblock.declaredSize,
      features: [...superblock.features],
      edition: identity?.edition ?? null,
      block_count: identity?.blocks ?? null,
      inode_count: identity?.files ?? null,
      checksum: superblock.checksum,
      ...counts,
    };
  }

  protected override volumeLimitations(
    { volume: { superblock } }: CramfsImageVolume,
    fileSize: number,
  ): string[] {
    const { checksum, declaredSize, unknownFeatures } = superblock;
    const limitations: string[] = [];
    if (unknownFeatures.length > 0)
      limitations.push(
        `The cramfs superblock sets flags that REA does not know: ${unknownFeatures.join(", ")}.`,
      );
    if (checksum === "mismatched")
      limitations.push(
        "The cramfs image does not match its stored checksum, so its contents may be damaged.",
      );
    if (fileSize < declaredSize)
      limitations.push(
        `The cramfs superblock declares ${String(declaredSize)} bytes but only ${String(fileSize)} are present.`,
      );
    else if (fileSize > declaredSize)
      limitations.push(
        `${String(fileSize - declaredSize)} byte(s) after the cramfs filesystem, starting at offset ${String(declaredSize)}, were not examined.`,
      );
    return limitations;
  }
}

class CramfsImageVolume implements FilesystemImageVolume<CramfsNode> {
  constructor(readonly volume: CramfsVolume) {}

  root(): Promise<CramfsNode> {
    return this.volume.root();
  }

  node(number: number): Promise<CramfsNode> {
    return this.volume.node(number);
  }

  records(directory: CramfsNode): AsyncIterable<FilesystemImageRecord> {
    return this.volume.records(directory);
  }

  async content(file: CramfsNode): Promise<FilesystemFileContent> {
    let firstStored: FilesystemFileContent["firstStored"];
    let runs = 0;
    let holes = 0;
    let compressed = 0;
    for await (const block of this.volume.blocks(file)) {
      if (block.kind === "hole") holes += 1;
      else if (block.kind === "compressed") compressed += 1;
      else if (
        holes === 0 &&
        firstStored !== undefined &&
        firstStored.offset + firstStored.length === block.offset
      )
        firstStored = {
          offset: firstStored.offset,
          length: firstStored.length + block.length,
        };
      else {
        runs += 1;
        firstStored ??= { offset: block.offset, length: block.length };
      }
    }
    if (compressed > 0) return { layout: "compressed", firstStored: undefined };
    if (holes > 0) return { layout: "sparse", firstStored };
    if (runs === 0) return { layout: "empty", firstStored };
    return { layout: runs === 1 ? "contiguous" : "fragmented", firstStored };
  }

  async *chunks(file: CramfsNode): AsyncGenerator<Buffer> {
    for await (const block of this.volume.blocks(file))
      yield await this.#decoded(block);
  }

  async target(link: CramfsNode): Promise<Buffer> {
    if (link.size > LONGEST_LINK_TARGET_BYTES)
      throw cramfsMalformed(
        `the symbolic link at byte ${String(link.offset)} declares a ${String(link.size)}-byte target`,
        link.offset + 4,
        "size",
      );
    const parts: Buffer[] = [];
    for await (const chunk of this.chunks(link)) parts.push(chunk);
    return Buffer.concat(parts);
  }

  async #decoded(block: CramfsBlock): Promise<Buffer> {
    const { kind, offset, storedBytes, length } = block;
    if (kind === "hole") return Buffer.alloc(length);
    const stored = await this.volume.read(offset, storedBytes, "file data");
    if (kind === "stored") return stored;
    let reason: string;
    try {
      const decoded = await inflateBlock(stored, { maxOutputLength: length });
      if (decoded.length === length) return decoded;
      reason = `it holds ${String(decoded.length)} bytes instead of ${String(length)}`;
    } catch (cause: unknown) {
      const code = reportedSystemCode(cause);
      if (code === undefined) throw cause;
      reason = code;
    }
    throw cramfsMalformed(
      `the zlib block at byte ${String(offset)} cannot be decoded (${reason})`,
      offset,
      "block",
    );
  }
}
