import { z } from "zod";

import { offset } from "./primitives.js";

export const virtualDiskBlocksSchema = z.strictObject({
  total: offset,
  stored: offset,
  compressed: offset,
  zero: offset,
  unallocated: offset,
});
export type VirtualDiskBlockCounts = z.infer<typeof virtualDiskBlocksSchema>;
