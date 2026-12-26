import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { recognizeBoundedArtifactFormat } from "../domain/artifactFormatRecognition.js";
import {
  cabinetFixture,
  MAKECAB_LINES,
  MAKECAB_LZX,
  MAKECAB_MSZIP,
  MAKECAB_SET,
  mszipBlock,
  storedBlock,
} from "../domain/cabinet.fixture.js";
import type { CabinetLimits } from "../domain/cabinetFolders.js";
import type { ArtifactEntry } from "../resources/index.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { CabinetArtifactReader } from "./CabinetArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";

const MIB = 1024 * 1024;
const HELLO = Buffer.from("hello cabinet\n");

const readerFor = async (
  bytes: Buffer,
  expandedBytes?: number,
  limits?: CabinetLimits,
) =>
  new CabinetArtifactReader(
    await createTestTempFile("rea-cabinet-", "data.cab", bytes),
    undefined,
    expandedBytes,
    limits,
  );
const read = async (...args: Parameters<typeof readerFor>) =>
  readArtifactEntries(await readerFor(...args));

const inventory = async (bytes: Buffer) => {
  const reader = await readerFor(bytes);
  try {
    const entries: ArtifactEntry[] = [];
    const limitations: string[] = [];
    let status: string | undefined;
    for await (const entry of reader.entries(undefined, {
      onCoverage: (coverage) => {
        status = coverage.status;
        limitations.push(...coverage.limitations);
      },
    }))
      entries.push(entry);
    return {
      entries,
      limitations,
      status,
      open: async (path: string) => {
        const entry = entries.find((candidate) => candidate.path === path)!;
        const stream = await reader.open(entry);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(chunk as Buffer);
        return Buffer.concat(chunks);
      },
      close: () => reader.close(),
    };
  } catch (cause) {
    await reader.close();
    throw cause;
  }
};

describe("cabinet recognition", () => {
  it.each([
    ["a makecab cabinet", MAKECAB_MSZIP, "cabinet"],
    ["a file cut inside its header", Buffer.from("MSCF\0\0"), "cabinet"],
    [
      "another major version",
      cabinetFixture({ folders: [], files: [], major: 2 }),
      undefined,
    ],
  ])("handles %s", (_name, bytes, expected) => {
    const format = recognizeBoundedArtifactFormat({
      prefix: bytes,
      fileSize: bytes.length,
      xmlPlistSignature: false,
    });
    if (expected === undefined) expect(format).not.toBe("cabinet");
    else expect(format).toBe(expected);
  });
});

