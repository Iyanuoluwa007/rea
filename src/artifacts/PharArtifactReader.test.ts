import { describe, expect, it } from "vitest";

import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { recognizeArtifactFormat } from "../domain/artifactFormatRecognition.js";
import type { PharLimits } from "../domain/phar.js";
import {
  PHP_OPENSSL_PHAR,
  PHP_PHAR,
  pharFixture,
  type PharFixtureEntry,
} from "../domain/phar.fixture.js";
import type { ArtifactEntry } from "../resources/index.js";
import { PharArtifactReader } from "./PharArtifactReader.js";

const HELLO = Buffer.from("hello phar\n");
const LINES = Buffer.from(
  `${Array.from({ length: 400 }, (_, index) => `line ${String(index + 1)}`).join("\n")}\n`,
);
const LONG_STUB = `<?php /*${"x".repeat(1_200_000)}*/ __HALT_COMPILER(); ?>\r\n`;

const readerFor = async (
  bytes: Buffer,
  expandedBytes?: number,
  limits?: PharLimits,
) =>
  new PharArtifactReader(
    await createTestTempFile("rea-phar-", "tool.phar", bytes),
    undefined,
    expandedBytes,
    limits,
  );
const read = async (...args: Parameters<typeof readerFor>) =>
  readArtifactEntries(await readerFor(...args));

