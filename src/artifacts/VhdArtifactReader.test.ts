import { describe, expect, it } from "vitest";

import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { recognizeArtifactFormat } from "../domain/artifactFormatRecognition.js";
import {
  dynamicVhd,
  fixedVhd,
  VHD_FIXTURE_BLOCK as BLOCK,
  vhdFooter,
} from "../domain/vhd.fixture.js";
import type { ArtifactEntry } from "../resources/index.js";
import { storedZip } from "../../tests/fixtures/model/pytorch.js";
import { VhdArtifactReader } from "./VhdArtifactReader.js";

const block = (seed: number, length = BLOCK): Buffer =>
  Buffer.from(Array.from({ length }, (_, at) => (at * 7 + seed) & 0xff));
const DISK = Buffer.concat([block(1), block(2)]);
DISK.set([0x55, 0xaa], 510);
const UNBOOTABLE = Buffer.concat([block(1), block(2)]);

const readerFor = async (bytes: Buffer, expandedBytes?: number) =>
  new VhdArtifactReader(
    await createTestTempFile("rea-vhd-", "disk.vhd", bytes),
    undefined,
    expandedBytes,
  );
const disk = async (bytes: Buffer, expandedBytes?: number): Promise<Buffer> => {
  const { contents } = await readArtifactEntries(
    await readerFor(bytes, expandedBytes),
  );
  return contents.get("disk.img")!;
};
const inventory = async (bytes: Buffer, expandedBytes?: number) => {
  const reader = await readerFor(bytes, expandedBytes);
  const entries: ArtifactEntry[] = [];
  const limitations: string[] = [];
  try {
    for await (const entry of reader.entries(undefined, {
      onCoverage: (coverage) => limitations.push(...coverage.limitations),
    }))
      entries.push(entry);
    return { entries, limitations, metadata: reader.formatMetadata() };
  } finally {
    await reader.close();
  }
};
const damaged = (bytes: Buffer, offset: number): Buffer => {
  const copy = Buffer.from(bytes);
  copy[offset]! ^= 0xff;
  return copy;
};

describe("VHD recognition", () => {
  const recognize = (bytes: Buffer, suffix: Buffer | undefined) =>
    recognizeArtifactFormat({
      prefix: bytes.subarray(0, 4096),
      fileSize: bytes.length,
      suffix,
      espFlashLayout: false,
      iso9660Descriptor: Buffer.alloc(0),
      documentFormat: null,
      kubernetesAuditEvent: false,
    });

  it.each([
    ["a fixed disk", fixedVhd(DISK), "vhd"],
    ["a dynamic disk", dynamicVhd({ diskSize: BLOCK, blocks: [null] }), "vhd"],
    ["a damaged fixed footer", damaged(fixedVhd(DISK), DISK.length + 9), null],
    ["a raw disk", DISK, null],
    ["a fixed disk without a boot sector", fixedVhd(UNBOOTABLE), null],
  ])("handles %s", (_name, bytes, format) => {
    expect(recognize(bytes, bytes.subarray(-512))?.format ?? null).toBe(format);
  });

  it("asks for the file end only when a footer could be there", () => {
    expect(recognize(DISK, undefined)).toMatchObject({
      state: "needs-input",
      format: "vhd",
    });
    expect(recognize(DISK.subarray(0, -1), undefined)).toBeUndefined();
    expect(recognize(UNBOOTABLE, undefined)).toBeUndefined();
  });

  it("inventories fixed disks at the root and inside a ZIP", async () => {
    const bytes = fixedVhd(DISK);
    const root = await scanCanonicalArtifactInventory(
      await createTestTempFile("rea-vhd-", "disk.bin", bytes),
    );
    expect(root.manifest.root_format).toBe("vhd");
    const nested = await scanCanonicalArtifactInventory(
      await createTestTempFile(
        "rea-vhd-",
        "disk.zip",
        storedZip([["disk.bin", bytes]]),
      ),
    );
    expect(
      nested.occurrences.find(({ logical_path }) => logical_path === "disk.bin")
        ?.artifact_format,
    ).toBe("vhd");
  });
});

