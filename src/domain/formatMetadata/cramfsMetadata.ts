import { z } from "zod";

import { offset, uint16, uint32, uint8 } from "./primitives.js";

export const cramfsMetadataSchema = z.strictObject({
  kind: z.literal("cramfs"),
  byte_order: z.enum(["little", "big"]),
  superblock_offset: offset,
  volume_name: z.string().nullable(),
  declared_size: uint32,
  features: z.array(z.string()),
  edition: uint32.nullable(),
  block_count: uint32.nullable(),
  inode_count: uint32.nullable(),
  checksum: z.enum(["matched", "mismatched"]).nullable(),
  directory_count: offset,
  file_count: offset,
  symlink_count: offset,
  special_node_count: offset,
});
export type CramfsMetadata = z.infer<typeof cramfsMetadataSchema>;

export const cramfsEntryMetadataSchema = z.strictObject({
  kind: z.literal("cramfs-entry"),
  inode_offset: offset,
  mode: uint16,
  uid: uint16,
  gid: uint8,
  layout: z
    .enum([
      "contiguous",
      "fragmented",
      "sparse",
      "compressed",
      "empty",
      "unknown",
    ])
    .exactOptional(),
  name_hex: z
    .string()
    .regex(/^(?:[0-9a-f]{2})+$/u)
    .exactOptional(),
});
export type CramfsEntryMetadata = z.infer<typeof cramfsEntryMetadataSchema>;
