/**
 * 사용자 토큰(M14). 파일에는 사용자 ID 와 토큰의 SHA-256 만 둔다 — 토큰 원문은 발급할 때 한 번만 보여 준다.
 * 파일이 바뀌면 다시 읽는다(재시작 없이 폐기가 반영된다).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const TokenFileSchema = z.strictObject({
  version: z.literal(1),
  users: z.array(
    z.strictObject({
      user: z.string().min(1),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      created: z.string(),
    }),
  ),
});
type TokenFile = z.infer<typeof TokenFileSchema>;

/** 사용자 ID: 로그·파일 이름에 그대로 쓰므로 좁게 */
export const USER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const TOKEN_PREFIX = "cag_";

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export class TokenStore {
  private data: TokenFile = { version: 1, users: [] };
  /** 마지막으로 읽은 파일의 수정 시각·크기(같은 시각에 두 번 바뀌어도 크기로 알아챈다) */
  private loadedStamp = "";
  /** 마지막으로 읽지 못한 이유(읽기 실패면 직전 목록을 유지한다) */
  lastError: string | undefined;

  constructor(readonly file: string) {
    this.reload(true);
  }

  /** 파일이 바뀌었으면 다시 읽는다 */
  reload(force = false): void {
    let stamp: string;
    try {
      if (existsSync(this.file)) {
        const st = statSync(this.file);
        stamp = `${st.mtimeMs}:${st.size}`;
      } else stamp = "none";
    } catch {
      return;
    }
    if (!force && stamp === this.loadedStamp) return;
    this.loadedStamp = stamp;
    if (stamp === "none") {
      this.data = { version: 1, users: [] };
      this.lastError = undefined;
      return;
    }
    try {
      const parsed = TokenFileSchema.safeParse(JSON.parse(readFileSync(this.file, "utf8").replace(/^\uFEFF/, "")));
      if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      this.data = parsed.data;
      this.lastError = undefined;
    } catch (error) {
      this.lastError = (error as Error).message;
    }
  }

  /** 토큰이 맞으면 사용자 ID */
  verify(token: string): string | undefined {
    this.reload();
    const digest = Buffer.from(hashToken(token), "hex");
    let found: string | undefined;
    for (const u of this.data.users) {
      // 모든 항목을 같은 방식으로 비교한다(맞는 항목 위치가 시간에 드러나지 않게)
      if (timingSafeEqual(digest, Buffer.from(u.sha256, "hex")) && found === undefined) found = u.user;
    }
    return found;
  }

  list(): { user: string; created: string }[] {
    this.reload();
    return this.data.users.map((u) => ({ user: u.user, created: u.created }));
  }

  /** 새 토큰을 만든다(같은 사용자의 이전 토큰은 폐기). 원문은 돌려줄 때 한 번뿐이다. */
  add(user: string, now: Date = new Date()): string {
    if (!USER_ID.test(user)) throw new Error(`사용자 ID 는 영문·숫자·. _ - 로 64자까지입니다: ${user}`);
    this.reload(true);
    if (this.lastError !== undefined) throw new Error(`토큰 파일을 읽지 못했습니다: ${this.lastError}`);
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const users = this.data.users.filter((u) => u.user !== user);
    users.push({ user, sha256: hashToken(token), created: now.toISOString() });
    this.write({ version: 1, users });
    return token;
  }

  revoke(user: string): boolean {
    this.reload(true);
    if (this.lastError !== undefined) throw new Error(`토큰 파일을 읽지 못했습니다: ${this.lastError}`);
    const users = this.data.users.filter((u) => u.user !== user);
    if (users.length === this.data.users.length) return false;
    this.write({ version: 1, users });
    return true;
  }

  private write(data: TokenFile): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.file);
    this.reload(true);
  }
}

/** Authorization: Bearer <토큰> */
export function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return m?.[1];
}
