import { z } from "zod";

import { byteRange, offset, uint16, uint32 } from "./primitives.js";

export const pharCompressionSchema = z.enum([
  "none",
  "deflate",
  "bzip2",
  "unknown",
]);
export type PharCompression = z.infer<typeof pharCompressionSchema>;

export const pharSignatureSchema = z.strictObject({
  algorithm: z.enum([
    "md5",
    "sha1",
    "sha256",
    "sha512",
    "openssl-sha1",
    "openssl-sha256",
    "openssl-sha512",
    "unknown",
  ]),
  type: uint32,
  range: byteRange,
  value_hex: z.string().regex(/^(?:[0-9a-f]{2})*$/u),
  digest_matches: z.boolean().nullable(),
});
export type PharSignature = z.infer<typeof pharSignatureSchema>;

export const pharMetadataSchema = z.strictObject({
  kind: z.literal("phar"),
  file_size: offset,
  stub_size: offset,
  manifest: byteRange,
  api_version: z.string().regex(/^\d{1,2}\.\d{1,2}\.\d{1,2}$/u),
  flags: uint32,
  alias: z.string().nullable(),
  declared_file_count: uint32,
  serialized_metadata: byteRange.nullable(),
  signature: pharSignatureSchema.nullable(),
});
export type PharMetadata = z.infer<typeof pharMetadataSchema>;

export const pharEntryMetadataSchema = z.strictObject({
  kind: z.literal("phar-entry"),
  index: uint32,
  stored_name: z.string().nullable(),
  stored_name_hex: z
    .string()
    .regex(/^(?:[0-9a-f]{2})+$/u)
    .exactOptional(),
  compression: pharCompressionSchema,
  flags: uint32,
  permissions: uint16,
  modified_utc: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u),
  crc32: z.string().regex(/^[0-9a-f]{8}$/u),
  serialized_metadata: byteRange.nullable(),
});
export type PharEntryMetadata = z.infer<typeof pharEntryMetadataSchema>;
