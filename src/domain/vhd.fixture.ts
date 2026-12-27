export const VHD_FIXTURE_BLOCK = 4096;

const checksum = (bytes: Buffer, field: number): void => {
  bytes.writeUInt32BE(0, field);
  let sum = 0;
  for (const byte of bytes) sum += byte;
  bytes.writeUInt32BE(~sum >>> 0, field);
};

export interface VhdFooterFixture {
  readonly type: number;
  readonly diskSize: number;
  readonly version?: number;
  readonly headerOffset?: bigint;
}

export const vhdFooter = ({
  type,
  diskSize,
  version = 0x1_0000,
  headerOffset = type === 2 ? 0xffff_ffff_ffff_ffffn : 512n,
}: VhdFooterFixture): Buffer => {
  const footer = Buffer.alloc(512);
  footer.write("conectix", 0, "latin1");
  footer.writeUInt32BE(2, 8);
  footer.writeUInt32BE(version, 12);
  footer.writeBigUInt64BE(headerOffset, 16);
  footer.writeUInt32BE(86_400, 24);
  footer.write("rea ", 28, "latin1");
  footer.writeUInt32BE(0x1_0002, 32);
  footer.write("Wi2k", 36, "latin1");
  footer.writeBigUInt64BE(BigInt(diskSize), 40);
  footer.writeBigUInt64BE(BigInt(diskSize), 48);
  footer.writeUInt16BE(17, 56);
  footer[58] = 4;
  footer[59] = 17;
  footer.writeUInt32BE(type, 60);
  Buffer.from("000102030405060708090a0b0c0d0e0f", "hex").copy(footer, 68);
  checksum(footer, 64);
  return footer;
};

export const fixedVhd = (disk: Buffer, gap = 0): Buffer =>
  Buffer.concat([
    disk,
    Buffer.alloc(gap),
    vhdFooter({ type: 2, diskSize: disk.length }),
  ]);

export interface DynamicVhdFixture {
  readonly diskSize: number;
  readonly blocks: readonly (Buffer | null)[];
  readonly bitmaps?: readonly (Buffer | undefined)[];
  readonly type?: number;
  readonly blockSize?: number;
  readonly tableEntries?: number;
  readonly parentName?: string;
  readonly parentPath?: string;
  readonly table?: readonly number[];
}

export const dynamicVhd = ({
  diskSize,
  blocks,
  bitmaps = [],
  type = 3,
  blockSize = VHD_FIXTURE_BLOCK,
  tableEntries = blocks.length,
  parentName = "",
  parentPath,
  table: sectors,
}: DynamicVhdFixture): Buffer => {
  const footer = vhdFooter({ type, diskSize });
  const header = Buffer.alloc(1024);
  header.write("cxsparse", 0, "latin1");
  header.writeBigUInt64BE(0xffff_ffff_ffff_ffffn, 8);
  header.writeBigUInt64BE(1536n, 16);
  header.writeUInt32BE(0x1_0000, 24);
  header.writeUInt32BE(tableEntries, 28);
  header.writeUInt32BE(blockSize, 32);
  Buffer.from(parentName, "utf16le").swap16().copy(header, 64);
  const table = Buffer.alloc(Math.ceil((blocks.length * 4) / 512) * 512, 0xff);
  const locator =
    parentPath === undefined ? Buffer.alloc(0) : Buffer.alloc(512);
  if (parentPath !== undefined) {
    const bytes = Buffer.from(parentPath, "utf16le");
    bytes.copy(locator);
    header.write("W2ru", 576, "latin1");
    header.writeUInt32BE(512, 580);
    header.writeUInt32BE(bytes.length, 584);
    header.writeBigUInt64BE(BigInt(1536 + table.length), 592);
  }
  checksum(header, 36);
  const parts = [footer, header, table, locator];
  let sector = (1536 + table.length + locator.length) / 512;
  for (const [index, block] of blocks.entries()) {
    if (block === null) continue;
    table.writeUInt32BE(sector, index * 4);
    const bitmap = bitmaps[index] ?? Buffer.alloc(512, 0xff);
    parts.push(bitmap, block);
    sector += (bitmap.length + block.length) / 512;
  }
  for (const [index, value] of (sectors ?? []).entries())
    table.writeUInt32BE(value, index * 4);
  return Buffer.concat([...parts, footer]);
};
