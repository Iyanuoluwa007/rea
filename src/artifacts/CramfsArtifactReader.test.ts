import { describe, expect, it } from "vitest";

import {
  EXTENDED_POINTER_BLOCKS,
  extendedPointerImage,
  MKFS_CRAMFS_IMAGES,
  updateCramfsChecksum,
} from "../../tests/fixtures/cramfsImage.js";
import {
  expectImageContent,
  listFilesystemImage,
} from "../../tests/fixtures/filesystemImageListing.js";
import {
  DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS,
  type FilesystemImageReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { recognizeBoundedArtifactFormat } from "../domain/artifactFormatRecognition.js";
import { CramfsArtifactReader } from "./CramfsArtifactReader.js";

const listing = (
  bytes: Buffer,
  limits: Partial<FilesystemImageReaderLimits> = {},
  expandedBytes?: number,
) =>
  listFilesystemImage(
    bytes,
    (path) =>
      new CramfsArtifactReader(
        path,
        undefined,
        { ...DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS, ...limits },
        expandedBytes,
      ),
  );

const recognized = (bytes: Buffer) =>
  recognizeBoundedArtifactFormat({
    prefix: bytes.subarray(0, 4096),
    fileSize: bytes.length,
    xmlPlistSignature: false,
  });

const holes = Buffer.concat([
  Buffer.from("0123456789abcdef\n".repeat(353).slice(0, 6000)),
  Buffer.alloc(9000),
  Buffer.from("end\n"),
]);
const hello = Buffer.from("hello\n");
const little = () => MKFS_CRAMFS_IMAGES[0].bytes();

it.each(MKFS_CRAMFS_IMAGES)(
  "lists and reads an image made with mkfs.cramfs $options",
  async ({ options, byteOrder, bytes }) => {
    const { contents, coverage, entries, metadata, omissions } =
      await listing(bytes());
    expect([...entries.keys()].sort()).toEqual([
      "dir",
      "dir/copy",
      "dir/holes",
      "dir/link",
      "dir/sub",
      "dir/sub/nothing",
      "empty",
      "hello.txt",
    ]);
    expectImageContent(contents.get("hello.txt"), hello);
    expectImageContent(contents.get("dir/copy"), hello);
    expectImageContent(contents.get("dir/holes"), holes);
    expectImageContent(contents.get("dir/sub/nothing"), Buffer.alloc(0));
    expect(omissions).toEqual([{ path: "queue", kind: "fifo" }]);
    expect(coverage).toEqual({ status: "complete", limitations: [] });
    expect(entries.get("dir/link")).toMatchObject({
      kind: "symlink",
      linkTarget: { text: "../hello.txt" },
    });
    expect(entries.get("hello.txt")).toMatchObject({
      declaredSize: 6,
      formatMetadata: {
        kind: "cramfs-entry",
        mode: 0o644,
        uid: 1000,
        gid: 50,
        layout: "compressed",
      },
    });
    expect(entries.get("dir/copy")).toMatchObject({
      executable: true,
      formatMetadata: { mode: 0o4755, uid: 0, gid: 0 },
    });
    expect(metadata).toEqual({
      kind: "cramfs",
      byte_order: byteOrder,
      superblock_offset: options === "-p" ? 512 : 0,
      volume_name: "small",
      declared_size: 4096,
      features: ["fsid_version_2", "sorted_dirs"],
      edition: 3,
      block_count: 6,
      inode_count: 10,
      checksum: "matched",
      directory_count: 3,
      file_count: 4,
      symlink_count: 1,
      special_node_count: 1,
    });
  },
);

it("reads stored and directly addressed blocks", async () => {
  const image = extendedPointerImage();
  const { contents, coverage, metadata } = await listing(image);
  expectImageContent(
    contents.get("file"),
    Buffer.concat(EXTENDED_POINTER_BLOCKS.map((block) => block.data)),
  );
  expect(coverage?.status).toBe("complete");
  expect(metadata).toMatchObject({
    features: ["fsid_version_2", "sorted_dirs", "ext_block_pointers"],
  });
});

it("recognizes the superblock at bytes 0 and 512 in either byte order", () => {
  for (const { bytes } of MKFS_CRAMFS_IMAGES) {
    const image = bytes();
    expect(recognized(image)).toBe("cramfs");
    const place = image.indexOf("Compressed ROMFS");
    image[place] = 0;
    expect(recognized(image)).not.toBe("cramfs");
  }
  const image = little();
  image[0] = 0;
  expect(recognized(image)).not.toBe("cramfs");
});

describe("damaged images", () => {
  const inodeOffset = async (path: string): Promise<number> => {
    const { entries } = await listing(little());
    const metadata = entries.get(path)?.formatMetadata;
    if (metadata?.kind !== "cramfs-entry") throw new Error(`no ${path}`);
    return metadata.inode_offset;
  };
  const dataOffset = (bytes: Buffer, inode: number) =>
    (bytes.readUInt32LE(inode + 8) >>> 6) * 4;

  it("reports a checksum mismatch and still lists the files", async () => {
    const bytes = little();
    bytes[bytes.length - 1]! ^= 1;
    const { coverage, entries, metadata } = await listing(bytes);
    expect(entries.size).toBe(8);
    expect(metadata).toMatchObject({ checksum: "mismatched" });
    expect(coverage).toEqual({
      status: "unknown",
      limitations: [
        "The cramfs image does not match its stored checksum, so its contents may be damaged.",
      ],
    });
  });

  it("does not compare the checksum of a cut image", async () => {
    const { coverage, metadata } = await listing(little().subarray(0, 4000));
    expect(metadata).toMatchObject({ checksum: null });
    expect(coverage?.limitations).toEqual([
      "The cramfs superblock declares 4096 bytes but only 4000 are present.",
    ]);
  });

  it("reports bytes after the filesystem", async () => {
    const { coverage } = await listing(
      Buffer.concat([little(), Buffer.alloc(16)]),
    );
    expect(coverage?.limitations).toEqual([
      "16 byte(s) after the cramfs filesystem, starting at offset 4096, were not examined.",
    ]);
  });

  it("keeps other files when a compressed block is damaged", async () => {
    const inode = await inodeOffset("dir/holes");
    const bytes = little();
    const table = dataOffset(bytes, inode);
    bytes.fill(0xff, table + 16, table + 20);
    const { contents } = await listing(bytes);
    expect(contents.get("dir/holes")).toContain("cannot be decoded");
    expectImageContent(contents.get("hello.txt"), hello);
  });

  it("refuses a block that decodes to fewer bytes than the file needs", async () => {
    const inode = await inodeOffset("hello.txt");
    const bytes = little();
    bytes.writeUInt32LE((50 << 24) | 7, inode + 4);
    const { contents } = await listing(bytes);
    expect(contents.get("hello.txt")).toContain("6 bytes instead of 7");
  });

  it.each([
    ["before the previous one", 1, "stored size of -"],
    ["too far away", 0xff_ffff, "stored size of "],
  ])("refuses a block that ends %s", async (_name, pointer, reason) => {
    const inode = await inodeOffset("hello.txt");
    const bytes = little();
    bytes.writeUInt32LE(pointer, dataOffset(bytes, inode));
    const { contents, coverage } = await listing(bytes);
    expect(contents.get("hello.txt")).toContain(reason);
    expect(coverage?.status).toBe("unknown");
  });

  it("does not follow a directory that contains itself", async () => {
    const inode = await inodeOffset("dir/sub");
    const bytes = little();
    const root = 64;
    const sizeAndGroup = bytes.readUInt32LE(root + 4);
    bytes.writeUInt32LE(sizeAndGroup, inode + 4);
    const place = bytes.readUInt32LE(root + 8) >>> 6;
    bytes.writeUInt32LE(
      ((place << 6) | (bytes.readUInt32LE(inode + 8) & 0x3f)) >>> 0,
      inode + 8,
    );
    const { coverage, entries } = await listing(updateCramfsChecksum(bytes));
    expect(entries.has("dir/sub/dir")).toBe(false);
    expect(coverage?.limitations).toHaveLength(1);
    expect(coverage?.limitations[0]).toContain("already listed");
  });

  it("reports a directory record without a name", async () => {
    const inode = await inodeOffset("dir/sub/nothing");
    const bytes = little();
    bytes.writeUInt32LE(bytes.readUInt32LE(inode + 8) & ~0x3f, inode + 8);
    const { coverage, entries } = await listing(updateCramfsChecksum(bytes));
    expect(entries.size).toBe(7);
    expect(coverage?.limitations[0]).toContain("no complete name");
  });

  it("refuses a feature that changes the layout in an unknown way", async () => {
    const bytes = little();
    bytes.writeUInt32LE(0x1003, 8);
    await expect(listing(bytes)).rejects.toThrow("unsupported features");
  });
});

it.each([
  ["entry_count", { entry_count: 1 }],
  ["directory_bytes", { directory_bytes: 1 }],
  ["path_bytes", { path_bytes: 1 }],
  ["mapping_bytes", { mapping_bytes: 1 }],
])(
  "names artifact_limits.cramfs.%s when it is reached",
  async (field, limit) => {
    await expect(listing(little(), limit)).rejects.toMatchObject({
      readerLimit: { parameter: `artifact_limits.cramfs.${field}` },
    });
  },
);

it("counts files that share stored bytes for each file", async () => {
  const total = 2 * hello.length + holes.length;
  await expect(listing(little(), {}, total - 1)).rejects.toMatchObject({
    readerLimit: { parameter: "artifact_limits.expanded_bytes" },
  });
  expect((await listing(little(), {}, total)).entries.size).toBe(8);
});