const inventory = async (bytes: Buffer) => {
  const reader = await readerFor(bytes);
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

describe("PHAR recognition", () => {
  const recognize = (bytes: Buffer, suffix = bytes.subarray(-16)) =>
    recognizeArtifactFormat({
      prefix: bytes.subarray(0, 4096),
      fileSize: bytes.length,
      suffix,
      espFlashLayout: false,
      iso9660Descriptor: Buffer.alloc(0),
      documentFormat: null,
      kubernetesAuditEvent: false,
    })?.format;

  it.each([
    ["a PHP archive", PHP_PHAR, "phar"],
    ["an unsigned archive", pharFixture({ signature: null }), "phar"],
    ["a manifest past the prefix", pharFixture({ stub: LONG_STUB }), "phar"],
    [
      "an archive behind image bytes",
      pharFixture({ stub: "GIF89a<?php __HALT_COMPILER(); ?>\n" }),
      "phar",
    ],
    [
      "PHP code that only halts the compiler",
      Buffer.from("<?php __HALT_COMPILER(); data that is not a manifest"),
      undefined,
    ],
    ["other PHP code", Buffer.from("<?php echo 'GBMB'; "), undefined],
    ["a signature without PHP", Buffer.from("text\x03\0\0\0GBMB"), undefined],
  ])("handles %s", (_name, bytes, expected) => {
    expect(recognize(bytes)).toBe(expected);
  });

  it("inventories an archive whose manifest is past the prefix", async () => {
    const path = await createTestTempFile(
      "rea-phar-",
      "tool",
      pharFixture({
        stub: LONG_STUB,
        entries: [{ name: "a.txt", content: HELLO }],
      }),
    );
    const { manifest } = await scanCanonicalArtifactInventory(path);
    expect(manifest.root_format).toBe("phar");
  });
});

describe("PHAR reader", () => {
  it("reads an archive written by PHP", async () => {
    const { contents, coverage } = await read(PHP_PHAR);
    expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(
      Object.fromEntries(
        [...contents].map(([path, bytes]) => [path, bytes.toString()]),
      ),
    ).toEqual({
      "bin/run": "#!/usr/bin/env php\n<?php echo 1;\n",
      "src/lines.txt": LINES.toString(),
      "caf\u00e9.txt": "hello phar\n",
      empty: "",
      zero: "",
    });
  });

  it("describes the manifest and members", async () => {
    const { entries, metadata } = await inventory(PHP_PHAR);
    expect(metadata).toMatchObject({
      kind: "phar",
      api_version: "1.1.1",
      alias: "tool",
      declared_file_count: 5,
      serialized_metadata: { length: 27 },
      signature: { algorithm: "sha256", digest_matches: true },
    });
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    expect(byPath.get("empty")).toMatchObject({ kind: "directory" });
    expect(byPath.get("bin/run")).toMatchObject({
      executable: true,
      compressedSize: null,
      formatMetadata: { permissions: 0o755, compression: "none" },
    });
    expect(byPath.get("src/lines.txt")).toMatchObject({
      executable: false,
      declaredSize: LINES.length,
      formatMetadata: {
        compression: "deflate",
        serialized_metadata: { length: 18 },
      },
    });
  });

  it("locates an OpenSSL signature without judging it", async () => {
    const { limitations, metadata } = await inventory(PHP_OPENSSL_PHAR);
    expect(limitations).toEqual([]);
    expect(metadata).toMatchObject({
      signature: {
        algorithm: "openssl-sha1",
        range: { length: 256 + 12 },
        digest_matches: null,
      },
    });
  });

  it.each(["", " ?>", " ?>\n", " ?>\r\n", "\n?>\n"])(
    "finds the manifest after the closing tag %j",
    async (tail) => {
      const { contents } = await read(
        pharFixture({
          stub: `<?php __HALT_COMPILER();${tail}`,
          entries: [{ name: "a.txt", content: HELLO }],
        }),
      );
      expect(contents.get("a.txt")?.toString()).toBe("hello phar\n");
    },
  );

  it("finds a halt token that crosses a scan boundary", async () => {
    const mib = 1024 * 1024;
    const { contents } = await read(
      pharFixture({
        stub: `<?php ${"x".repeat(mib - 15)}__HALT_COMPILER(); ?>\r\n`,
        entries: [{ name: "a.txt", content: HELLO }],
      }),
    );
    expect(contents.get("a.txt")?.toString()).toBe("hello phar\n");
  });
});

describe("damaged and hostile PHAR files", () => {
  const listing = (entries: readonly PharFixtureEntry[]) =>
    inventory(pharFixture({ entries }));

  it("reports a signature that does not match", async () => {
    const bytes = Buffer.from(PHP_PHAR);
    bytes[25] = bytes[25]! ^ 1;
    const { limitations, metadata } = await inventory(bytes);
    expect(limitations).toEqual([
      "The PHAR sha256 signature does not match the file.",
    ]);
    expect(metadata).toMatchObject({ signature: { digest_matches: false } });
  });

  it("keeps members when the signature is missing or unknown", async () => {
    const entries = [{ name: "a.txt", content: HELLO }];
    const cut = pharFixture({ entries }).subarray(0, -40);
    const missing = await inventory(cut);
    expect(missing.entries).toHaveLength(1);
    expect(missing.limitations.join()).toMatch(/signature was not read/u);
    const unknown = await inventory(
      pharFixture({
        entries,
        signature: { type: 99, bytes: Buffer.alloc(20) },
      }),
    );
    expect(unknown.limitations.join()).toMatch(/type 99 is not known/u);
  });

  it("lists members it cannot read", async () => {
    const { entries, limitations } = await listing([
      { name: "b.bz2", content: HELLO, flags: 0x21a4 },
      { name: "u", content: HELLO, flags: 0x41a4 },
      { name: "sizes", content: HELLO, size: 5 },
      { name: "far", content: HELLO, storedSize: 1_000_000 },
    ]);
    expect(entries.map(({ limitations: [first] }) => first)).toEqual([
      expect.stringContaining("bzip2 decompression is not supported"),
      expect.stringContaining("compression flags are not defined"),
      expect.stringContaining("sizes differ without compression"),
      expect.stringContaining("run past the end of the file"),
    ]);
    expect(limitations.length).toBeGreaterThanOrEqual(4);
  });

  it("lists unsafe, repeated and undecodable names by index", async () => {
    const { entries, limitations } = await listing([
      { name: "../up" },
      { name: "a.txt" },
      { name: "A.txt" },
      { name: Buffer.from([0x66, 0xff]) },
    ]);
    expect(entries.map(({ path }) => path.split("/").at(-1))).toEqual([
      "00000.bin",
      "a.txt",
      "00002.bin",
      "00003.bin",
    ]);
    expect(entries[3]).toMatchObject({
      formatMetadata: { stored_name: null, stored_name_hex: "66ff" },
    });
    expect(limitations.join()).toMatch(/3 PHAR member\(s\) have a missing/u);
  });

  it("reports bytes that no member claims", async () => {
    const { limitations } = await inventory(
      pharFixture({
        entries: [{ name: "a.txt", content: HELLO }],
        manifestTail: Buffer.alloc(7),
        gap: Buffer.from("hidden"),
      }),
    );
    expect(limitations).toEqual([
      expect.stringMatching(/^7 byte\(s\) at the end of the PHAR manifest/u),
      expect.stringMatching(/^6 byte\(s\) starting at offset \d+ follow/u),
    ]);
  });

  it.each<[string, PharFixtureEntry, RegExp]>([
    ["checksum", { name: "a", content: HELLO, crc: 1 }, /its checksum/u],
    [
      "unpacked size",
      { name: "a", content: LINES, deflate: true, size: 9 },
      /more than its 9 bytes/u,
    ],
    [
      "short data",
      { name: "a", content: HELLO, deflate: true, size: 99 },
      /11 bytes instead of 99/u,
    ],
    [
      "DEFLATE data",
      { name: "a", stored: Buffer.alloc(9, 0xff), size: 4, flags: 0x1000 },
      /not complete DEFLATE data/u,
    ],
  ])("refuses a member with a wrong %s", async (_name, entry, message) => {
    await expect(read(pharFixture({ entries: [entry] }))).rejects.toMatchObject(
      { reason: "malformed", message: expect.stringMatching(message) },
    );
  });

  it.each([
    [
      "no halt token",
      Buffer.from("<?php echo 1;"),
      "malformed",
      /no __HALT_COMPILER/u,
    ],
    [
      "a cut manifest",
      pharFixture({ declaredManifestBytes: 5000 }),
      "truncated",
      /manifest needs/u,
    ],
    [
      "too many declared members",
      pharFixture({ declaredCount: 2 }),
      "malformed",
      /past the end of the manifest/u,
    ],
    [
      "another major version",
      pharFixture({ version: [0x21, 0x10] }),
      "unsupported",
      /version 2\.1\.1/u,
    ],
  ])("refuses a file with %s", async (_name, bytes, reason, message) => {
    await expect(read(bytes)).rejects.toMatchObject({
      reason,
      message: expect.stringMatching(message),
    });
  });

  it("enforces the manifest and expansion limits", async () => {
    const bytes = pharFixture({
      entries: [{ name: "a", content: LINES, deflate: true }],
    });
    await expect(
      read(bytes, undefined, { maxManifestBytes: 20 }),
    ).rejects.toMatchObject({ reason: "limit" });
    await expect(read(bytes, LINES.length - 1)).rejects.toMatchObject({
      readerLimit: { parameter: "artifact_limits.expanded_bytes" },
    });
    expect((await read(bytes, LINES.length)).entries).toHaveLength(1);
  });
});
