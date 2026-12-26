import { z } from "zod";

import { byteRange, offset, uint16, uint32 } from "./primitives.js";

export const cabinetCompressionSchema = z.enum([
  "none",
  "mszip",
  "quantum",
  "lzx",
  "unknown",
]);
export type CabinetCompression = z.infer<typeof cabinetCompressionSchema>;

const linkedCabinet = z.strictObject({ name: z.string(), disk: z.string() });
export type LinkedCabinet = z.infer<typeof linkedCabinet>;

export const cabinetMetadataSchema = z.strictObject({
  kind: z.literal("cabinet"),
  file_size: offset,
  declared_size: uint32,
  set_id: uint16,
  set_index: uint16,
  folder_count: uint16,
  declared_file_count: uint16,
  previous_cabinet: linkedCabinet.nullable(),
  next_cabinet: linkedCabinet.nullable(),
  signature: byteRange.nullable(),
});
export type CabinetMetadata = z.infer<typeof cabinetMetadataSchema>;

export const cabinetEntryMetadataSchema = z.strictObject({
  kind: z.literal("cabinet-entry"),
  index: uint16,
  stored_name: z.string().nullable(),
  stored_name_hex: z
    .string()
    .regex(/^(?:[0-9a-f]{2})+$/u)
    .exactOptional(),
  folder: uint16,
  folder_offset: uint32,
  compression: cabinetCompressionSchema,
  attributes: uint16,
  modified_local: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/u)
    .nullable(),
});
export type CabinetEntryMetadata = z.infer<typeof cabinetEntryMetadataSchema>;
