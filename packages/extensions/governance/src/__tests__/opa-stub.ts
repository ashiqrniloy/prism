import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** A real OPA stub on loopback answering `{ result }`; `requests` holds each request's authorization header (or ""). */
export async function withOpaStub(
  body: (stub: { url: string; requests: string[] }) => Promise<void>,
  result: unknown = true,
): Promise<void> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.headers.authorization ?? "");
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await body({ url: `http://127.0.0.1:${port}/v1/data/prism/allow`, requests });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
