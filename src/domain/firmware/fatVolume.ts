import type { BinaryReader } from "../binaryContainer.js";
import type {
  FilesystemImageNode,
  FilesystemImageRecord,
  FilesystemImageSource,
} from "../filesystemImage.js";
import { FatDirectoryParser, type FatRecord } from "./fatDirectory.js";
import {
  FAT_ENTRY_BYTES,
  FAT_FIRST_CLUSTER,
  fatFields,
  fatMalformed,
  type FatGeometry,
} from "./fatImage.js";

const ROOT = "the root directory";
const TABLE_PAGE_BYTES = 4_096;
const TABLE_CACHE_PAGES = 2_048;
const MAXIMUM_DIRECTORY_BYTES = 65_536 * FAT_ENTRY_BYTES;
const RESERVED_CLUSTERS = { fat12: 0xff8, fat16: 0xfff8, fat32: 0x0ffffff8 };

export interface FatSegment {
  readonly offset: number;
  readonly length: number;
}

export interface FatNode extends FilesystemImageNode {
  readonly firstCluster: number;
  readonly subject: string;
}

export class FatVolume {
  readonly #pages = new Map<number, BinaryReader>();
  #claimed: Uint8Array | undefined;
  #record: FatRecord | undefined;
  volumeLabel: Buffer | undefined;

  constructor(
    readonly geometry: FatGeometry,
    private readonly source: FilesystemImageSource,
  ) {}

