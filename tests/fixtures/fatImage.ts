export interface FatFixtureNode {
  readonly path: string;
  readonly data?: Buffer;
  readonly directory?: boolean;
  readonly shortName?: string;
  readonly attributes?: number;
  readonly fragmented?: boolean;
}

export interface FatFixtureOptions {
  readonly variant?: "fat12" | "fat16" | "fat32";
  readonly sectorSize?: number;
  readonly clusterSectors?: number;
  readonly clusters?: number;
}

export interface FatFixture {
  readonly bytes: Buffer;
  readonly entries: ReadonlyMap<string, number>;
  readonly setNext: (cluster: number, next: number) => void;
  readonly firstCluster: (path: string) => number;
  readonly clusterOffset: (cluster: number) => number;
}

const RESERVED_SECTORS = 2;
const ROOT_ENTRIES = 512;
const TABLE_BITS = { fat12: 12, fat16: 16, fat32: 32 } as const;
const DEFAULT_CLUSTERS = { fat12: 200, fat16: 4_200, fat32: 200 } as const;
const END = { fat12: 0xfff, fat16: 0xffff, fat32: 0x0fff_ffff } as const;
const DATE = ((2024 - 1980) << 9) | (2 << 5) | 29;
const TIME = (13 << 11) | (45 << 5) | 15;

const shortBytes = (name: string): Buffer => {
  const dot = name.lastIndexOf(".");
  const base = dot < 0 ? name : name.slice(0, dot);
  const extension = dot < 0 ? "" : name.slice(dot + 1);
  return Buffer.from(base.padEnd(8) + extension.padEnd(3), "latin1");
};

const checksum = (name: Buffer): number =>
  name.reduce((sum, byte) => (((sum & 1) << 7) + (sum >> 1) + byte) & 0xff, 0);

const longEntries = (name: string, short: Buffer): Buffer[] => {
  const count = Math.ceil(name.length / 13);
  const text = Buffer.alloc(count * 26, 0xff);
  text.write(name, "utf16le");
  if (name.length < count * 13) text.writeUInt16LE(0, name.length * 2);
  return Array.from({ length: count }, (_, index) => {
    const order = count - index;
    const part = text.subarray((order - 1) * 26, order * 26);
    const entry = Buffer.alloc(32);
    entry[0] = order | (index === 0 ? 0x40 : 0);
    entry[11] = 0x0f;
    entry[13] = checksum(short);
    part.copy(entry, 1, 0, 10);
    part.copy(entry, 14, 10, 22);
    part.copy(entry, 28, 22, 26);
    return entry;
  });
};

