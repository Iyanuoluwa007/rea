import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { QCOW2_FIXTURE_CLUSTER, qcow2Image } from "../domain/qcow2.fixture.js";
import type { ArtifactEntry } from "../resources/index.js";
import { Qcow2ArtifactReader } from "./Qcow2ArtifactReader.js";

const SIZE = QCOW2_FIXTURE_CLUSTER;
const filled = (byte: number): Buffer => Buffer.alloc(SIZE, byte);
const text = (seed: string): Buffer =>
  Buffer.from(seed.repeat(SIZE)).subarray(0, SIZE);

const readerFor = async (bytes: Buffer, expandedBytes?: number) =>
  new Qcow2ArtifactReader(
    await createTestTempFile("rea-qcow2-", "disk.qcow2", bytes),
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
    return { entries, limitations, metadata: reader.formatMetadata()! };
  } finally {
    await reader.close();
  }
};
const disk = async (bytes: Buffer): Promise<Buffer> =>
  (await readArtifactEntries(await readerFor(bytes))).contents.get("disk.img")!;

describe("qcow2 disks", () => {
  it.each([2, 3])("rebuilds a version %i disk", async (version) => {
    const first = randomBytes(SIZE);
    const image = qcow2Image({
      version,
      clusters: [
        { stored: first },
        "unallocated",
        { packed: text("abc") },
        { packed: text("de") },
        { stored: filled(7) },
        { stored: filled(8) },
      ],
      diskSize: SIZE * 6 - 1536,
    });
    const { entries, limitations, metadata } = await inventory(image);
    expect(limitations).toEqual([]);
    expect(entries).toMatchObject([
      { path: "disk.img", declaredSize: SIZE * 6 - 1536, encrypted: false },
    ]);
    expect(metadata).toMatchObject({
      version,
      cluster_size: SIZE,
      compression: "zlib",
      encryption: "none",
      backing_file: null,
      clusters: {
        total: 6,
        stored: 3,
        compressed: 2,
        zero: 0,
        unallocated: 1,
      },
    });
    const expected = Buffer.concat([
      first,
      filled(0),
      text("abc"),
      text("de"),
      filled(7),
      filled(8),
    ]).subarray(0, SIZE * 6 - 1536);
    expect((await disk(image)).equals(expected)).toBe(true);
  });

  it("decodes adjacent zstd clusters", async () => {
    const image = qcow2Image({
      compression: 1,
      clusters: ["a", "bc", "def"].map((seed) => ({ packed: text(seed) })),
    });
    expect((await inventory(image)).metadata.compression).toBe("zstd");
    expect(
      (await disk(image)).equals(
        Buffer.concat([text("a"), text("bc"), text("def")]),
      ),
    ).toBe(true);
  });

  it("reads zero clusters without their stored bytes", async () => {
    const image = qcow2Image({
      clusters: [
        "zero",
        { entry: BigInt(SIZE * 4) | 1n },
        { stored: filled(9) },
      ],
    });
    expect((await inventory(image)).metadata.clusters?.zero).toBe(2);
    expect(
      (await disk(image)).equals(
        Buffer.concat([filled(0), filled(0), filled(9)]),
      ),
    ).toBe(true);
  });

  it("reads a missing L2 table as zeros", async () => {
    const image = qcow2Image({ clusters: [{ stored: filled(9) }] });
    image.fill(0, SIZE, SIZE * 2);
    expect((await inventory(image)).metadata.clusters).toMatchObject({
      total: 1,
      unallocated: 1,
    });
    expect((await disk(image)).equals(filled(0))).toBe(true);
  });

  it("reports a cluster cut off by the end of the file", async () => {
    const image = qcow2Image({ clusters: [{ stored: filled(9) }] });
    const cut = image.subarray(0, image.length - 1000);
    expect((await inventory(cut)).limitations).toEqual([
      "1 cluster(s) are cut off by the end of the file; their missing bytes read as 0.",
    ]);
    const bytes = await disk(cut);
    expect(bytes.subarray(0, SIZE - 1000).every((byte) => byte === 9)).toBe(
      true,
    );
    expect(bytes.subarray(SIZE - 1000).every((byte) => byte === 0)).toBe(true);
  });

  it("lists snapshots and reads the current disk", async () => {
    const image = qcow2Image({
      clusters: [{ stored: filled(1) }],
      snapshots: [
        { id: "1", name: "before" },
        { id: "2", name: "d\u00e9j\u00e0" },
      ],
    });
    const { limitations, metadata } = await inventory(image);
    expect(metadata.snapshot_count).toBe(2);
    expect(metadata.snapshots).toEqual([
      {
        id: "1",
        name: "before",
        created_utc: "1970-01-02T00:00:00Z",
        vm_state_bytes: 5,
      },
      {
        id: "2",
        name: "d\u00e9j\u00e0",
        created_utc: "1970-01-02T00:00:00Z",
        vm_state_bytes: 5,
      },
    ]);
    expect(limitations).toEqual([
      "2 internal snapshot(s) are not extracted; only the current disk is.",
    ]);
    expect((await disk(image)).equals(filled(1))).toBe(true);
  });

  it("is recognized by content", async () => {
    const { manifest, occurrences } = await scanCanonicalArtifactInventory(
      await createTestTempFile(
        "rea-qcow2-",
        "machine",
        qcow2Image({ clusters: [{ stored: filled(1) }] }),
      ),
    );
    expect(manifest.root_format).toBe("qcow2");
    expect(occurrences.map(({ logical_path }) => logical_path)).toContain(
      "disk.img",
    );
  });
});

