import picomatch from "picomatch";
import type { Settings } from "../config/schema.js";
import type { Classification } from "./grades.js";

/**
 * 보호 파일(PRD 7.4): 빌드·테스트 설정처럼 검증 명령이 실행하는 코드를 바꾸는 파일.
 * 수정은 두 모드 모두 승인을 받는다. 목록은 모든 언어 프로필의 protectedFiles 와 policy.protectedFiles 의 합이다
 * (감지되지 않은 언어의 파일도 지킨다 — 새로 만든 package.json 이 다음 검증 명령을 바꿀 수 있다).
 *
 * 규칙: "/" 가 없는 패턴은 어느 폴더의 같은 이름에도 맞는다(서브 프로젝트의 package.json).
 * "/" 가 있으면 루트 기준 경로이고, 서브 프로젝트 아래에서도 맞도록 "** /" 를 앞에 붙인 패턴도 본다.
 * 어느 쪽이든 그 경로 아래(폴더 안의 파일)도 지킨다 — 끝의 "/" 는 있어도 없어도 같다(2단계 M16 에서 고침:
 * AGENTS.md 의 `dist/` 가 폴더 안 파일을 지키지 못했다).
 */
export class ProtectedFiles {
  private readonly matchers: ((path: string) => boolean)[];
  readonly patterns: readonly string[];

  constructor(patterns: readonly string[], platform: NodeJS.Platform = process.platform) {
    this.patterns = [...new Set(patterns)];
    const options = { dot: true, nocase: platform === "win32" };
    this.matchers = this.patterns.flatMap((pattern) => {
      const p = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
      if (p === "") return [];
      // 경로를 지키면 그 아래도 지킨다(AGENTS.md 의 `dist/`·`legacy` 처럼 폴더를 적은 경우)
      if (!p.includes("/")) return [picomatch(p, { ...options, basename: true }), picomatch(`**/${p}/**`, options)];
      return [picomatch(p, options), picomatch(`**/${p}`, options), picomatch(`${p}/**`, options), picomatch(`**/${p}/**`, options)];
    });
  }

  static fromSettings(settings: Settings, platform?: NodeJS.Platform): ProtectedFiles {
    const fromLanguages = Object.values(settings.languages).flatMap((l) => l.protectedFiles);
    return new ProtectedFiles([...fromLanguages, ...settings.policy.protectedFiles], platform);
  }

  matches(rel: string): boolean {
    const p = rel.replace(/\\/g, "/");
    return this.matchers.some((m) => m(p));
  }

  /** write 판정에 보호 파일이 있으면 write_protected 로 올린다 */
  apply(classification: Classification): Classification {
    if (classification.grade !== "write") return classification;
    const hit = (classification.paths ?? []).filter((p) => this.matches(p));
    if (hit.length === 0) return classification;
    return { ...classification, grade: "write_protected", reason: `보호 파일 수정(${hit.join(", ")})` };
  }
}
