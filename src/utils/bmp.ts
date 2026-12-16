import type { Image } from "./png.js";

export class BmpError extends Error {
  constructor(why: string) {
    super(`BMP: ${why}`);
    this.name = "BmpError";
  }
}

const MAX_PIXELS = 16_000_000;

export function decodeBmp(bmp: Buffer): Image {
  if (bmp[0] !== 0x42 || bmp[1] !== 0x4d) throw new BmpError("not a BMP file");
  if (bmp.length < 18) throw new BmpError("truncated");
  const offset = bmp.readUInt32LE(10);
  const headerSize = bmp.readUInt32LE(14);
  if (headerSize !== 40 && headerSize !== 108 && headerSize !== 124) throw new BmpError(`header of ${headerSize} bytes is not supported`);
  if (bmp.length < 14 + headerSize) throw new BmpError("truncated");
  const width = bmp.readInt32LE(18);
  const signedHeight = bmp.readInt32LE(22);
  const height = Math.abs(signedHeight);
  const planes = bmp.readUInt16LE(26);
  const bits = bmp.readUInt16LE(28);
  const compression = bmp.readUInt32LE(30);
  if (planes !== 1) throw new BmpError(`${planes} planes are not supported`);
  if (bits !== 24 && bits !== 32) throw new BmpError(`bit count ${bits} is not supported`);
  if (compression !== 0 && compression !== 3) throw new BmpError(`compression ${compression} is not supported`);
  const headers = 14 + headerSize + (compression === 3 && headerSize === 40 ? 12 : 0);
  if (bmp.length < headers) throw new BmpError("truncated");
  if (compression === 3 && (bits !== 32 || bmp.readUInt32LE(54) !== 0x00ff0000 || bmp.readUInt32LE(58) !== 0x0000ff00 || bmp.readUInt32LE(62) !== 0x000000ff)) {
    throw new BmpError("colour masks are not the standard 32 bit ones");
  }
  if (width < 1 || !height || width * height > MAX_PIXELS) throw new BmpError(`size ${width} x ${signedHeight} is not allowed`);
  const stride = Math.floor((bits * width + 31) / 32) * 4;
  if (offset < headers || offset >= bmp.length) throw new BmpError(`pixel data offset ${offset} is not inside the file`);
  if (offset + stride * height > bmp.length) throw new BmpError("pixel data is truncated");

  const bytes = bits / 8;
  const data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) {
    const row = offset + (signedHeight > 0 ? height - 1 - y : y) * stride;
    for (let x = 0; x < width; x++) {
      const from = row + x * bytes;
      const to = (y * width + x) * 4;
      data[to] = bmp[from + 2];
      data[to + 1] = bmp[from + 1];
      data[to + 2] = bmp[from];
    }
  }
  return { width, height, data };
}
