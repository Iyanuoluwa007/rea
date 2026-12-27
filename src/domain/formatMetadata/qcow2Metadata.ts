import { z } from "zod";

import { offset, uint32 } from "./primitives.js";

const qcow2SnapshotSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  created_utc: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u),
  vm_state_bytes: uint32,
});
export type Qcow2Snapshot = z.infer<typeof qcow2SnapshotSchema>;

export const qcow2MetadataSchema = z.strictObject({
  kind: z.literal("qcow2"),
  version: z.union([z.literal(2), z.literal(3)]),
  file_size: offset,
  disk_size: offset,
  cluster_size: uint32,
  compression: z.enum(["zlib", "zstd", "unknown"]),
  encryption: z.enum(["none", "aes", "luks", "unknown"]),
  incompatible_features: z.string().regex(/^0x[0-9a-f]{16}$/u),
  dirty: z.boolean(),
  corrupt: z.boolean(),
  extended_l2: z.boolean(),
  backing_file: z
    .strictObject({ name: z.string(), format: z.string().nullable() })
    .nullable(),
  external_data_file: z
    .strictObject({ name: z.string().nullable() })
    .nullable(),
  snapshot_count: uint32,
  snapshots: z.array(qcow2SnapshotSchema),
  clusters: z
    .strictObject({
      total: offset,
      stored: offset,
      compressed: offset,
      zero: offset,
      unallocated: offset,
    })
    .nullable(),
});
export type Qcow2Metadata = z.infer<typeof qcow2MetadataSchema>;
export type Qcow2ClusterCounts = NonNullable<Qcow2Metadata["clusters"]>;
