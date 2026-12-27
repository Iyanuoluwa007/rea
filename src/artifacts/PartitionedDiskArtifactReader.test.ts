import { describe, expect, it } from "vitest";

import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { recognizeArtifactFormat } from "../domain/artifactFormatRecognition.js";
import {
  gptDisk,
  LINUX_TYPE,
  patternDisk,
  writeMbr,
  type MbrFixtureEntry,
} from "../domain/partitionedDisk.fixture.js";
import type { ArtifactEntry } from "../resources/index.js";
import { PartitionedDiskArtifactReader } from "./PartitionedDiskArtifactReader.js";

const readerFor = async (bytes: Buffer, expandedBytes?: number) =>
  new PartitionedDiskArtifactReader(
    await createTestTempFile("rea-disk-", "disk.img", bytes),
    undefined,
    expandedBytes,
  );
const inventory = async (bytes: Buffer, expandedBytes?: number) => {
  const reader = await readerFor(bytes, expandedBytes);
  const entries: ArtifactEntry[] = [];
  const limitations: string[] = [];
  try {
    for await (const entry of reader.entries(undefined, {
      onCoverage: (coverage) => limitations.push(...coverage.limitations),
    }))
      entries.push(entry);
    return {
      entries,
      limitations,
      metadata: reader.formatMetadata()!,
      partitions: entries.map(({ formatMetadata }) => formatMetadata),
    };
  } finally {
    await reader.close();
  }
};
const contents = async (bytes: Buffer) =>
  (await readArtifactEntries(await readerFor(bytes))).contents;
const mbrDisk = (
  entries: readonly MbrFixtureEntry[],
  sectors = 128,
): Buffer => {
  const disk = patternDisk(sectors);
  writeMbr(disk, 0, entries);
  return disk;
};
const LINUX = { type: 0x83, first: 8, count: 4 };
const sectorsOf = (disk: Buffer, first: number, count: number): Buffer =>
  disk.subarray(first * 512, (first + count) * 512);

describe("partitioned disk recognition", () => {
  const recognize = (bytes: Buffer) =>
    recognizeArtifactFormat({
      prefix: bytes.subarray(0, 4096),
      fileSize: bytes.length,
      suffix: Buffer.alloc(0),
      espFlashLayout: false,
      iso9660Descriptor: Buffer.alloc(0),
      documentFormat: null,
      kubernetesAuditEvent: false,
    })?.format;

  it.each([
    ["an MBR disk", mbrDisk([LINUX]), "partitioned-disk"],
    [
      "a GPT disk",
      gptDisk({ entries: [{ type: LINUX_TYPE, first: 40, last: 47 }] }),
      "partitioned-disk",
    ],
    ["an empty table", mbrDisk([]), undefined],
    ["an invalid status byte", mbrDisk([{ ...LINUX, status: 1 }]), undefined],
    [
      "overlapping entries",
      mbrDisk([LINUX, { ...LINUX, first: 9 }]),
      undefined,
    ],
    [
      "a partition that starts outside the file",
      mbrDisk([{ ...LINUX, first: 5000 }]),
      undefined,
    ],
    ["a partition at sector 0", mbrDisk([{ ...LINUX, first: 0 }]), undefined],
    [
      "a table without a boot signature",
      Buffer.from(mbrDisk([LINUX])).fill(0, 510, 512),
      undefined,
    ],
    [
      "a DOS program",
      Buffer.from(mbrDisk([LINUX])).fill("MZ", 0, 2),
      undefined,
    ],
  ])("handles %s", (_name, bytes, expected) => {
    expect(recognize(bytes)).toBe(expected);
  });

  it("inventories partitions with their own hashes", async () => {
    const { manifest, occurrences } = await scanCanonicalArtifactInventory(
      await createTestTempFile("rea-disk-", "card", mbrDisk([LINUX])),
    );
    expect(manifest.root_format).toBe("partitioned-disk");
    expect(occurrences.map(({ logical_path }) => logical_path)).toContain(
      "partition-1.img",
    );
  });
});

