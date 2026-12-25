/** Reads the pixel size of a PNG or JPEG from its header. Undefined for anything it cannot read; never throws. */

export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

export function readImageSize(bytes: Buffer): ImageSize | undefined {
  return pngSize(bytes) ?? jpegSize(bytes);
}

function pngSize(bytes: Buffer): ImageSize | undefined {
  // The IHDR chunk is always first: width at byte 16, height at byte 20.
  if (bytes.byteLength < 24 || bytes.readUInt32BE(0) !== 0x89504e47) return undefined;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** Walks the marker segments up to the frame header (SOF). */
function jpegSize(bytes: Buffer): ImageSize | undefined {
  if (bytes.byteLength < 4 || bytes.readUInt16BE(0) !== 0xffd8) return undefined;
  let at = 2;
  while (at < bytes.byteLength && bytes[at] === 0xff) {
    // Any number of 0xff fill bytes may come before a marker.
    while (bytes[at] === 0xff) at += 1;
    const marker = bytes[at];
    at += 1;
    if (marker === undefined || marker === 0xda || marker === 0xd9) return undefined;
    // TEM and the restart markers stand alone.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (at + 2 > bytes.byteLength) return undefined;
    const length = bytes.readUInt16BE(at);
    if (isFrameHeader(marker)) return at + 7 > bytes.byteLength || length < 7 ? undefined : frameSize(bytes, at);
    if (length < 2) return undefined;
    at += length;
  }
  return undefined;
}

/** SOF0 to SOF15, without DHT (0xc4), JPG (0xc8) and DAC (0xcc), which share the range. */
function isFrameHeader(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function frameSize(bytes: Buffer, at: number): ImageSize | undefined {
  const height = bytes.readUInt16BE(at + 3);
  const width = bytes.readUInt16BE(at + 5);
  // A height of 0 means "given later in the file".
  return width === 0 || height === 0 ? undefined : { width, height };
}
