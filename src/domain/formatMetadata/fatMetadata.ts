import { z } from "zod";

import { offset, uint32, uint8 } from "./primitives.js";

export const fatMetadataSchema = z.strictObject({
  kind: z.literal("fat"),
  variant: z.enum(["fat12", "fat16", "fat32"]),
  oem_name: z.string().nullable(),
  volume_label: z.string().nullable(),
  volume_serial: z
    .string()
    .regex(/^[0-9a-f]{8}$/u)
    .nullable(),
  sector_size: uint32,
  cluster_size: uint32,
  cluster_count: uint32,
  declared_size: offset,
  directory_count: offset,
  file_count: offset,
});
export type FatMetadata = z.infer<typeof fatMetadataSchema>;

export const fatEntryMetadataSchema = z.strictObject({
  kind: z.literal("fat-entry"),
  first_cluster: uint32,
  attributes: uint8,
  modified_local: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/u)
    .nullable(),
  layout: z
    .enum(["contiguous", "fragmented", "empty", "unknown"])
    .exactOptional(),
  name_hex: z
    .string()
    .regex(/^(?:[0-9a-f]{2})+$/u)
    .exactOptional(),
});
export type FatEntryMetadata = z.infer<typeof fatEntryMetadataSchema>;
