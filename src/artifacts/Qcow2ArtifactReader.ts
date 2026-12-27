import type { Qcow2Metadata } from "../domain/formatMetadata/qcow2Metadata.js";
import { parseQcow2Header, QCOW2_FORMAT } from "../domain/qcow2.js";
import {
  Qcow2ClusterMap,
  type Qcow2CompressedCluster,
} from "../domain/qcow2Clusters.js";
import type { VirtualDiskSource } from "../domain/virtualDisk.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { decodeQcow2Cluster } from "./Qcow2ClusterDecoder.js";
import {
  VirtualDiskArtifactReader,
  type VirtualDiskLayout,
} from "./VirtualDiskArtifactReader.js";

export class Qcow2ArtifactReader extends VirtualDiskArtifactReader<
  Qcow2Metadata,
  Qcow2CompressedCluster
> {
  override readonly format = QCOW2_FORMAT;
  protected override readonly malformedEntryLabel = "qcow2 disk";
  protected override readonly blockName = "cluster";

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytes?: number,
  ) {
    super(path, "qcow2", admitted, expandedBytes);
  }

  protected override async parse(
    fileSize: number,
    source: VirtualDiskSource,
  ): Promise<VirtualDiskLayout<Qcow2Metadata, Qcow2CompressedCluster>> {
    const { geometry, limitations, metadata, unavailable } =
      await parseQcow2Header(fileSize, source);
    const compression = metadata.compression === "zstd" ? "zstd" : "zlib";
    return {
      diskSize: geometry.diskSize,
      encrypted: metadata.encryption !== "none",
      unavailable,
      limitations,
      metadata: (clusters) => ({ ...metadata, clusters }),
      map: (disk) => new Qcow2ClusterMap(geometry, disk),
      decode: async ({ offset, length }, _index, load) =>
        decodeQcow2Cluster(
          await load(offset, length),
          compression,
          metadata.cluster_size,
        ),
    };
  }
}