export const buildFatImage = (
  nodes: readonly FatFixtureNode[],
  {
    variant = "fat12",
    sectorSize = 512,
    clusterSectors = 1,
    clusters = DEFAULT_CLUSTERS[variant],
  }: FatFixtureOptions = {},
): FatFixture => {
  const wide = variant === "fat32";
  const bits = TABLE_BITS[variant];
  const clusterSize = sectorSize * clusterSectors;
  const tableSectors = Math.ceil(((clusters + 2) * bits) / 8 / sectorSize);
  const rootOffset = (RESERVED_SECTORS + 2 * tableSectors) * sectorSize;
  const dataOffset = rootOffset + (wide ? 0 : ROOT_ENTRIES * 32);
  const bytes = Buffer.alloc(dataOffset + clusters * clusterSize);
  const sectors = bytes.length / sectorSize;
  const setNext = (cluster: number, next: number): void => {
    for (const copy of [0, 1]) {
      const at =
        (RESERVED_SECTORS + copy * tableSectors) * sectorSize +
        Math.floor((cluster * bits) / 8);
      if (bits === 32) bytes.writeUInt32LE(next, at);
      else if (bits === 16) bytes.writeUInt16LE(next, at);
      else {
        const old = bytes.readUInt16LE(at);
        bytes.writeUInt16LE(
          cluster % 2 === 1 ? (old & 0xf) | (next << 4) : (old & 0xf000) | next,
          at,
        );
      }
    }
  };
  let nextCluster = 2;
  const clusterOffset = (cluster: number) =>
    dataOffset + (cluster - 2) * clusterSize;
  const allocate = (count: number, fragmented = false): number[] => {
    const chain = Array.from({ length: count }, () => {
      const cluster = nextCluster;
      nextCluster += fragmented ? 2 : 1;
      return cluster;
    });
    if (nextCluster > clusters + 2) throw new Error("FAT fixture is full");
    chain.forEach((cluster, index) =>
      setNext(cluster, chain[index + 1] ?? END[variant]),
    );
    return chain;
  };
  bytes.set([0xeb, 0x3c, 0x90]);
  bytes.write("REATEST ", 3, "latin1");
  bytes.writeUInt16LE(sectorSize, 11);
  bytes[13] = clusterSectors;
  bytes.writeUInt16LE(RESERVED_SECTORS, 14);
  bytes[16] = 2;
  bytes.writeUInt16LE(wide ? 0 : ROOT_ENTRIES, 17);
  bytes[21] = 0xf8;
  bytes.writeUInt16LE(wide ? 0 : tableSectors, 22);
  bytes.writeUInt32LE(sectors, 32);
  if (wide) bytes.writeUInt32LE(tableSectors, 36);
  const extended = wide ? 64 : 36;
  bytes[extended + 2] = 0x29;
  bytes.writeUInt32LE(0x1234abcd, extended + 3);
  bytes.writeUInt16LE(0xaa55, 510);
  setNext(0, END[variant]);
  setNext(1, END[variant]);

  const root = wide ? allocate(4) : [];
  if (wide) bytes.writeUInt32LE(root[0]!, 44);
  const cursors = new Map([["", wide ? clusterOffset(root[0]!) : rootOffset]]);
  const first = new Map<string, number>();
  const entries = new Map<string, number>();
  const append = (parent: string, entry: Buffer): number => {
    const at = cursors.get(parent)!;
    entry.copy(bytes, at);
    cursors.set(parent, at + 32);
    return at;
  };
  const record = (name: Buffer, attributes: number, cluster = 0, size = 0) => {
    const entry = Buffer.alloc(32);
    name.copy(entry);
    entry[11] = attributes;
    entry.writeUInt16LE(cluster >>> 16, 20);
    entry.writeUInt16LE(TIME, 22);
    entry.writeUInt16LE(DATE, 24);
    entry.writeUInt16LE(cluster & 0xffff, 26);
    entry.writeUInt32LE(size, 28);
    return entry;
  };
  append("", record(Buffer.from("REA VOLUME "), 0x08));
  nodes.forEach((node, index) => {
    const split = node.path.lastIndexOf("/");
    const parent = split < 0 ? "" : node.path.slice(0, split);
    const name = node.path.slice(split + 1);
    const data = node.data ?? Buffer.alloc(0);
    const count = node.directory ? 4 : Math.ceil(data.length / clusterSize);
    const chain = allocate(count, node.fragmented);
    const plain = /^[A-Z0-9]{1,8}(?:\.[A-Z0-9]{1,3})?$/u.test(name);
    const short = shortBytes(
      node.shortName ?? (plain ? name : `F${String(index)}~1`),
    );
    if (!plain && node.shortName === undefined)
      for (const entry of longEntries(name, short)) append(parent, entry);
    const cluster = chain[0] ?? 0;
    first.set(node.path, cluster);
    entries.set(
      node.path,
      append(
        parent,
        record(
          short,
          node.attributes ?? (node.directory ? 0x10 : 0x20),
          cluster,
          node.directory ? 0 : data.length,
        ),
      ),
    );
    chain.forEach((at, part) =>
      data
        .subarray(part * clusterSize, (part + 1) * clusterSize)
        .copy(bytes, clusterOffset(at)),
    );
    if (!node.directory) return;
    cursors.set(node.path, clusterOffset(cluster));
    append(node.path, record(Buffer.from(".          "), 0x10, cluster));
    append(node.path, record(Buffer.from("..         "), 0x10));
  });
  return {
    bytes,
    entries,
    setNext,
    firstCluster: (path) => first.get(path)!,
    clusterOffset,
  };
};