describe("cabinet reader", () => {
  it("reads MSZIP members written by makecab across data blocks", async () => {
    const { contents, coverage } = await read(MAKECAB_MSZIP);
    expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(
      Object.fromEntries(
        [...contents].map(([path, content]) => [path, content.toString()]),
      ),
    ).toEqual({
      "a.txt": "hello cabinet\n",
      "docs/lines.txt": MAKECAB_LINES,
      "docs/empty.dat": "",
      "docs/caf\u00e9.txt": "hello cabinet\n",
    });
  });

  it("reads members out of order", async () => {
    const archive = await inventory(MAKECAB_MSZIP);
    try {
      expect((await archive.open("docs/caf\u00e9.txt")).equals(HELLO)).toBe(
        true,
      );
      expect((await archive.open("a.txt")).equals(HELLO)).toBe(true);
      expect((await archive.open("docs/lines.txt")).toString()).toBe(
        MAKECAB_LINES,
      );
    } finally {
      await archive.close();
    }
  });

  it("lists LZX members without bytes", async () => {
    const archive = await inventory(MAKECAB_LZX);
    try {
      expect(archive.entries).toMatchObject([
        { path: "a.txt", declaredSize: HELLO.length },
      ]);
      expect(archive.limitations).toEqual([
        expect.stringContaining("LZX compression is not decoded"),
      ]);
      await expect(archive.open("a.txt")).rejects.toThrow("LZX");
    } finally {
      await archive.close();
    }
  });

  it("lists members that a makecab set splits across cabinets", async () => {
    const [first, second] = await Promise.all(MAKECAB_SET.map(inventory));
    try {
      expect((await first!.open("a.txt")).equals(HELLO)).toBe(true);
      expect(first!.limitations).toContainEqual(
        expect.stringContaining("continues in another cabinet of the set"),
      );
      expect(second!.limitations).toContainEqual(
        expect.stringContaining("continues in another cabinet of the set"),
      );
    } finally {
      await Promise.all([first!.close(), second!.close()]);
    }
  });

  it("does not misplace members of a folder that starts in an earlier cabinet", async () => {
    const archive = await inventory(
      cabinetFixture({
        folders: [{ codec: 0, blocks: [storedBlock(Buffer.alloc(100, 1))] }],
        files: [
          { name: "split.bin", size: 50, offset: 0, folder: 0xfffd },
          { name: "whole.bin", size: 20, offset: 50 },
        ],
      }),
    );
    try {
      await expect(archive.open("whole.bin")).rejects.toThrow(
        "its folder starts in an earlier cabinet of the set",
      );
    } finally {
      await archive.close();
    }
  });

  it.each([
    ["stored", 0, storedBlock(HELLO)],
    ["MSZIP", 1, mszipBlock(HELLO)],
  ])("skips the reserved bytes of %s blocks", async (_name, codec, block) => {
    const { contents } = await read(
      cabinetFixture({
        folders: [{ codec, blocks: [block] }],
        files: [{ name: "a.txt", size: HELLO.length }],
        blockReserve: 6,
      }),
    );
    expect(contents.get("a.txt")?.equals(HELLO)).toBe(true);
  });

  it("locates an embedded signature and reports bytes that nothing owns", async () => {
    const build = (reserve: Buffer, tail: Buffer) =>
      cabinetFixture({
        folders: [{ codec: 0, blocks: [storedBlock(HELLO)] }],
        files: [{ name: "a.txt", size: HELLO.length }],
        headerReserve: reserve,
        tail,
      });
    const reserve = Buffer.alloc(20);
    const end = build(reserve, Buffer.alloc(0)).length;
    reserve.writeUInt32LE(0x0010_0000, 0);
    reserve.writeUInt32LE(end, 4);
    reserve.writeUInt32LE(8, 8);
    const signed = await read(build(reserve, Buffer.alloc(8)));
    expect(signed.coverage).toEqual([{ status: "complete", limitations: [] }]);
    const extra = await read(build(reserve, Buffer.alloc(11)));
    expect(extra.coverage).toEqual([
      {
        status: "unknown",
        limitations: [expect.stringContaining("3 byte(s) in 1 range(s)")],
      },
    ]);
  });

  it("lists unsafe, repeated and undecodable names by index", async () => {
    const file = (name: string | Buffer, attributes = 0x20) => ({
      name,
      attributes,
      size: 0,
    });
    const { entries, close } = await inventory(
      cabinetFixture({
        folders: [{ codec: 0, blocks: [] }],
        files: [
          file("..\\up.txt"),
          file("a.txt"),
          file("A.TXT"),
          file(Buffer.from([0xe9]), 0x80),
          file(Buffer.from([0xe9])),
        ],
      }),
    );
    await close();
    expect(entries.map(({ path }) => path)).toEqual([
      "unnamed/00000.bin",
      "a.txt",
      "unnamed/00002.bin",
      "unnamed/00003.bin",
      "\u00e9",
    ]);
  });

  it("reports an impossible date as unknown", async () => {
    const { entries, close } = await inventory(
      cabinetFixture({
        folders: [{ codec: 0, blocks: [] }],
        files: [{ name: "a", size: 0, date: 0 }],
      }),
    );
    await close();
    expect(entries[0]?.formatMetadata).toMatchObject({ modified_local: null });
  });
});