describe("VHD reader", () => {
  it("reads a fixed disk", async () => {
    const bytes = fixedVhd(DISK);
    expect((await disk(bytes)).equals(DISK)).toBe(true);
    const { entries, limitations, metadata } = await inventory(bytes);
    expect(limitations).toEqual([]);
    expect(entries).toMatchObject([
      { path: "disk.img", byteOffset: 0, declaredSize: DISK.length },
    ]);
    expect(metadata).toMatchObject({
      disk_type: "fixed",
      disk_size: DISK.length,
      footer_source: "end",
      created_utc: "2000-01-02T00:00:00Z",
      creator_application: "rea",
      creator_host: "Wi2k",
      geometry: { cylinders: 17, heads: 4, sectors_per_track: 17 },
      unique_id: "00010203-0405-0607-0809-0a0b0c0d0e0f",
      blocks: null,
      parent: null,
    });
  });

  it("reports bytes between a fixed disk and its footer", async () => {
    const bytes = fixedVhd(DISK, 512);
    expect((await disk(bytes)).equals(DISK)).toBe(true);
    expect((await inventory(bytes)).limitations).toEqual([
      "512 bytes between the disk data and the footer are not part of the disk.",
    ]);
  });

  it("rebuilds a dynamic disk with unused blocks and a short last block", async () => {
    const bytes = dynamicVhd({
      diskSize: 3 * BLOCK + 512,
      blocks: [block(1), null, block(2), block(3)],
    });
    const { limitations, metadata } = await inventory(bytes);
    expect(limitations).toEqual([]);
    expect(metadata?.blocks).toEqual({
      block_size: BLOCK,
      table_offset: 1536,
      table_entries: 4,
      disk_blocks: 4,
      stored_blocks: 3,
      header_checksum_matches: true,
    });
    expect(
      (await disk(bytes)).equals(
        Buffer.concat([
          block(1),
          Buffer.alloc(BLOCK),
          block(2),
          block(3).subarray(0, 512),
        ]),
      ),
    ).toBe(true);
  });

  it("reads sectors the block bitmap leaves out as zeros", async () => {
    const bitmap = Buffer.alloc(512);
    bitmap[0] = 0b0110_0001;
    const expected = Buffer.from(block(9));
    expected.fill(0, 0, 512).fill(0, 3 * 512, 7 * 512);
    const bytes = dynamicVhd({
      diskSize: BLOCK,
      blocks: [block(9)],
      bitmaps: [bitmap],
    });
    expect((await disk(bytes)).equals(expected)).toBe(true);
  });

  it("reads blocks larger than one output chunk", async () => {
    const large = 512 * 1024;
    const blocks = [block(4, large), block(5, large)];
    const bytes = dynamicVhd({
      diskSize: 2 * large,
      blockSize: large,
      blocks,
    });
    expect((await disk(bytes)).equals(Buffer.concat(blocks))).toBe(true);
  });

  it("lists a differencing disk without bytes and names its parent", async () => {
    const bytes = dynamicVhd({
      type: 4,
      diskSize: BLOCK,
      blocks: [block(1)],
      parentName: "base.vhd",
      parentPath: ".\\base.vhd",
    });
    const reader = await readerFor(bytes);
    try {
      const entries: ArtifactEntry[] = [];
      for await (const entry of reader.entries()) entries.push(entry);
      expect(entries).toMatchObject([
        {
          path: "disk.img",
          limitations: [
            "Disk bytes are unavailable: a differencing VHD stores only the sectors that differ from its parent.",
          ],
        },
      ]);
      expect(reader.formatMetadata()?.parent).toMatchObject({
        name: "base.vhd",
        locators: [{ platform_code: "W2ru", path: ".\\base.vhd" }],
      });
      await expect(reader.open(entries[0]!)).rejects.toThrow(
        "VHD disk disk.img cannot be read",
      );
    } finally {
      await reader.close();
    }
  });

  it("uses the footer copy when the end of a dynamic disk is damaged", async () => {
    const bytes = dynamicVhd({ diskSize: BLOCK, blocks: [block(1)] });
    const cut = damaged(bytes, bytes.length - 500);
    expect((await disk(cut)).equals(block(1))).toBe(true);
    const { limitations, metadata } = await inventory(cut);
    expect(metadata?.footer_source).toBe("start-copy");
    expect(limitations).toEqual([
      "The footer at the end of the file is missing or damaged, so its copy at the start was used.",
    ]);
  });

  it("reports checksums that do not match", async () => {
    const bytes = dynamicVhd({ diskSize: BLOCK, blocks: [block(1)] });
    const both = damaged(damaged(bytes, 100), bytes.length - 412);
    const { limitations, metadata } = await inventory(damaged(both, 512 + 700));
    expect(metadata).toMatchObject({
      footer_checksum_matches: false,
      blocks: { header_checksum_matches: false },
    });
    expect(limitations).toEqual([
      "The VHD footer checksum does not match.",
      "The VHD dynamic header checksum does not match.",
    ]);
  });
});

