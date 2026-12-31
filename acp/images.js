/** Clipboard images, in a format models accept. Windows hands them over as uncompressed BMP. */

import { crc32, deflate } from "node:zlib";
import { promisify } from "node:util";
import { getNativeClipboard } from "@earendil-works/pi-tui";

const MAX_BYTES = 15 * 1024 * 1024;
const MAX_PIXELS = 100_000_000;
const compress = promisify(deflate);

export function imageType(bytes) {
  const hex = Buffer.from(bytes.subarray(0, 12)).toString("hex");
  if (hex.startsWith("89504e470d0a1a0a")) return "image/png";
  if (hex.startsWith("ffd8ff")) return "image/jpeg";
  if (hex.startsWith("47494638")) return "image/gif";
  if (hex.startsWith("52494646") && hex.endsWith("57454250")) return "image/webp";
  if (hex.startsWith("424d")) return "image/bmp";
  return null;
}

function chunk(type, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, data.length + 8)), data.length + 8);
  return out;
}

/** Clipboard bitmaps are 24 or 32 bits per pixel, blue first. */
export async function bmpToPng(bytes) {
  const bmp = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const unsupported = () => new Error("This kind of clipboard image is not supported");
  if (bmp.length < 54) throw unsupported();
  const start = bmp.readUInt32LE(10), headerSize = bmp.readUInt32LE(14), width = bmp.readInt32LE(18), signedHeight = bmp.readInt32LE(22);
  const bits = bmp.readUInt16LE(28), compression = bmp.readUInt32LE(30), height = Math.abs(signedHeight);
  const step = bits / 8, stride = Math.ceil((width * bits) / 32) * 4;
  if (headerSize < 40 || width < 1 || height < 1 || width * height > MAX_PIXELS || ![24, 32].includes(bits) || start + stride * height > bmp.length) throw unsupported();
  // 3 = the channel masks are spelled out; only the usual order is worth supporting.
  if (compression !== 0 && !(compression === 3 && bits === 32 && bmp.readUInt32LE(54) === 0xff0000 && bmp.readUInt32LE(58) === 0xff00 && bmp.readUInt32LE(62) === 0xff)) throw unsupported();
  // Most programs leave the fourth byte at zero, which does not mean invisible.
  let alpha = false;
  if (bits === 32) for (let at = start + 3; at < start + stride * height && !alpha; at += 4) alpha = bmp[at] !== 0;
  const channels = alpha ? 4 : 3;
  const rows = Buffer.alloc((width * channels + 1) * height);
  let to = 0;
  for (let y = 0; y < height; y++) {
    let from = start + stride * (signedHeight > 0 ? height - 1 - y : y);
    to++; // filter type 0
    for (let x = 0; x < width; x++, from += step) {
      rows[to++] = bmp[from + 2];
      rows[to++] = bmp[from + 1];
      rows[to++] = bmp[from];
      if (alpha) rows[to++] = bmp[from + 3];
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, alpha ? 6 : 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", await compress(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** @returns {Promise<{ mimeType: string, data: string } | null>} the clipboard's image for a prompt, or null if it holds none */
export async function clipboardImage(clipboard = getNativeClipboard()) {
  let bytes = await clipboard?.getImage();
  if (bytes === undefined) throw new Error("Reading images from the clipboard does not work on this system");
  if (bytes === null) return null;
  if (imageType(bytes) === "image/bmp") bytes = await bmpToPng(bytes);
  const mimeType = imageType(bytes);
  if (mimeType === null) throw new Error("This kind of clipboard image is not supported");
  if (bytes.length > MAX_BYTES) throw new Error("The clipboard image is too large");
  return { mimeType, data: Buffer.from(bytes).toString("base64") };
}
