import { z } from "zod";

import { offset, uint16, uint32, uint8 } from "./primitives.js";

const guid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
const utcSecond = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u);

const vhdParentLocatorSchema = z.strictObject({
  platform_code: z.string(),
  offset: z.number().int().min(0),
  length: uint32,
  path: z.string().nullable(),
});

const vhdParentSchema = z.strictObject({
  unique_id: guid,
  modified_utc: utcSecond,
  name: z.string(),
  locators: z.array(vhdParentLocatorSchema),
});
export type VhdParent = z.infer<typeof vhdParentSchema>;

export const vhdMetadataSchema = z.strictObject({
  kind: z.literal("vhd"),
  disk_type: z.enum(["fixed", "dynamic", "differencing"]),
  file_size: offset,
  disk_size: offset,
  original_size: offset,
  footer_source: z.enum(["end", "start-copy"]),
  footer_checksum_matches: z.boolean(),
  features: uint32,
  created_utc: utcSecond,
  creator_application: z.string(),
  creator_version: uint32,
  creator_host: z.string(),
  geometry: z.strictObject({
    cylinders: uint16,
    heads: uint8,
    sectors_per_track: uint8,
  }),
  unique_id: guid,
  saved_state: z.boolean(),
  blocks: z
    .strictObject({
      block_size: uint32,
      table_offset: offset,
      table_entries: uint32,
      disk_blocks: uint32,
      stored_blocks: uint32,
      header_checksum_matches: z.boolean(),
    })
    .nullable(),
  parent: vhdParentSchema.nullable(),
});
export type VhdMetadata = z.infer<typeof vhdMetadataSchema>;
