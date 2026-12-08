import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeRequest {
  body: Record<string, unknown>;
  headers: IncomingMessage["headers"];
}

export type Handler = (res: ServerResponse, request: FakeRequest, index: number) => void;

export interface FakeServer {
  url: string;
  requests: FakeRequest[];
  close: () => Promise<void>;
}

/** 요청마다 handlers[순번] 을 부른다(모자라면 마지막 것을 되풀이). */
export async function startFakeServer(...handlers: Handler[]): Promise<FakeServer> {
  const requests: FakeRequest[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (text += chunk));
    req.on("end", () => {
      // GET(게이트웨이 순번 확인 같은)은 Ollama 처럼 404 — 요청 순번에 넣지 않는다
      if (req.method === "GET") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("404 page not found");
        return;
      }
      const request = { body: JSON.parse(text) as Record<string, unknown>, headers: req.headers };
      const index = requests.length;
      requests.push(request);
      const handler = handlers[Math.min(index, handlers.length - 1)];
      handler?.(res, request, index);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function sseHead(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
}

export function sseData(res: ServerResponse, chunk: unknown): void {
  res.write(`data: ${JSON.stringify(chunk)}\n\n`);
}

export function delta(value: Record<string, unknown>, finishReason: string | null = null): unknown {
  return { choices: [{ index: 0, delta: value, finish_reason: finishReason }] };
}

/** 조각들을 보내고 [DONE] 으로 끝낸다. */
export function sse(...chunks: unknown[]): Handler {
  return (res) => {
    sseHead(res);
    for (const chunk of chunks) sseData(res, chunk);
    res.end("data: [DONE]\n\n");
  };
}

export function status(code: number, text = "error"): Handler {
  return (res) => {
    res.writeHead(code, { "content-type": "text/plain" });
    res.end(text);
  };
}