describe("qcow2 disks REA cannot rebuild", () => {
  const clusters = [{ stored: filled(1) }];
  it.each([
    ["encrypted", { encryption: 2 }, "the disk is encrypted"],
    [
      "backed by another file",
      { backing: { name: "base.img", format: "raw" } },
      "differ from its backing file",
    ],
    [
      "with an external data file",
      { features: 4n, dataFile: "disk.raw" },
      "keeps its data in a separate file",
    ],
    ["with extended L2 entries", { features: 16n }, "extended L2 entries"],
    ["with an unknown feature", { features: 1n << 40n }, "does not know"],
    ["with unknown compression", { compression: 9 }, "unknown compression"],
  ])("lists a disk %s without bytes", async (_name, options, reason) => {
    const reader = await readerFor(qcow2Image({ clusters, ...options }));
    try {
      const entries: ArtifactEntry[] = [];
      for await (const entry of reader.entries()) entries.push(entry);
      expect(entries[0]?.limitations).toEqual([
        expect.stringContaining(reason),
      ]);
      expect(reader.formatMetadata()?.clusters).toBeNull();
      await expect(reader.open(entries[0]!)).rejects.toThrow(reason);
    } finally {
      await reader.close();
    }
  });

  it("names the backing and data files", async () => {
    const { metadata } = await inventory(
      qcow2Image({
        clusters,
        features: 7n,
        backing: { name: "base.img", format: "raw" },
        dataFile: "disk.raw",
      }),
    );
    expect(metadata).toMatchObject({
      dirty: true,
      corrupt: true,
      backing_file: { name: "base.img", format: "raw" },
      external_data_file: { name: "disk.raw" },
    });
  });
});

describe("damaged qcow2 files", () => {
  const image = (change?: (bytes: Buffer) => void): Buffer => {
    const bytes = qcow2Image({ clusters: [{ stored: filled(1) }] });
    change?.(bytes);
    return bytes;
  };
  it.each([
    ["a cut header", image().subarray(0, 60), "header needs 72 bytes"],
    [
      "version 1",
      image((bytes) => bytes.writeUInt32BE(1, 4)),
      "version 1 is not supported",
    ],
    [
      "a bad cluster size",
      image((bytes) => bytes.writeUInt32BE(30, 20)),
      "exponent 30",
    ],
    [
      "a bad header length",
      image((bytes) => bytes.writeUInt32BE(8, 100)),
      "header length 8",
    ],
    [
      "a short L1 table",
      image((bytes) => bytes.writeUInt32BE(0, 36)),
      "L1 table has 0 entries",
    ],
    [
      "a huge disk size",
      image((bytes) => bytes.fill(0xff, 24, 32)),
      "disk size is too large",
    ],
    [
      "a long backing name",
      image((bytes) => {
        bytes.writeBigUInt64BE(512n, 8);
        bytes.writeUInt32BE(5000, 16);
      }),
      "backing file name of 5000 bytes",
    ],
    [
      "an L2 table outside the file",
      image((bytes) => bytes.writeBigUInt64BE(BigInt(SIZE * 99), SIZE)),
      "L2 table 0 needs",
    ],
    [
      "a misaligned cluster",
      image((bytes) => bytes.writeBigUInt64BE(BigInt(SIZE + 512), SIZE * 2)),
      "not aligned to a cluster",
    ],
    [
      "a cluster outside the file",
      image((bytes) => bytes.writeBigUInt64BE(BigInt(SIZE * 99), SIZE * 2)),
      "cluster 0 needs",
    ],
  ])("refuses %s", async (_name, bytes, message) => {
    await expect(inventory(bytes)).rejects.toThrow(message);
  });

  it.each([0, 1])(
    "refuses a damaged compressed cluster (type %i)",
    async (compression) => {
      const bytes = qcow2Image({
        compression,
        clusters: [{ packed: randomBytes(SIZE) }],
      });
      bytes.fill(0xff, SIZE * 4, SIZE * 4 + 64);
      await expect(disk(bytes)).rejects.toThrow(
        `The compressed cluster at byte ${String(SIZE * 4)} does not decompress`,
      );
    },
  );

  it("applies the expansion limit to the disk size", async () => {
    const bytes = qcow2Image({ clusters: ["unallocated", "unallocated"] });
    await expect(inventory(bytes, SIZE * 2 - 1)).rejects.toThrow(
      "artifact_limits.expanded_bytes",
    );
    expect((await inventory(bytes, SIZE * 2)).entries).toHaveLength(1);
  });
});
