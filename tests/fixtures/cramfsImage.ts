import { crc32, deflateSync, inflateSync } from "node:zlib";

const image = (deflated: string): Buffer =>
  inflateSync(Buffer.from(deflated, "base64"));

export const MKFS_CRAMFS_IMAGES = [
  {
    options: "-N little",
    byteOrder: "little",
    bytes: () =>
      image(
        "eNrtz91Lk1EcwPHv2WQtye0ZBV2I5O4miUjdBUG+LAQ1RZGufXlsw2d75p5nMCHIl9144x8QUxzoRTeyblPMdSFpiYwJCUGDINJoqIR1+cTZCKG/4Xyuzvn9zu/lhB8ehNDATU2XGUskdcvSJ5qHBvofD4vlpyMy5wHqASs2ahhcqXTAILBTVzt3A4XrMBFNVu+SC9BjCXsGWJs7cXvgXpcfIrphmG122pbxwNXb6ZSe0mXvxdrcDj+Mm4mZtTnIPoB5DSKmoVuAk4MbcmYjGNH4lJx5CxA+sFJjyJp/feOmHYnGn+ERkM5+6DnY2/vuwtvrugP9AhYELAvYquYr7wuBHQ3yb6Oh9d2c7QR+FntXFk/3v21UTse3p14E64MZrdMbzGhfzWle5lvKsuh1w2wztE9uiHDR0i6cm8/nM+tNjcNffiezl28+l8oXYVn2cQnyx/4n5bPBdLZSEA3Au9U/AzH/Nbn+eVwDITM5AV73qn529MMp3m995AJnctPn6xOdR9U9S6XSofzKp7uvQoLbv+raUBRFURRFURRFUZT//AXNjouP",
      ),
  },
  {
    options: "-N big",
    byteOrder: "big",
    bytes: () =>
      image(
        "eNrtz99LU2Ecx/H3s8ka4o8zFLoQyV21KCTqJoKBLReBmZLQfemxDc925s4ZHEGo5W688Q+QUzhwF97IvK3IHxeilcSYUBA4CKKMhkpUl6eeFBT/hud18eV5+H6+z4/IVjQOGoBflptmKpPVLUsf6bo30H9r6H5pfeeoFwAardQDw+DYjbqsg7K0Ha57aYDzI8nsUQ+CgJ7K2BNAft7/DQJXmiCa0A3D7LYdGwjNH2fHc3pOB6b/zwfkedFhMzORl5nrrszEEqahW0DRk5kmmTGNZHrs8M52ub9m5R6SP3Fu2rQTyfSjf68QAcd9e3trc/Orj2Cf75xMiH4QUyCegXjluPWN1dCKBuXlZKS0XrS90I9K3/Pp3TdfFuu7w6/HHocbwwUtFgwXtM/mOLPlCzU5tNT8pAsujy6KeMXSDry2yaeFUmfH0M7vrPvrxadq7SAux97NQPlj693a3qDj1ldFM7A292cg1XqmHdhPayBkpygg6J/T97a/e5Wrl3p84I2+bGm5I2Igth23Wq2+l1/5cHEhIjj7s6EbRVEURVEURVEURTnlLwGuiwo=",
      ),
  },
  {
    options: "-p",
    byteOrder: "little",
    bytes: () =>
      image(
        "eNrt0l9LU2EcwPHv2Yk1RuoZBl1I5KCLiTEl7xShaYvATMlXoO7Yhmc7c+cMJgj+2403vYBY4UAvupF1m1Gui8hUZEwoCBoEUUrDSVSXR56Z6EXvoOdz9TzP7/n9eeAB6X8W7t0JoIH6d99vxpMp3bL0SOuDocE7I+sHkZqIuQEvYMVHDeNcfjUEw8DG9ZP1baDYBpFYqr4XXIAeT9rTwMr8d9UNN/s7IKobhhm0M7Y4953dnUrraV3UXjrpG+qAcTM5vTIPuW5Y6ISoaegW4OThkujZA0YsMSl6XgaUIFjpMUTOad2EaUdjiYe4Vcjktu7ubG5+c+EZcF2DQRUWVXiiwst6vPqu6NvQoPA6Flh9m7cd34/SwNOl/fdf16r7468mZ/1ef1br8/iz2hdziseFtopIet4w1wqdE2tKuGRpR07zzEJ29WrLyOffqdyvF5/KlaOwSNt+BIWPTfcrh8OZXLWoNABvlv8MxZsuivFrCQ0UEckr4FGX9cO9A6fUdeOWC5yJ9cbGe0rfXn3Ocrm8K57yof1ZQOHKzwtB+aslSZIkSZIkSfqXY1T9jio=",
      ),
  },
] as const;

export const updateCramfsChecksum = (bytes: Buffer): Buffer => {
  bytes.writeUInt32LE(0, 32);
  bytes.writeUInt32LE(crc32(bytes), 32);
  return bytes;
};

export const EXTENDED_POINTER_BLOCKS = [
  { name: "stored", data: Buffer.alloc(4096, "stored block ") },
  { name: "direct stored", data: Buffer.alloc(4096, "direct stored ") },
  { name: "direct compressed", data: Buffer.alloc(4096, "direct zlib ") },
  { name: "compressed", data: Buffer.alloc(4096, "zlib ") },
  { name: "stored tail", data: Buffer.alloc(100, "tail ") },
] as const;

export const extendedPointerImage = (): Buffer => {
  const bytes = Buffer.alloc(24_576);
  const data = EXTENDED_POINTER_BLOCKS.map((block) => block.data);
  const inode = (at: number, mode: number, size: number, place: number) => {
    bytes.writeUInt16LE(mode, at);
    bytes.writeUInt32LE(size, at + 4);
    bytes.writeUInt32LE(((place / 4) << 6) | (at === 64 ? 0 : 1), at + 8);
  };
  bytes.writeUInt32LE(0x28cd3d45, 0);
  bytes.writeUInt32LE(bytes.length, 4);
  bytes.writeUInt32LE(0x803, 8);
  bytes.write("Compressed ROMFS", 16);
  inode(64, 0o40755, 16, 76);
  inode(76, 0o100644, Buffer.concat(data).length, 92);
  bytes.write("file", 88);
  const table = 92;
  const pointer = (index: number, value: number) =>
    bytes.writeUInt32LE(value >>> 0, table + index * 4);
  let at = table + data.length * 4;
  data[0]!.copy(bytes, at);
  at += 4096;
  pointer(0, 0x8000_0000 + at);
  data[1]!.copy(bytes, 8192);
  pointer(1, 0xc000_0000 + 8192 / 4);
  const direct = deflateSync(data[2]!);
  bytes.writeUInt16LE(direct.length, 16_384);
  direct.copy(bytes, 16_386);
  pointer(2, 0x4000_0000 + 16_384 / 4);
  at = 16_386 + direct.length;
  const plain = deflateSync(data[3]!);
  plain.copy(bytes, at);
  at += plain.length;
  pointer(3, at);
  data[4]!.copy(bytes, at);
  pointer(4, 0x8000_0000 + at + data[4]!.length);
  return updateCramfsChecksum(bytes);
};
