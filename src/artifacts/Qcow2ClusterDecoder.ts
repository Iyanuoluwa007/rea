import { inflateRawSync } from "node:zlib";

import { decodeZstandardFrames } from "../domain/compression/zstandardExactFrame.js";
import { zstandardFrameReads } from "../domain/compression/zstandardFrameWire.js";
import { reportedSystemCode } from "../kernel/reportedSystemCode.js";

const ZSTANDARD_MAGIC_BYTES = 4;

const firstFrame = (stored: Buffer): Buffer => {
  let end = ZSTANDARD_MAGIC_BYTES;
  const reads = zstandardFrameReads("zstd", 0);
  let step = reads.next();
  while (!step.done) {
    const start = end;
    end += step.value.length;
    if (end > stored.length) return stored;
    step = reads.next(stored.subarray(start, end));
  }
  return stored.subarray(0, end);
};

const inflated = (stored: Buffer, clusterSize: number): Buffer | undefined => {
  try {
    return inflateRawSync(stored, { maxOutputLength: clusterSize });
  } catch (cause: unknown) {
    if (reportedSystemCode(cause) === undefined) throw cause;
    return undefined;
  }
};

export const decodeQcow2Cluster = (
  stored: Buffer,
  compression: "zlib" | "zstd",
  clusterSize: number,
): Buffer | undefined => {
  if (compression === "zlib") {
    const bytes = inflated(stored, clusterSize);
    return bytes?.length === clusterSize ? bytes : undefined;
  }
  const decoded = decodeZstandardFrames(firstFrame(stored), {
    maxOutputLength: clusterSize,
  });
  return decoded.ok && decoded.bytes.length === clusterSize
    ? decoded.bytes
    : undefined;
};
