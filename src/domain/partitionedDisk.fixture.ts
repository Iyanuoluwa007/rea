import { crc32 } from "node:zlib";

export interface MbrFixtureEntry {
  readonly type: number;
  readonly first: number;
  readonly count: number;
  readonly status?: number;
}

export const writeMbr = (
  disk: Buffer,
  sector: number,
  entries: readonly MbrFixtureEntry[],
): void => {
  const at = sector * 512;
  disk.fill(0, at + 446, at + 512);
  for (const [slot, { type, first, count, status = 0 }] of entries.entries()) {
    const entry = at + 446 + slot * 16;
    disk[entry] = status;
    disk[entry + 4] = type;
    disk.writeUInt32LE(first, entry + 8);
    disk.writeUInt32LE(count, entry + 12);
  }
  disk.writeUInt16BE(0x55aa, at + 510);
};

export const patternDisk = (sectors: number): Buffer => {
  const disk = Buffer.alloc(sectors * 512);
  for (let sector = 1; sector < sectors; sector += 1)
    disk.fill(sector & 0xff, sector * 512, (sector + 1) * 512);
  return disk;
};

export interface GptFixtureEntry {
  readonly type: string;
  readonly first: number;
  readonly last: number;
  readonly name?: string;
}

export const LINUX_TYPE = "af3dc60f838472478e793d69d8477de4";
export const DISK_ID = "00112233445566778899aabbccddeeff";

export const gptDisk = ({
  entries,
  sectors = 256,
  sectorSize = 512,
  entryCount = 128,
  tableSectors = Math.ceil((128 * 128) / sectorSize),
}: {
  readonly entries: readonly GptFixtureEntry[];
  readonly sectors?: number;
  readonly sectorSize?: number;
  readonly entryCount?: number;
  readonly tableSectors?: number;
}): Buffer => {
  const disk = Buffer.alloc(sectors * sectorSize);
  for (let sector = 1; sector < sectors; sector += 1)
    disk.fill(sector & 0xff, sector * sectorSize, (sector + 1) * sectorSize);
  writeMbr(disk, 0, [{ type: 0xee, first: 1, count: sectors - 1 }]);
  const table = Buffer.alloc(tableSectors * sectorSize);
  for (const [slot, { type, first, last, name = "" }] of entries.entries()) {
    const at = slot * 128;
    Buffer.from(type, "hex").copy(table, at);
    table.fill(slot + 1, at + 16, at + 32);
    table.writeBigUInt64LE(BigInt(first), at + 32);
    table.writeBigUInt64LE(BigInt(last), at + 40);
    table.writeBigUInt64LE(4n, at + 48);
    table.write(name, at + 56, "utf16le");
  }
  const write = (own: number, other: number, tableAt: number): void => {
    const header = Buffer.alloc(sectorSize);
    header.write("EFI PART", 0, "latin1");
    header.writeUInt32LE(0x1_0000, 8);
    header.writeUInt32LE(92, 12);
    header.writeBigUInt64LE(BigInt(own), 24);
    header.writeBigUInt64LE(BigInt(other), 32);
    Buffer.from(DISK_ID, "hex").copy(header, 56);
    header.writeBigUInt64LE(BigInt(tableAt), 72);
    header.writeUInt32LE(entryCount, 80);
    header.writeUInt32LE(128, 84);
    header.writeUInt32LE(crc32(table), 88);
    header.writeUInt32LE(crc32(header.subarray(0, 92)), 16);
    header.copy(disk, own * sectorSize);
    table.copy(disk, tableAt * sectorSize);
  };
  write(1, sectors - 1, 2);
  write(sectors - 1, 1, sectors - 1 - tableSectors);
  return disk;
};
