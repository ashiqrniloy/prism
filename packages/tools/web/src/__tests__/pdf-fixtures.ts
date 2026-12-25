/**
 * Small PDFs written by hand for the PDF reader's tests: compressed or plain content streams, an
 * image-only page, a password, and one that takes long to parse.
 */
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

export interface PdfFixture {
  /** One content stream per page. */
  readonly pages: readonly (string | Buffer)[];
  readonly compress?: boolean;
  /** A literal for the info dictionary's title, delimiters included. */
  readonly title?: string;
  /** RC4 40-bit encryption with this user password; empty means anybody can open it. */
  readonly password?: string;
}

/** A content stream that shows `text` on one line. */
export function textPage(text: string): string {
  return `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
}
/** A page that only paints an image, as a scan does. */
export const IMAGE_PAGE = "q 100 0 0 100 0 0 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \x80 EI Q";

/** About 4 KiB of file that inflates to 200 MB of blank page: seconds in one synchronous stretch. */
export function slowPdf(): Uint8Array {
  return buildPdf({ pages: [deflateSync(Buffer.alloc(200_000_000, " "))], compress: true, filters: "[/FlateDecode /FlateDecode]" });
}

export function buildPdf(fixture: PdfFixture & { readonly filters?: string }): Uint8Array {
  const { pages, compress = true, title, password, filters = "/FlateDecode" } = fixture;
  const id = Buffer.from("0123456789abcdef");
  const security = password === undefined ? undefined : encryption(password, id);
  const objects: Buffer[] = [];
  const add = (body: string | Buffer): number => objects.push(typeof body === "string" ? Buffer.from(body, "latin1") : body);
  add("<< /Type /Catalog /Pages 2 0 R >>");
  const pageIds = pages.map((_, index) => 4 + index * 2);
  add(`<< /Type /Pages /Kids [${pageIds.map((page) => `${page} 0 R`).join(" ")}] /Count ${pages.length} >>`);
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  for (const page of pages) {
    const contents = objects.length + 2;
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contents} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    const raw = typeof page === "string" ? Buffer.from(page, "latin1") : page;
    const packed = compress ? deflateSync(raw) : raw;
    const data = security === undefined ? packed : security.encrypt(contents, packed);
    add(
      Buffer.concat([
        Buffer.from(`<< /Length ${data.length}${compress ? ` /Filter ${filters}` : ""} >>\nstream\n`),
        data,
        Buffer.from("\nendstream"),
      ]),
    );
  }
  const trailer: string[] = [];
  if (title !== undefined) trailer.push(`/Info ${add(`<< /Title ${title} >>`)} 0 R`);
  if (security !== undefined)
    trailer.push(`/Encrypt ${add(security.dictionary)} 0 R /ID [<${id.toString("hex")}> <${id.toString("hex")}>]`);
  return assemble(objects, trailer.join(" "));
}

function assemble(objects: readonly Buffer[], trailer: string): Uint8Array {
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n")];
  let offset = parts[0]?.length ?? 0;
  const offsets: number[] = [];
  for (const [index, body] of objects.entries()) {
    const object = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from("\nendobj\n")]);
    offsets.push(offset);
    offset += object.length;
    parts.push(object);
  }
  const rows = offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("");
  const size = objects.length + 1;
  parts.push(
    Buffer.from(
      `xref\n0 ${size}\n0000000000 65535 f \n${rows}trailer\n<< /Size ${size} /Root 1 0 R ${trailer} >>\nstartxref\n${offset}\n%%EOF\n`,
    ),
  );
  return new Uint8Array(Buffer.concat(parts));
}

/** The password padding of the PDF standard security handler. */
const PADDING = Buffer.from("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a", "hex");

/** Revision 2 of the standard security handler: RC4 with a 40-bit key. */
function encryption(password: string, id: Buffer): { dictionary: string; encrypt(object: number, data: Buffer): Buffer } {
  const pad = (value: string): Buffer => Buffer.concat([Buffer.from(value, "latin1"), PADDING]).subarray(0, 32);
  const permissions = Buffer.alloc(4);
  permissions.writeInt32LE(-4);
  const owner = rc4(md5(pad("owner")).subarray(0, 5), pad(password));
  const key = md5(pad(password), owner, permissions, id).subarray(0, 5);
  const user = rc4(key, PADDING);
  return {
    dictionary: `<< /Filter /Standard /V 1 /R 2 /O <${owner.toString("hex")}> /U <${user.toString("hex")}> /P -4 >>`,
    encrypt: (object, data) => rc4(md5(key, Buffer.from([object & 255, object >> 8, 0, 0, 0])).subarray(0, 10), data),
  };
}

function md5(...parts: Buffer[]): Buffer {
  return createHash("md5").update(Buffer.concat(parts)).digest();
}

function rc4(key: Buffer, data: Buffer): Buffer {
  const state = Uint8Array.from({ length: 256 }, (_, index) => index);
  const swap = (a: number, b: number): void => {
    [state[a], state[b]] = [state[b] ?? 0, state[a] ?? 0];
  };
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + (state[i] ?? 0) + (key[i % key.length] ?? 0)) & 255;
    swap(i, j);
  }
  let i = 0;
  let j = 0;
  return Buffer.from(
    data.map((byte) => {
      i = (i + 1) & 255;
      j = (j + (state[i] ?? 0)) & 255;
      swap(i, j);
      return byte ^ (state[((state[i] ?? 0) + (state[j] ?? 0)) & 255] ?? 0);
    }),
  );
}
