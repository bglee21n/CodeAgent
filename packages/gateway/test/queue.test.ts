import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TokenStore, bearerToken, hashToken } from "../src/auth.js";
import { QueueCancelledError, QueueFullError, RequestQueue } from "../src/queue.js";

const started = async (p: Promise<void>): Promise<boolean> => {
  let done = false;
  void p.then(
    () => (done = true),
    () => undefined,
  );
  await new Promise((r) => setImmediate(r));
  return done;
};

describe("요청 큐", () => {
  it("동시 처리 상한까지 바로, 나머지는 FIFO 로 기다린다", async () => {
    const q = new RequestQueue({ concurrency: 2, maxQueue: 10, retryAfterSeconds: 5 });
    const a = q.enqueue("a");
    const b = q.enqueue("b");
    const c = q.enqueue("c");
    const d = q.enqueue("d");
    expect([await started(a.ready), await started(b.ready), await started(c.ready)]).toEqual([true, true, false]);
    expect(c.position()).toEqual({ position: 1, ahead: 0 });
    expect(d.position()).toEqual({ position: 2, ahead: 1 });
    expect(q.snapshot()).toEqual({ waiting: 2, running: 2, concurrency: 2 });
    a.release();
    expect(await started(c.ready)).toBe(true);
    expect(await started(d.ready)).toBe(false);
    expect(d.position()).toEqual({ position: 1, ahead: 0 });
  });

  it("사용자당 동시 1건 — 같은 사용자의 두 번째 요청은 뒤에 서고, 다른 사용자가 먼저 들어간다", async () => {
    const q = new RequestQueue({ concurrency: 4, maxQueue: 10, retryAfterSeconds: 5 });
    const a1 = q.enqueue("a");
    const a2 = q.enqueue("a");
    const b = q.enqueue("b");
    expect(await started(a1.ready)).toBe(true);
    expect(await started(a2.ready)).toBe(false);
    expect(await started(b.ready)).toBe(true);
    expect(q.userPositions("a")).toEqual([
      { position: 0, ahead: 0 },
      { position: 1, ahead: 0 },
    ]);
    a1.release();
    expect(await started(a2.ready)).toBe(true);
  });

  it("기다리다 그만두면 큐에서 빠지고 뒤 요청이 앞당겨진다", async () => {
    const q = new RequestQueue({ concurrency: 1, maxQueue: 10, retryAfterSeconds: 5 });
    const a = q.enqueue("a");
    const b = q.enqueue("b");
    const c = q.enqueue("c");
    b.release();
    await expect(b.ready).rejects.toBeInstanceOf(QueueCancelledError);
    expect(c.position()).toEqual({ position: 1, ahead: 0 });
    a.release();
    a.release();
    expect(await started(c.ready)).toBe(true);
    expect(q.snapshot()).toEqual({ waiting: 0, running: 1, concurrency: 1 });
  });

  it("대기 상한을 넘으면 QueueFullError(Retry-After)", () => {
    const q = new RequestQueue({ concurrency: 1, maxQueue: 1, retryAfterSeconds: 7 });
    q.enqueue("a");
    q.enqueue("b");
    try {
      q.enqueue("c");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(QueueFullError);
      expect((error as QueueFullError).retryAfterSeconds).toBe(7);
    }
  });
});

describe("토큰", () => {
  it("파일에는 사용자와 SHA-256 만, 발급·확인·폐기, 바깥에서 바뀐 파일을 다시 읽는다", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gw-tokens-"));
    try {
      const file = path.join(dir, "tokens.json");
      const store = new TokenStore(file);
      const token = store.add("kim");
      expect(token.startsWith("cag_")).toBe(true);
      const text = readFileSync(file, "utf8");
      expect(text).not.toContain(token);
      expect(text).toContain(hashToken(token));
      expect(store.verify(token)).toBe("kim");
      expect(store.verify(`${token}x`)).toBeUndefined();

      // 다시 발급하면 이전 토큰은 막힌다
      const second = store.add("kim");
      expect(store.verify(token)).toBeUndefined();
      expect(store.verify(second)).toBe("kim");

      // 다른 프로세스가 폐기해도 다음 확인에서 반영된다
      const other = new TokenStore(file);
      expect(other.revoke("kim")).toBe(true);
      expect(store.verify(second)).toBeUndefined();
      expect(other.revoke("kim")).toBe(false);

      expect(() => store.add("bad user")).toThrow(/사용자 ID/);
      // 깨진 파일이면 직전 목록을 유지하고 이유를 남긴다
      const third = store.add("lee");
      writeFileSync(file, "{ 깨짐", "utf8");
      expect(store.verify(third)).toBe("lee");
      expect(store.lastError).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Bearer 머리", () => {
    expect(bearerToken("Bearer abc")).toBe("abc");
    expect(bearerToken("bearer  abc ")).toBe("abc");
    expect(bearerToken("Basic abc")).toBeUndefined();
    expect(bearerToken(undefined)).toBeUndefined();
  });
});
