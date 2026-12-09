/**
 * codeagent model enable|disable|allow|deny|list — 상용(외부) 모델 허용 정책(5단계 M32).
 * 사용자 설정 파일(commercial.*)만 고친다. 판정은 코어(config/commercial.ts)가 한다 — 여기서 새 규칙을 만들지 않는다.
 */
import {
  ExternalConsentStore,
  SettingsError,
  agentDirs,
  loadSettings,
  projectAllowed,
  settingsFile,
  withAllowedProject,
  withoutAllowedProject,
  writeUserSetting,
  type ExternalConsentHandler,
} from "@codeagent/core";
import type { LineAsker } from "./approval.js";
import type { CliIo } from "./io.js";
import { resolveProject } from "./run.js";

export const MODEL_POLICY_USAGE = [
  "사용법: codeagent model <명령>",
  "  enable                 상용(외부) 모델을 켠다 — 인터넷이 되는 PC 에서만(망분리 PC 에서는 켜지 않는다)",
  "  disable                상용 모델을 끈다(허용 목록은 남는다)",
  "  allow [<폴더>]         이 프로젝트(기본: 현재 폴더)에서 상용 모델을 고를 수 있게 한다",
  "  deny [<폴더>]          허용을 거두고 처음 보낼 때 받은 확인도 지운다",
  "  list                   켜짐·허용 프로젝트·외부 모델·확인 기록",
  "  check [옵션]           모델 연결·도구 호출 확인(codeagent model check --help)",
].join("\n");

function fail(io: CliIo, error: unknown): number {
  io.err(error instanceof SettingsError ? error.message : error instanceof Error ? error.message : String(error));
  return 1;
}

export function modelPolicyCommand(args: readonly string[], io: CliIo): number {
  const [sub, ...rest] = args;
  const file = settingsFile(agentDirs());
  try {
    switch (sub) {
      case "enable":
      case "disable": {
        if (rest.length > 0) break;
        writeUserSetting(file, "commercial.enabled", sub === "enable");
        io.out(sub === "enable" ? "상용 모델을 켰습니다. 프로젝트마다 codeagent model allow 로 허용해야 고를 수 있습니다." : "상용 모델을 껐습니다.");
        return 0;
      }
      case "allow":
      case "deny": {
        if (rest.length > 1) break;
        const root = resolveProject(rest[0]);
        if (root === undefined) {
          io.err(`폴더를 찾을 수 없습니다: ${rest[0] ?? "."}`);
          return 2;
        }
        const settings = loadSettings(file).settings;
        if (sub === "allow") {
          writeUserSetting(file, "commercial.projects", withAllowedProject(settings.commercial.projects, root));
          io.out(`허용했습니다: ${root}`);
          if (!settings.commercial.enabled) io.out("  상용 모델이 꺼져 있습니다 — codeagent model enable 로 켜야 고를 수 있습니다.");
          io.out("  처음 외부로 보낼 때 한 번 더 묻습니다.");
          return 0;
        }
        const next = withoutAllowedProject(settings.commercial.projects, root);
        const removed = new ExternalConsentStore(agentDirs().dataDir).removeProject(root);
        const note = removed > 0 ? ` (처음 보낼 때 확인 기록 ${removed}건 삭제)` : "";
        if (next.length !== settings.commercial.projects.length) {
          writeUserSetting(file, "commercial.projects", next);
          io.out(`허용을 거뒀습니다: ${root}${note}`);
        } else {
          io.out(`허용 목록에 없는 폴더입니다: ${root}${note}`);
        }
        // 상위 폴더 허용은 그대로 남는다 — 알린다
        if (projectAllowed(next, root)) io.out("  상위 폴더가 허용 목록에 있어 이 폴더는 여전히 허용됩니다 — codeagent model list 로 확인하세요.");
        return 0;
      }
      case "list": {
        if (rest.length > 0) break;
        const settings = loadSettings(file).settings;
        io.out(`상용 모델: ${settings.commercial.enabled ? "켜짐" : "꺼짐"}`);
        io.out("허용 프로젝트:");
        if (settings.commercial.projects.length === 0) io.out("  (없음)");
        for (const p of settings.commercial.projects) io.out(`  ${p}`);
        const external = settings.models.filter((m) => m.external);
        io.out("외부 모델:");
        if (external.length === 0) io.out("  (없음 — 설정의 models 에 external: true 인 연결이 없습니다)");
        for (const m of external) io.out(`  ${m.id} — ${m.model} @ ${m.baseUrl}`);
        const consents = new ExternalConsentStore(agentDirs().dataDir).list();
        io.out("처음 보낼 때 확인한 기록:");
        if (consents.length === 0) io.out("  (없음)");
        for (const c of consents) io.out(`  ${c.project} → ${c.provider} (${c.at})`);
        return 0;
      }
      default:
        break;
    }
  } catch (error) {
    return fail(io, error);
  }
  io.err(MODEL_POLICY_USAGE);
  return 2;
}

/** 처음 외부로 보낼 때 터미널에서 묻는다(대화형일 때만 넘긴다 — 없으면 코어가 보내지 않는다) */
export function createCliExternalConsent(io: CliIo, asker: LineAsker): ExternalConsentHandler {
  return async (request, signal) => {
    io.out("⚠ 이 프로젝트의 코드를 외부 모델로 처음 보냅니다.");
    io.out(`  모델: ${request.modelId} (${request.model})`);
    io.out(`  공급자: ${request.provider}`);
    io.out(`  비밀값 필터: ${request.redaction ? "켜짐" : "없음"}`);
    io.out("  허용하면 이 프로젝트·공급자는 다시 묻지 않습니다(codeagent model deny 로 거둘 수 있습니다).");
    try {
      const answer = await asker.question("보낼까요? [y/N] ", { signal: signal ?? new AbortController().signal });
      return /^(y|yes|예|ㅛ)$/i.test(answer.trim());
    } catch (error) {
      if (signal?.aborted === true) return false;
      throw error;
    }
  };
}
