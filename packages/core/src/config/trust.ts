/**
 * 신뢰하는 폴더 목록(PRD 7.6 Workspace Trust 의 CLI 대응, 2단계 계획 M10).
 * 사용자 데이터 폴더에 두므로 저장소가 스스로 신뢰를 주장할 수 없다. 폴더를 신뢰하면 그 아래도 신뢰한다.
 * 신뢰하지 않은 폴더: 워크스페이스 설정을 읽지 않고, 읽기 말고는 아무것도 하지 않는다.
 * 3단계 VS Code 확장은 VS Code 의 Workspace Trust 값을 쓴다.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export const TRUST_FILE = "trusted-folders.json";

interface TrustFile {
  version: 1;
  folders: string[];
}

export class TrustStore {
  readonly file: string;

  constructor(
    dataDir: string,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {
    this.file = path.join(dataDir, TRUST_FILE);
  }

  private normalize(folder: string): string {
    const p = this.platform === "win32" ? path.win32 : path.posix;
    const resolved = p.resolve(folder).replace(/[\\/]+$/, "");
    return this.platform === "win32" ? resolved.toLowerCase() : resolved;
  }

  list(): string[] {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<TrustFile>;
      return Array.isArray(raw.folders) ? raw.folders.filter((f): f is string => typeof f === "string") : [];
    } catch {
      return [];
    }
  }

  isTrusted(folder: string): boolean {
    const target = this.normalize(folder);
    const sep = this.platform === "win32" ? "\\" : "/";
    return this.list().some((f) => {
      const trusted = this.normalize(f);
      return target === trusted || target.startsWith(trusted.endsWith(sep) ? trusted : `${trusted}${sep}`);
    });
  }

  add(folder: string): void {
    const p = this.platform === "win32" ? path.win32 : path.posix;
    const resolved = p.resolve(folder);
    const folders = this.list().filter((f) => this.normalize(f) !== this.normalize(resolved));
    this.save([...folders, resolved]);
  }

  /** 목록에 있던 것을 지웠으면 true */
  remove(folder: string): boolean {
    const before = this.list();
    const after = before.filter((f) => this.normalize(f) !== this.normalize(folder));
    if (after.length === before.length) return false;
    this.save(after);
    return true;
  }

  private save(folders: string[]): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, folders } satisfies TrustFile, null, 2)}\n`);
    renameSync(tmp, this.file);
  }
}