  async root(): Promise<FatNode> {
    const { rootCluster, rootOffset, rootBytes } = this.geometry;
    return rootCluster === undefined
      ? directoryNode({
          number: rootOffset,
          offset: rootOffset,
          firstCluster: 0,
          size: rootBytes,
          subject: ROOT,
        })
      : this.#directory(
          { firstCluster: rootCluster, attributes: 0, modified: 0, offset: 44 },
          ROOT,
        );
  }

  async node(number: number): Promise<FatNode> {
    const record = this.#record;
    if (record?.offset !== number)
      throw fatMalformed(
        `no directory record was read at byte ${String(number)}`,
        number,
        "directory_entry",
      );
    const subject = `the entry at byte ${String(number)}`;
    if (record.directory) return this.#directory(record, subject);
    return {
      number,
      offset: number,
      type: "file",
      mode: 0,
      uid: record.firstCluster,
      gid: record.attributes,
      size: record.size,
      links: 1,
      modified: record.modified,
      encrypted: false,
      firstCluster: record.firstCluster,
      subject,
    };
  }

  async *records(directory: FatNode): AsyncGenerator<FilesystemImageRecord> {
    const parser = new FatDirectoryParser(this.geometry.variant === "fat32");
    for await (const { offset, length } of this.#directorySegments(directory)) {
      const { clusterSize } = this.geometry;
      for (let at = 0; at < length && !parser.ended; at += clusterSize) {
        const block = await this.#read(
          offset + at,
          Math.min(clusterSize, length - at),
          directory,
        );
        for (const record of parser.records(block, offset + at)) {
          if (record.label && directory.subject === ROOT)
            this.volumeLabel ??= record.name;
          if (record.label) continue;
          this.#record = record;
          yield { inode: record.offset, name: record.name };
        }
      }
      if (parser.ended) return;
    }
  }

  claim({ offset, length }: FatSegment, file: FatNode): void {
    const { dataOffset, clusterSize } = this.geometry;
    if (offset + length > this.source.fileSize)
      throw fatMalformed(
        `file data at byte ${String(offset)} is past the ${String(this.source.fileSize)} available image bytes`,
        offset,
        "cluster_chain",
      );
    const present = Math.ceil(
      (this.source.fileSize - dataOffset) / clusterSize,
    );
    this.#claimed ??= new Uint8Array(Math.ceil(present / 8));
    const first = (offset - dataOffset) / clusterSize;
    const end = first + Math.ceil(length / clusterSize);
    for (let index = first; index < end; index += 1) {
      const byte = index >>> 3;
      const bit = 1 << (index & 7);
      if ((this.#claimed[byte]! & bit) !== 0)
        throw fatMalformed(
          `the cluster chain of ${file.subject} uses cluster ${String(index + FAT_FIRST_CLUSTER)}, which another file already uses`,
          file.offset + 26,
          "cluster_chain",
        );
      this.#claimed[byte]! |= bit;
    }
  }

  async *segments(file: FatNode): AsyncGenerator<FatSegment> {
    if (file.size === 0) return;
    const { clusterSize, clusterCount } = this.geometry;
    const clusters = Math.ceil(file.size / clusterSize);
    if (clusters > clusterCount)
      throw fatMalformed(
        `${file.subject} declares ${String(file.size)} bytes, more than the volume holds`,
        file.offset + 28,
        "file_size",
      );
    let remaining = file.size;
    let run: FatSegment | undefined;
    for await (const cluster of this.#chain(file, clusters)) {
      const offset = this.#clusterOffset(cluster);
      const length = Math.min(clusterSize, remaining);
      remaining -= length;
      if (run !== undefined && run.offset + run.length === offset)
        run = { offset: run.offset, length: run.length + length };
      else {
        if (run !== undefined) yield run;
        run = { offset, length };
      }
    }
    if (remaining > 0)
      throw fatMalformed(
        `the cluster chain of ${file.subject} ends ${String(remaining)} byte(s) before the declared size`,
        file.offset + 26,
        "first_cluster",
      );
    if (run !== undefined) yield run;
  }

  async #directory(
    {
      firstCluster,
      attributes,
      modified,
      offset,
    }: Pick<FatRecord, "firstCluster" | "attributes" | "modified" | "offset">,
    subject: string,
  ): Promise<FatNode> {
    const node = {
      number: this.#clusterOffset(firstCluster),
      offset,
      firstCluster,
      size: 0,
      subject,
      attributes,
      modified,
    };
    const { clusterSize } = this.geometry;
    const maximum = Math.max(1, MAXIMUM_DIRECTORY_BYTES / clusterSize);
    let clusters = 0;
    for await (const _cluster of this.#chain(node, maximum + 1)) clusters += 1;
    if (clusters > maximum)
      throw fatMalformed(
        `the cluster chain of ${subject} is longer than a directory can be`,
        offset,
        "first_cluster",
      );
    if (clusters === 0)
      throw fatMalformed(
        `${subject} is a directory without clusters`,
        offset,
        "first_cluster",
      );
    return directoryNode({ ...node, size: clusters * clusterSize });
  }

  async *#directorySegments(directory: FatNode): AsyncGenerator<FatSegment> {
    const { rootCluster, rootOffset, clusterSize } = this.geometry;
    if (rootCluster === undefined && directory.number === rootOffset) {
      yield { offset: rootOffset, length: directory.size };
      return;
    }
    const clusters = directory.size / clusterSize;
    for await (const cluster of this.#chain(directory, clusters))
      yield { offset: this.#clusterOffset(cluster), length: clusterSize };
  }

  async *#chain(
    {
      firstCluster,
      subject,
      offset,
    }: Pick<FatNode, "firstCluster" | "subject" | "offset">,
    maximum: number,
  ): AsyncGenerator<number> {
    const { clusterCount, variant } = this.geometry;
    let cluster = firstCluster;
    let mark = 0;
    for (let index = 0; index < maximum; index += 1) {
      if (index > 0 && cluster >= RESERVED_CLUSTERS[variant]) return;
      if (index === 0 && cluster === 0) return;
      if (
        cluster < FAT_FIRST_CLUSTER ||
        cluster >= clusterCount + FAT_FIRST_CLUSTER
      )
        throw fatMalformed(
          `the cluster chain of ${subject} contains invalid cluster ${String(cluster)}`,
          offset,
          "cluster_chain",
        );
      if (cluster === mark)
        throw fatMalformed(
          `the cluster chain of ${subject} contains a loop`,
          offset,
          "cluster_chain",
        );
      if ((index & (index - 1)) === 0) mark = cluster;
      yield cluster;
      if (index + 1 < maximum) cluster = await this.#next(cluster);
    }
  }

  async #next(cluster: number): Promise<number> {
    this.source.chargeMapping(4);
    switch (this.geometry.variant) {
      case "fat12": {
        const at = cluster + (cluster >>> 1);
        const pair =
          (await this.#tableByte(at)) + (await this.#tableByte(at + 1)) * 256;
        return (cluster & 1) === 1 ? pair >>> 4 : pair & 0xfff;
      }
      case "fat16": {
        const { page, at } = await this.#tablePage(cluster * 2);
        return page.u16(at);
      }
      case "fat32": {
        const { page, at } = await this.#tablePage(cluster * 4);
        return page.u32(at) & 0x0fff_ffff;
      }
    }
  }

  async #tableByte(offset: number): Promise<number> {
    const { page, at } = await this.#tablePage(offset);
    return page.u8(at);
  }

  async #tablePage(
    offset: number,
  ): Promise<{ readonly page: BinaryReader; readonly at: number }> {
    const at = offset % TABLE_PAGE_BYTES;
    const number = (offset - at) / TABLE_PAGE_BYTES;
    let page = this.#pages.get(number);
    if (page === undefined) {
      const start = this.geometry.tableOffset + number * TABLE_PAGE_BYTES;
      if (start + at + 4 > this.source.fileSize)
        throw fatMalformed(
          `the allocation table continues past the ${String(this.source.fileSize)} available image bytes`,
          start,
          "allocation_table",
        );
      const length = Math.min(TABLE_PAGE_BYTES, this.source.fileSize - start);
      this.source.chargeMapping(length);
      page = fatFields(await this.source.read(start, length));
      if (this.#pages.size >= TABLE_CACHE_PAGES)
        this.#pages.delete(this.#pages.keys().next().value!);
    } else this.#pages.delete(number);
    this.#pages.set(number, page);
    return { page, at };
  }

  #clusterOffset(cluster: number): number {
    const { dataOffset, clusterSize } = this.geometry;
    return dataOffset + (cluster - FAT_FIRST_CLUSTER) * clusterSize;
  }

  async #read(
    offset: number,
    length: number,
    { subject }: FatNode,
  ): Promise<Buffer> {
    if (offset + length > this.source.fileSize)
      throw fatMalformed(
        `data of ${subject} at byte ${String(offset)} is past the ${String(this.source.fileSize)} available image bytes`,
        offset,
        "directory",
      );
    return this.source.read(offset, length);
  }
}

const directoryNode = ({
  number,
  offset,
  firstCluster,
  size,
  subject,
  attributes = 0,
  modified = 0,
}: {
  readonly number: number;
  readonly offset: number;
  readonly firstCluster: number;
  readonly size: number;
  readonly subject: string;
  readonly attributes?: number;
  readonly modified?: number;
}): FatNode => ({
  number,
  offset,
  type: "directory",
  mode: 0,
  uid: firstCluster,
  gid: attributes,
  size,
  links: 1,
  modified,
  encrypted: false,
  firstCluster,
  subject,
});
