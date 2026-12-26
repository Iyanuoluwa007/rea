import { createHash } from "node:crypto";
import { crc32, deflateRawSync } from "node:zlib";

export const PHP_PHAR = Buffer.from(
  "IyEvdXNyL2Jpbi9lbnYgcGhwCjw/cGhwIFBoYXI6Om1hcFBoYXIoJ3Rvb2wnKTsgX19IQUxUX0NPTVBJTEVSKCk7ID8+DQr2AAAABQAAABEQAAABAAQAAAB0b29sGwAAAGE6MTp7czo2OiJhdXRob3IiO3M6MToieCI7fQcAAABiaW4vcnVuIQAAAAAAAAAhAAAAhAq4T+0BAAAAAAAADQAAAHNyYy9saW5lcy50eHSkDQAAAAAAAA4DAAAye6qXpBEAABIAAABhOjE6e3M6MToiayI7aToxO30GAAAAZW1wdHkvAAAAAAAAAAAAAAAAAAAAAP8BAAAAAAAACQAAAGNhZsOpLnR4dAsAAAAAAAAACwAAAIWblkKkAQAAAAAAAAQAAAB6ZXJvAAAAAAAAAAAAAAAAAAAAAKQBAAAAAAAAIyEvdXNyL2Jpbi9lbnYgcGhwCjw/cGhwIGVjaG8gMTsKRdY5jh1BEANRX6eYIzTJql4ONIaAge5vSkIz8lvlBWbJ15k/v/98f+nXz//H75P3We+z3+d8n+t97vd53kdH33bUkFpSU2pLjak1Naf23J75udpze27P7bk9t+f23F7aS3vhF20v7aW9tJf20l7aW+2t9lZ7i79ce6u91d5qb7W32tvt7fZ2e7u9zb+ivd3ebm+3t9s72zvbO9s72zvbO/nftne2d7Z3tne1d7V3tXe1d7V3tXcxLO1d7V3t3e3d7d3t3e3d7d3t3e3dTF97d3tPe097T3tPe097T3tPe097D+M888xAH0z0wUgfzPTBUB9M9cFYH8z1wWAflD9UKA+W0TJcxsuAGTFDBjMCjTwKKeNGwBFyBB1hR+ARegQf4UcZ4JQhJAwJREKRYCQcCUhCkqCkNd8OymgSnIQnAUqIEqSEKYFKqNKezxJlYAlZgpawJXAJXYKX8CWA6ZwvHmWMCWRCmWAmnAloQpqgJqzpmo8pZbgJbwKcECfICXMCnVAn2Ome7zRl5Al6wp7AJ/QJfsKfACgE6pkVMDuAJYBBY9AYNAaNQWPQGDQGjUFr1gtlDBqDxqAxaAwag8agZ2/N4vpsLsqzu2Z5zfaa9TX7axYYBo1BY9CZpUgZg8agMWgMGoPGoDFoDBqDXrNvKWPQGDQGjUFj0Bg0Bo1BY9B7VjllDBqDxqAxaAwag8agMWgM+pwrgTIGjUFj0Bg0Bo1BY9AYNAZ9zQFCGYPGoDFoDBqDxqAxaAwag77ntqGMQWPQGDQGjUFj0Bg0Bo1BP3M2zd3E4YTBYDAYDAaDwWAwGAwGg8FoTjLKGAwGg8FgMBgMBoPBYDAYjOfao4zBYDAYDAaDwWAwc0XOGTl35OeQpDyn5NySc0zONTnnJAaDwWAwGMyaG5UyBoPBYDAYDAaDwWAwGAwGs+f8pYzBYDAYDAaDwWAwGAwGg8FgMBgMBoPBYDAYDAaDwWAwGAwGg8FgMBgMBoPBYDAYDAaDwWAwGAwGg8FgMBgMBoPBYDAYDAaDwWAwGAwG1z+DfwFoZWxsbyBwaGFyCqVBBcRRprrhram4G6UaXBigqzraa7ggTofQ3M933rWLAwAAAEdCTUI=",
  "base64",
);