describe("MBR disks", () => {
  it("reads primary and logical partitions", async () => {
    const disk = mbrDisk([
      { ...LINUX, status: 0x80 },
      { type: 0x05, first: 32, count: 64 },
    ]);
    disk.writeUInt32LE(0x12345678, 440);
    writeMbr(disk, 32, [
      { type: 0x83, first: 2, count: 3 },
      { type: 0x05, first: 16, count: 16 },
    ]);
    writeMbr(disk, 48, [{ type: 0x82, first: 1, count: 5 }]);
    const { entries, limitations, metadata, partitions } =
      await inventory(disk);
    expect(limitations).toEqual([]);
    expect(entries.map(({ path, byteOffset }) => [path, byteOffset])).toEqual([
      ["partition-1.img", 8 * 512],
      ["partition-5.img", 34 * 512],
      ["partition-6.img", 49 * 512],
    ]);
    expect(partitions).toMatchObject([
      { role: "primary", type: "0x83", type_name: "Linux", active: true },
      { role: "logical", type: "0x83", first_sector: 34, sector_count: 3 },
      { role: "logical", type: "0x82", type_name: "Linux swap" },
    ]);
    expect(metadata).toMatchObject({
      scheme: "mbr",
      disk_signature: "12345678",
      partition_count: 3,
      extended_partitions: [{ offset: 32 * 512, length: 64 * 512 }],
      gpt: null,
    });
    expect(metadata.unpartitioned).toEqual([
      { offset: 0, length: 8 * 512 },
      { offset: 12 * 512, length: 22 * 512 },
      { offset: 37 * 512, length: 12 * 512 },
      { offset: 54 * 512, length: 74 * 512 },
    ]);
    const read = await contents(disk);
    expect(read.get("partition-6.img")!.equals(sectorsOf(disk, 49, 5))).toBe(
      true,
    );
  });

  it("lists a partition cut off by the end of the file without bytes", async () => {
    const disk = mbrDisk([LINUX, { type: 0x0c, first: 120, count: 100 }]);
    const reader = await readerFor(disk);
    try {
      const entries: ArtifactEntry[] = [];
      for await (const entry of reader.entries()) entries.push(entry);
      expect(entries[1]?.limitations).toEqual([
        "Partition bytes are unavailable: the partition ends at byte 112640, past the end of the 65536-byte file.",
      ]);
      await expect(reader.open(entries[1]!)).rejects.toThrow(
        "Disk partition partition-2.img cannot be read",
      );
    } finally {
      await reader.close();
    }
    expect((await inventory(disk)).limitations).toEqual([
      "partition-2.img: the partition ends at byte 112640, past the end of the 65536-byte file.",
    ]);
  });

  const extendedAt = (first: number) =>
    mbrDisk([LINUX, { type: 0x05, first, count: 64 }]);
  const looped = extendedAt(32);
  writeMbr(looped, 32, [
    { type: 0x83, first: 1, count: 1 },
    { type: 0x05, first: 0, count: 1 },
  ]);
  it.each([
    ["repeats", looped, "sector 32: it repeats"],
    ["has no record", extendedAt(32), "sector 32: it holds no partition"],
    ["leaves the file", extendedAt(4000), "sector 4000: it is outside"],
  ])(
    "reports a logical partition list that %s",
    async (_name, disk, reason) => {
      const { entries, limitations } = await inventory(disk);
      expect(entries[0]?.path).toBe("partition-1.img");
      expect(limitations).toEqual([expect.stringContaining(reason)]);
    },
  );

  it("bounds the number of logical partition records", async () => {
    const disk = mbrDisk([{ type: 0x05, first: 8, count: 2000 }], 1100);
    for (let index = 0; index <= 1024; index += 1)
      writeMbr(disk, 8 + index, [{ type: 0x05, first: index + 1, count: 1 }]);
    await expect(inventory(disk)).rejects.toThrow(
      "more than 1024 logical partition records",
    );
  });
});

