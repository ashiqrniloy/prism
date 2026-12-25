import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** A real OPA stub on loopback answering `{ result }`; `requests` holds each request's authorization header (or ""), `bodies` its raw body. */
export async function withOpaStub(
  body: (stub: { url: string; requests: string[]; bodies: string[] }) => Promise<void>,
  result: unknown = true,
): Promise<void> {
  const requests: string[] = [];
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.headers.authorization ?? "");
    let received = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      received += chunk;
    });
    req.on("end", () => {
      bodies.push(received);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await body({ url: `http://127.0.0.1:${port}/v1/data/prism/allow`, requests, bodies });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
