import { z } from "zod";

import { byteRange, offset, uint32 } from "./primitives.js";

const guid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
const gptCopyState = z.enum(["valid", "damaged", "missing"]);

export const partitionedDiskMetadataSchema = z.strictObject({
  kind: z.literal("partitioned-disk"),
  scheme: z.enum(["mbr", "gpt"]),
  sector_size: z.union([z.literal(512), z.literal(4096)]),
  file_size: offset,
  disk_signature: z.string().regex(/^[0-9a-f]{8}$/u),
  partition_count: uint32,
  extended_partitions: z.array(byteRange),
  unpartitioned: z.array(byteRange),
  gpt: z
    .strictObject({
      disk_id: guid,
      header_source: z.enum(["primary", "backup"]),
      primary: gptCopyState,
      backup: gptCopyState,
      entries_checksum_matches: z.boolean(),
      entry_count: uint32,
      hybrid_mbr: z.boolean(),
    })
    .nullable(),
});
export type PartitionedDiskMetadata = z.infer<
  typeof partitionedDiskMetadataSchema
>;

export const diskPartitionMetadataSchema = z.strictObject({
  kind: z.literal("disk-partition"),
  number: uint32,
  role: z.enum(["primary", "logical", "gpt"]),
  type: z.union([z.string().regex(/^0x[0-9a-f]{2}$/u), guid]),
  type_name: z.string().nullable(),
  first_sector: offset,
  sector_count: offset,
  active: z.boolean().nullable(),
  name: z.string().nullable(),
  unique_id: guid.nullable(),
  attributes: z
    .string()
    .regex(/^0x[0-9a-f]{16}$/u)
    .nullable(),
});
export type DiskPartitionMetadata = z.infer<typeof diskPartitionMetadataSchema>;