describe("GPT disks", () => {
  const entries = [
    { type: LINUX_TYPE, first: 40, last: 47, name: "root \u00e9" },
    { type: "ff".repeat(16), first: 60, last: 60 },
  ];

  it.each([512, 4096])("reads a disk with %i-byte sectors", async (size) => {
    const disk = gptDisk({ entries, sectorSize: size });
    const { limitations, metadata, partitions } = await inventory(disk);
    expect(limitations).toEqual([]);
    expect(metadata).toMatchObject({
      scheme: "gpt",
      sector_size: size,
      partition_count: 2,
      gpt: {
        disk_id: "33221100-5544-7766-8899-aabbccddeeff",
        header_source: "primary",
        primary: "valid",
        backup: "valid",
        entries_checksum_matches: true,
        entry_count: 128,
        hybrid_mbr: false,
      },
    });
    expect(partitions).toMatchObject([
      {
        number: 1,
        type: "0fc63daf-8483-4772-8e79-3d69d8477de4",
        type_name: "Linux filesystem",
        name: "root \u00e9",
        first_sector: 40,
        sector_count: 8,
        attributes: "0x0000000000000004",
      },
      { number: 2, type_name: null, sector_count: 1 },
    ]);
    const read = await contents(disk);
    expect(
      read.get("partition-1.img")!.equals(disk.subarray(40 * size, 48 * size)),
    ).toBe(true);
  });

  it("uses the backup when the primary header is damaged", async () => {
    const disk = gptDisk({ entries });
    disk[512 + 60]! ^= 0xff;
    const { limitations, metadata } = await inventory(disk);
    expect(metadata.gpt).toMatchObject({
      header_source: "backup",
      primary: "damaged",
    });
    expect(metadata.partition_count).toBe(2);
    expect(limitations).toEqual([
      "The primary GPT header is damaged, so the backup at the end of the disk was used.",
    ]);
  });

  it("reads a disk whose backup is missing", async () => {
    const disk = gptDisk({ entries }).subarray(0, 200 * 512);
    const { limitations, metadata } = await inventory(disk);
    expect(metadata.gpt?.backup).toBe("missing");
    expect(limitations).toEqual([]);
  });

  it("falls back to the MBR when no GPT header is valid", async () => {
    const disk = gptDisk({ entries });
    disk.fill(0, 512, 1024).fill(0, disk.length - 512);
    const { limitations, metadata, partitions } = await inventory(disk);
    expect(metadata.scheme).toBe("mbr");
    expect(partitions).toMatchObject([{ type_name: "GPT protective" }]);
    expect(limitations).toEqual([
      "The disk declares a GPT, but neither of its headers is valid. Only the MBR entries are listed.",
    ]);
  });

  it("reports damaged entries, invalid ranges and overlaps", async () => {
    const disk = gptDisk({
      entries: [
        ...entries,
        { type: LINUX_TYPE, first: 44, last: 50 },
        { type: LINUX_TYPE, first: 9, last: 2 },
      ],
    });
    disk[1024 + 56]! ^= 1;
    const { limitations, metadata } = await inventory(disk);
    expect(metadata.gpt?.entries_checksum_matches).toBe(false);
    expect(limitations).toEqual([
      "The GPT entry array does not match its checksum.",
      "GPT entry 4 has an invalid sector range and is not listed.",
      "Some partitions overlap.",
    ]);
  });

  it("bounds the GPT entry array", async () => {
    const disk = gptDisk({
      entries,
      sectors: 5000,
      entryCount: 8193,
      tableSectors: 2049,
    });
    await expect(inventory(disk)).rejects.toThrow(
      "GPT entry array holds 1048704 bytes",
    );
  });

  it("counts overlapping partitions toward the expansion limit", async () => {
    const disk = gptDisk({
      entries: Array.from({ length: 100 }, () => ({
        type: LINUX_TYPE,
        first: 40,
        last: 139,
      })),
    });
    await expect(inventory(disk, 5_119_999)).rejects.toThrow(
      "artifact_limits.expanded_bytes",
    );
    expect((await inventory(disk, 5_120_000)).entries).toHaveLength(100);
  });
});

it("refuses a file without a partition table", async () => {
  await expect(inventory(patternDisk(4))).rejects.toThrow(
    "Disk has no partition table in its first sector",
  );
});