describe("VHD refusals", () => {
  const dynamic = { diskSize: 2 * BLOCK, blocks: [block(1), null] };
  it.each([
    [
      "a fixed disk cut short",
      Buffer.concat([block(1), vhdFooter({ type: 2, diskSize: DISK.length })]),
      "VHD disk data needs 8192 bytes",
    ],
    [
      "an unknown disk type",
      Buffer.concat([DISK, vhdFooter({ type: 5, diskSize: DISK.length })]),
      "VHD disk type 5 is not supported",
    ],
    [
      "an unknown version",
      Buffer.concat([
        DISK,
        vhdFooter({ type: 2, diskSize: DISK.length, version: 0x2_0000 }),
      ]),
      "VHD format version 2 is not supported",
    ],
    [
      "a dynamic header outside the file",
      Buffer.concat([
        DISK,
        vhdFooter({ type: 3, diskSize: BLOCK, headerOffset: 1n << 40n }),
      ]),
      "VHD dynamic header needs 1024 bytes",
    ],
    [
      "a dynamic header without its tag",
      Buffer.concat([DISK, vhdFooter({ type: 3, diskSize: BLOCK })]),
      "VHD dynamic header has no cxsparse tag",
    ],
    [
      "a table with too few entries",
      dynamicVhd({ ...dynamic, tableEntries: 1 }),
      "VHD block table has 1 entries, but the disk needs 2",
    ],
    [
      "a table that does not fit",
      dynamicVhd({
        ...dynamic,
        diskSize: BLOCK * 1_000_000,
        tableEntries: 1_000_000,
      }),
      "VHD block table needs 4000000 bytes",
    ],
    [
      "a block outside the file",
      dynamicVhd({ ...dynamic, table: [9999] }),
      "VHD block 0 needs 4608 bytes",
    ],
    [
      "a block size that is not a power of two",
      dynamicVhd({ ...dynamic, blockSize: 5000 }),
      "VHD block size 5000 is not a power of two",
    ],
    ["a file without a footer", DISK, "VHD has no conectix footer"],
    ["a short file", Buffer.from("conectix"), "VHD footer needs 512 bytes"],
  ])("refuses %s", async (_name, bytes, message) => {
    await expect(inventory(bytes)).rejects.toThrow(message);
  });

  it("applies the expansion limit to the disk size", async () => {
    const bytes = dynamicVhd({
      diskSize: 64 * BLOCK,
      blocks: Array.from({ length: 64 }, () => null),
    });
    await expect(inventory(bytes, 63 * BLOCK)).rejects.toThrow(
      "artifact_limits.expanded_bytes",
    );
    expect((await disk(bytes, 64 * BLOCK)).length).toBe(64 * BLOCK);
  });
});
