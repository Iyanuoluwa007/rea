import { describe, expect, it } from "vitest";

import {
  buildFatImage,
  type FatFixture,
  type FatFixtureNode,
  type FatFixtureOptions,
} from "../../tests/fixtures/fatImage.js";
import {
  expectImageContent,
  listFilesystemImage,
} from "../../tests/fixtures/filesystemImageListing.js";
import {
  DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS,
  type FilesystemImageReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { recognizeBoundedArtifactFormat } from "../domain/artifactFormatRecognition.js";
import { FatArtifactReader } from "./FatArtifactReader.js";

const listing = (
  bytes: Buffer,
  limits: Partial<FilesystemImageReaderLimits> = {},
  expandedBytes?: number,
) =>
  listFilesystemImage(
    bytes,
    (path) =>
      new FatArtifactReader(
        path,
        undefined,
        { ...DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS, ...limits },
        expandedBytes,
      ),
  );

const recognized = (bytes: Buffer) =>
  recognizeBoundedArtifactFormat({
    prefix: bytes.subarray(0, 32 * 1024),
    fileSize: bytes.length,
    xmlPlistSignature: false,
  });

const text = Buffer.from("timeout 5\n");
const large = Buffer.alloc(5_000, "0123456789abcdef");
const tree: readonly FatFixtureNode[] = [
  { path: "README.TXT", data: text },
  { path: "EFI", directory: true },
  { path: "EFI/Boot loader configuration.conf", data: text },
  { path: "EFI/\u6f22\u5b57 \u{1f600}.bin", data: large },
  { path: "EFI/PIECES.BIN", data: large, fragmented: true },
  { path: "EMPTY" },
];

const variants: readonly FatFixtureOptions[] = [
  { variant: "fat12" },
  { variant: "fat16" },
  { variant: "fat32" },
  { variant: "fat12", sectorSize: 4096 },
  { variant: "fat32", clusterSectors: 4 },
];

it.each(variants)("lists and reads files of %j", async (options) => {
  const image = buildFatImage(tree, options);
  const { entries, contents, coverage, metadata, omissions } = await listing(
    image.bytes,
  );
  expect([...entries.keys()].sort()).toEqual(
    tree.map((node) => node.path).sort(),
  );
  for (const { path, data, directory } of tree)
    if (!directory)
      expectImageContent(contents.get(path), data ?? Buffer.alloc(0));
  expect(coverage).toEqual({ status: "complete", limitations: [] });
  expect(omissions).toEqual([]);
  expect(metadata).toMatchObject({
    kind: "fat",
    variant: options.variant,
    oem_name: "REATEST",
    volume_label: "REA VOLUME",
    volume_serial: "1234abcd",
    sector_size: options.sectorSize ?? 512,
    declared_size: image.bytes.length,
    directory_count: 1,
    file_count: 5,
  });
  expect(entries.get("README.TXT")).toMatchObject({
    byteOffset: image.clusterOffset(image.firstCluster("README.TXT")),
    declaredSize: text.length,
    executable: false,
    formatMetadata: {
      kind: "fat-entry",
      first_cluster: image.firstCluster("README.TXT"),
      attributes: 0x20,
      modified_local: "2024-02-29T13:45:30",
      layout: "contiguous",
    },
  });
  expect(entries.get("EMPTY")).toMatchObject({
    formatMetadata: { layout: "empty", first_cluster: 0 },
  });
});

it("recognizes the boot sector and not a similar one", () => {
  const { bytes } = buildFatImage([]);
  expect(recognized(bytes)).toBe("fat");
  for (const [offset, value] of [
    [0, 0x4d],
    [16, 0],
    [13, 3],
    [21, 0],
    [510, 0],
  ] as const) {
    const changed = Buffer.from(bytes);
    changed[offset] = value;
    expect(recognized(changed)).not.toBe("fat");
  }
  expect(recognized(bytes.subarray(0, 511))).not.toBe("fat");
});

describe("names", () => {
  const names = async (image: FatFixture) => [
    ...(await listing(image.bytes)).entries.keys(),
  ];

  it("uses the short name when the long name belongs to another entry", async () => {
    const image = buildFatImage([{ path: "long name.txt" }]);
    image.bytes[image.entries.get("long name.txt")! - 32 + 13]! ^= 1;
    expect(await names(image)).toEqual(["F0~1"]);
  });

  it("uses the short name when part of the long name is missing", async () => {
    const image = buildFatImage([{ path: "a name of two parts.txt" }]);
    image.bytes[image.entries.get("a name of two parts.txt")! - 32] = 0xe5;
    expect(await names(image)).toEqual(["F0~1"]);
  });

  it("applies the lowercase flags of short names", async () => {
    const image = buildFatImage([{ path: "MIXED.TXT" }, { path: "LOWER.TXT" }]);
    image.bytes[image.entries.get("MIXED.TXT")! + 12] = 0x10;
    image.bytes[image.entries.get("LOWER.TXT")! + 12] = 0x18;
    expect(await names(image)).toEqual(["MIXED.txt", "lower.txt"]);
  });

  it("skips deleted entries", async () => {
    const image = buildFatImage([{ path: "GONE" }, { path: "KEPT" }]);
    image.bytes[image.entries.get("GONE")!] = 0xe5;
    expect(await names(image)).toEqual(["KEPT"]);
  });

  it("keeps the bytes of a short name that is not UTF-8", async () => {
    const image = buildFatImage([{ path: "x", shortName: "\u0005\u0084" }]);
    const { entries } = await listing(image.bytes);
    expect([...entries.values()]).toMatchObject([
      { path: "entry-0", formatMetadata: { name_hex: "e584" } },
    ]);
  });
});

describe("damaged images", () => {
  const damaged = (change: (image: FatFixture) => void) => {
    const image = buildFatImage([
      { path: "DIR", directory: true },
      { path: "DIR/INNER", data: text },
      { path: "BIG", data: large },
      { path: "LAST", data: text },
    ]);
    change(image);
    return listing(image.bytes);
  };

  it.each([
    ["is too short", 0xfff, "before the declared size"],
    ["points at a free cluster", 0, "invalid cluster 0"],
    ["points past the volume", 0xf00, "invalid cluster 3840"],
  ])("keeps other files when a chain %s", async (_name, next, reason) => {
    const { contents, coverage } = await damaged((image) =>
      image.setNext(image.firstCluster("BIG") + 1, next),
    );
    expect(contents.get("BIG")).toContain(reason);
    expectImageContent(contents.get("LAST"), text);
    expect(coverage?.status).toBe("unknown");
  });

  it("detects a file chain that loops", async () => {
    const { contents } = await damaged((image) => {
      const first = image.firstCluster("BIG");
      image.setNext(first + 1, first);
    });
    expect(contents.get("BIG")).toContain("contains a loop");
  });

  it("does not follow a directory that contains itself", async () => {
    const { entries, coverage } = await damaged((image) => {
      const inner = image.entries.get("DIR/INNER")!;
      image.bytes[inner + 11] = 0x10;
      image.bytes.writeUInt16LE(image.firstCluster("DIR"), inner + 26);
    });
    expect([...entries.keys()]).toEqual(["DIR", "BIG", "LAST", "DIR/INNER"]);
    expect(coverage?.limitations[0]).toContain("already listed");
  });

  it("reports a directory chain that loops", async () => {
    const { entries, coverage } = await damaged((image) => {
      const first = image.firstCluster("DIR");
      image.setNext(first + 3, first);
    });
    expect([...entries.keys()]).toEqual(["BIG", "LAST"]);
    expect(coverage?.limitations[0]).toContain("contains a loop");
  });

  it("refuses a file larger than the volume without following its chain", async () => {
    const { contents } = await damaged((image) =>
      image.bytes.writeUInt32LE(0xffff_ffff, image.entries.get("BIG")! + 28),
    );
    expect(contents.get("BIG")).toContain("more than the volume holds");
  });

  it("keeps an impossible time unknown", async () => {
    const { entries } = await damaged((image) =>
      image.bytes.writeUInt32LE(0, image.entries.get("LAST")! + 22),
    );
    expect(entries.get("LAST")).toMatchObject({
      formatMetadata: { modified_local: null },
    });
  });

  it("reports missing and extra bytes", async () => {
    const image = buildFatImage([{ path: "BIG", data: large }]);
    const end = image.clusterOffset(image.firstCluster("BIG") + 2);
    const cut = await listing(image.bytes.subarray(0, end));
    expect(cut.contents.get("BIG")).toContain("past the");
    expect(cut.coverage?.limitations[0]).toContain("are present");
    const longer = await listing(
      Buffer.concat([image.bytes, Buffer.alloc(512)]),
    );
    expect(longer.coverage?.limitations).toEqual([
      `512 byte(s) after the FAT filesystem, starting at offset ${String(image.bytes.length)}, were not examined.`,
    ]);
  });
});

it.each([
  ["entry_count", { entry_count: 1 }],
  ["directory_bytes", { directory_bytes: 1 }],
  ["path_bytes", { path_bytes: 1 }],
  ["mapping_bytes", { mapping_bytes: 1 }],
])("names artifact_limits.fat.%s when it is reached", async (field, limit) => {
  await expect(listing(buildFatImage(tree).bytes, limit)).rejects.toMatchObject(
    {
      readerLimit: { parameter: `artifact_limits.fat.${field}` },
    },
  );
});

it("reads clusters that two files share only for the first file", async () => {
  const image = buildFatImage([
    { path: "ONE", data: large },
    { path: "TWO", data: large },
    { path: "THREE", data: large },
  ]);
  const shared = image.firstCluster("ONE") + 1;
  image.setNext(image.firstCluster("TWO"), shared);
  const { contents, coverage } = await listing(image.bytes);
  expectImageContent(contents.get("ONE"), large);
  expectImageContent(contents.get("THREE"), large);
  expect(contents.get("TWO")).toContain(
    `uses cluster ${String(shared)}, which another file already uses`,
  );
  expect(coverage?.status).toBe("unknown");
});

it("counts file sizes toward the expansion limit", async () => {
  const image = buildFatImage([
    { path: "ONE", data: large },
    { path: "TWO", data: large },
  ]);
  await expect(listing(image.bytes, {}, 9_999)).rejects.toMatchObject({
    readerLimit: { parameter: "artifact_limits.expanded_bytes" },
  });
  expect((await listing(image.bytes, {}, 10_000)).entries.size).toBe(2);
});