describe("damaged cabinets", () => {
  const one = (codec: number, block: ReturnType<typeof storedBlock>) =>
    cabinetFixture({
      folders: [{ codec, blocks: [block] }],
      files: [{ name: "a.txt", size: HELLO.length }],
    });

  it.each([
    [
      "a wrong checksum",
      one(0, { ...storedBlock(HELLO), checksum: 1 }),
      "does not match its checksum",
    ],
    [
      "a missing MSZIP signature",
      one(1, storedBlock(HELLO)),
      "has no MSZIP signature",
    ],
    [
      "broken compressed bytes",
      one(1, { stored: Buffer.from("CK\xff\xff", "latin1"), size: 14 }),
      "is not a complete MSZIP block",
    ],
    [
      "a block that decodes to another size",
      one(1, { ...mszipBlock(HELLO), size: HELLO.length + 1 }),
      "holds 14 bytes instead of 15",
    ],
  ])("refuses %s", async (_name, bytes, detail) => {
    await expect(read(bytes)).rejects.toThrow(detail);
  });

  it.each([
    ["header", MAKECAB_MSZIP.subarray(0, 30)],
    ["file table", MAKECAB_MSZIP.subarray(0, 60)],
  ])("reports a cut %s as truncated", async (_name, bytes) => {
    await expect(read(bytes)).rejects.toMatchObject({
      parseFailure: { kind: "truncated", format: "cabinet" },
    });
  });

  it("keeps the readable members of a cut cabinet", async () => {
    const whole = cabinetFixture({
      folders: [{ codec: 0, blocks: [storedBlock(HELLO), storedBlock(HELLO)] }],
      files: [
        { name: "first", size: 14 },
        { name: "second", size: 14, offset: 14 },
      ],
    });
    const archive = await inventory(whole.subarray(0, whole.length - 5));
    try {
      expect((await archive.open("first")).equals(HELLO)).toBe(true);
      await expect(archive.open("second")).rejects.toThrow(
        "its data blocks run past the end of the file",
      );
    } finally {
      await archive.close();
    }
  });

  it("refuses folders that share data blocks", async () => {
    const block = storedBlock(HELLO);
    const files = [{ name: "a", size: 14 }];
    const start = cabinetFixture({
      folders: [
        { codec: 0, blocks: [] },
        { codec: 0, blocks: [] },
      ],
      files,
    }).length;
    await expect(
      read(
        cabinetFixture({
          folders: [
            { codec: 0, blocks: [block] },
            { codec: 0, blocks: [block], dataOffset: start },
          ],
          files,
        }),
      ),
    ).rejects.toThrow("overlaps the data of another folder");
  });

  it("bounds the number of data blocks", async () => {
    await expect(
      read(MAKECAB_MSZIP, undefined, { maxBlocks: 1 }),
    ).rejects.toThrow("more than the 1-block allowance");
  });

  it("counts the decoding that overlapping members repeat", async () => {
    const block = storedBlock(Buffer.alloc(32_768));
    const bytes = cabinetFixture({
      folders: [{ codec: 0, blocks: Array.from({ length: 8 }, () => block) }],
      files: Array.from({ length: 10 }, (_, index) => ({
        name: `f${String(index)}`,
        size: 1,
        offset: 8 * 32_768 - 1,
      })),
    });
    await expect(read(bytes, 4 * MIB)).rejects.toThrow(`${String(4 * MIB)}`);
    await expect(read(bytes, 8 * MIB)).resolves.toBeDefined();
  });
});

it("inventories and extracts members through the registered workflows", async () => {
  const path = await createTestTempFile(
    "rea-cabinet-",
    "data.cab",
    MAKECAB_MSZIP,
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("complete");
  expect(
    snapshot.occurrences.map((row) => [
      row.logical_path,
      row.format_metadata?.kind,
    ]),
  ).toEqual(
    expect.arrayContaining([
      [".", "cabinet"],
      ["docs/lines.txt", "cabinet-entry"],
    ]),
  );

  const resourceScope = new ArtifactResourceScope();
  try {
    const { output_root: root } = await extractArtifact({
      inputPath: path,
      inputFormat: "cabinet",
      outputRoot: join(dirname(path), "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    expect(await readFile(join(root, "docs/lines.txt"), "utf8")).toBe(
      MAKECAB_LINES,
    );
  } finally {
    await resourceScope.close();
  }
});