export const PHP_OPENSSL_PHAR = Buffer.from(
  "PD9waHAgX19IQUxUX0NPTVBJTEVSKCk7ID8+DQozAAAAAQAAABEAAAABAAAAAAAAAAAABQAAAGEudHh0BwAAAAAAAAAHAAAAQS6kMKQBAAAAAAAAc2lnbmVkCnrhwiG3MsB82i85sNBV7OATkOELSmjx1RlJ/wg8jqwxcU8VTWci8kjp00i6G96CUh9zgcojT922b/V6IRthWqTMgiLcj0VVpgWXfPzgf5oe/3HiOxvURaJnqIYGVlmicILjxnUrxSLb59YFrcthJC+NWPhrQ+HxYYt/Df5Olwo3b0hHcJBTELY0y/Lphs/53hKYHLCNSxXUL6SJ2gekv7rCD1Rk60ERtqbQOJ3HmFbn0WMe/wIbvy4UFL73ageR1ak5plJqIjOeVS+3QpmvICgjgavCNNXO8H75Ru8nHKKQKkHQ+/d7g2ywrodz7JTn8ba6baAp5Cn59/HtSel1e/cAAQAAEAAAAEdCTUI=",
  "base64",
);

export interface PharFixtureEntry {
  readonly name: string | Buffer;
  readonly content?: Buffer;
  readonly stored?: Buffer;
  readonly size?: number;
  readonly storedSize?: number;
  readonly crc?: number;
  readonly flags?: number;
  readonly deflate?: boolean;
}

export interface PharFixture {
  readonly stub?: string;
  readonly entries?: readonly PharFixtureEntry[];
  readonly version?: readonly [number, number];
  readonly manifestTail?: Buffer;
  readonly declaredManifestBytes?: number;
  readonly declaredCount?: number;
  readonly gap?: Buffer;
  readonly signature?: { readonly type: number; readonly bytes: Buffer } | null;
}

const u32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
const sized = (bytes: Buffer): Buffer =>
  Buffer.concat([u32(bytes.length), bytes]);

export const pharFixture = ({
  stub = "<?php __HALT_COMPILER(); ?>\r\n",
  entries = [],
  version = [0x11, 0x10],
  manifestTail = Buffer.alloc(0),
  declaredManifestBytes,
  declaredCount = entries.length,
  gap = Buffer.alloc(0),
  signature,
}: PharFixture): Buffer => {
  const members = entries.map((entry) => {
    const content = entry.content ?? Buffer.alloc(0);
    const deflate = entry.deflate ?? false;
    const stored =
      entry.stored ?? (deflate ? deflateRawSync(content) : content);
    const record = Buffer.concat([
      sized(Buffer.from(entry.name)),
      u32(entry.size ?? content.length),
      u32(1_700_000_000),
      u32(entry.storedSize ?? stored.length),
      u32(entry.crc ?? crc32(content)),
      u32(entry.flags ?? (deflate ? 0x11a4 : 0x1a4)),
      u32(0),
    ]);
    return { record, stored };
  });
  const manifest = Buffer.concat([
    u32(declaredCount),
    Buffer.from(version),
    u32(signature === null ? 0 : 0x0001_0000),
    u32(0),
    u32(0),
    ...members.map(({ record }) => record),
    manifestTail,
  ]);
  const body = Buffer.concat([
    Buffer.from(stub),
    u32(declaredManifestBytes ?? manifest.length),
    manifest,
    ...members.map(({ stored }) => stored),
    gap,
  ]);
  if (signature === null) return body;
  const { type, bytes } = signature ?? {
    type: 3,
    bytes: createHash("sha256").update(body).digest(),
  };
  return Buffer.concat([body, bytes, u32(type), Buffer.from("GBMB")]);
};
