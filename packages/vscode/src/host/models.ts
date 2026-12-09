/**
 * 모델 추가·삭제 명령(5단계 M34). 상용 공급자는 바뀔 수 있으므로 화면에서 모델 연결을 등록한다.
 * 규칙·쓰기는 코어(config/modelAdd·modelRemove — CLI codeagent model add|remove 와 같은 함수)가 하고,
 * 확장은 입력을 받고 키를 VS Code SecretStorage 에만 둔다(코어는 메모리에만).
 */
import * as vscode from "vscode";
import { Methods, type ConfigModelAddResult, type ConfigModelListResult, type ConfigModelRemoveResult } from "@codeagent/protocol";
import type { CoreClient } from "../core/core-client.js";
import type { Secrets } from "./secrets.js";

const APIS = [
  { label: "OpenAI 호환 (Chat Completions)", api: "openai" as const, url: "https://api.openai.com/v1", description: "OpenAI·호환 공급자·사내 vLLM/Ollama" },
  { label: "Anthropic (Messages API)", api: "anthropic" as const, url: "https://api.anthropic.com/v1", description: "Messages API 형식 공급자" },
];

/** 모델 이름 → 연결 id 후보(소문자·숫자·._-) */
export function suggestModelId(model: string): string {
  const id = model
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "");
  return id === "" ? "model" : id;
}

/** "3 15 USD" · "3 15 0.3 USD" → 단가(코어 parseModelCost 와 같은 형식) */
export function parseCost(text: string): { currency: string; inputPer1M: number; outputPer1M: number; cachedInputPer1M?: number } | undefined {
  const words = text.trim().split(/\s+/);
  const currency = words[words.length - 1];
  const nums = words.slice(0, -1).map(Number);
  if (currency === undefined || !/^[A-Z]{3}$/.test(currency) || (nums.length !== 2 && nums.length !== 3) || nums.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  const [inputPer1M, outputPer1M, cachedInputPer1M] = nums as [number, number, number | undefined];
  return { currency, inputPer1M, outputPer1M, ...(cachedInputPer1M === undefined ? {} : { cachedInputPer1M }) };
}

function validUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? undefined : "http(s) 주소가 아닙니다";
  } catch {
    return "주소 형식이 아닙니다(예: https://api.example.com/v1)";
  }
}

export async function addModel(core: CoreClient, secrets: Secrets): Promise<ConfigModelAddResult | undefined> {
  const kind = await vscode.window.showQuickPick(APIS, { title: "모델 추가 (1/5) — API 형식", placeHolder: "공급자가 쓰는 API 형식" });
  if (kind === undefined) return undefined;
  const baseUrl = await vscode.window.showInputBox({ title: "모델 추가 (2/5) — API 주소", value: kind.url, validateInput: validUrl, ignoreFocusOut: true });
  if (baseUrl === undefined) return undefined;
  const model = await vscode.window.showInputBox({ title: "모델 추가 (3/5) — 공급자의 모델 이름", prompt: "요청 본문의 model 값", validateInput: (v) => (v.trim() === "" ? "모델 이름이 필요합니다" : undefined), ignoreFocusOut: true });
  if (model === undefined) return undefined;
  const id = await vscode.window.showInputBox({
    title: "모델 추가 (4/5) — 이 연결의 id",
    value: suggestModelId(model.trim()),
    validateInput: (v) => (/^[a-z0-9][a-z0-9._-]*$/.test(v) ? undefined : "소문자·숫자·._- 만 씁니다"),
    ignoreFocusOut: true,
  });
  if (id === undefined) return undefined;
  const where = await vscode.window.showQuickPick(
    [
      { label: "외부(상용) 공급자", external: true, description: "허용 정책·비밀값 필터·처음 보낼 때 확인을 지난다" },
      { label: "사내 서버", external: false, description: "회사 안 모델 서버(게이트웨이·vLLM)" },
    ],
    { title: "모델 추가 (5/5) — 어디에 있는 모델인가" },
  );
  if (where === undefined) return undefined;
  // 단가(선택, M35): 호출량·비용 표시와 월 한도가 쓴다. 비우면 토큰 수만 센다
  const costText = await vscode.window.showInputBox({
    title: "단가(선택) — 1M 토큰당",
    prompt: "입력 출력 [캐시 입력] 통화 — 예: 3 15 0.3 USD. 비우면 토큰 수만 셉니다(월 한도가 있으면 외부 모델은 막힙니다)",
    validateInput: (v) => (v.trim() === "" || parseCost(v) !== undefined ? undefined : "예: 3 15 USD 또는 3 15 0.3 USD"),
    ignoreFocusOut: true,
  });
  if (costText === undefined) return undefined;
  const cost = parseCost(costText);
  let result: ConfigModelAddResult;
  try {
    result = await core.request<ConfigModelAddResult>(Methods.configModelAdd, {
      id,
      api: kind.api,
      baseUrl: baseUrl.trim(),
      model: model.trim(),
      external: where.external,
      ...(cost === undefined ? {} : { cost }),
    });
  } catch (error) {
    void vscode.window.showErrorMessage(`CodeAgent: 모델을 더하지 못했습니다 — ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  if (result.secret !== undefined) {
    const key = await vscode.window.showInputBox({
      title: `${id} — 인증 키`,
      prompt: `키(이름 ${result.secret})는 VS Code SecretStorage 에만 저장됩니다. 지금 넣지 않으면 'CodeAgent: 게이트웨이 로그인'으로 나중에 넣습니다.`,
      password: true,
      ignoreFocusOut: true,
    });
    if (key !== undefined && key.trim() !== "") await secrets.store(result.secret, key.trim());
  }
  const next = result.external ? " 상용 모델을 쓰려면 설정 화면에서 commercial.enabled 를 켜고 commercial.projects 에 이 폴더를 넣으세요(또는 codeagent model enable·allow)." : "";
  void vscode.window.showInformationMessage(`CodeAgent: 모델 ${id} 를 더했습니다(프로필 ${result.profile}).${next}`);
  return result;
}

export async function removeModel(core: CoreClient, secrets: Secrets): Promise<ConfigModelRemoveResult | undefined> {
  const list = await core.request<ConfigModelListResult>(Methods.configModelList, {});
  const picked = await vscode.window.showQuickPick(
    list.models.map((m) => ({ label: m.label ?? m.id, description: `${m.model} @ ${m.baseUrl}${m.external ? " · 외부" : ""}`, id: m.id })),
    { title: "모델 삭제" },
  );
  if (picked === undefined) return undefined;
  const ok = await vscode.window.showWarningMessage(`CodeAgent: 모델 연결 ${picked.id} 를 사용자 설정에서 지울까요? 보관한 키도 지웁니다.`, { modal: true }, "지우기");
  if (ok !== "지우기") return undefined;
  let result: ConfigModelRemoveResult;
  try {
    result = await core.request<ConfigModelRemoveResult>(Methods.configModelRemove, { id: picked.id });
  } catch (error) {
    void vscode.window.showErrorMessage(`CodeAgent: 모델을 지우지 못했습니다 — ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  if (result.secret !== undefined && !result.secretInUse) await secrets.remove(result.secret);
  void vscode.window.showInformationMessage(`CodeAgent: 모델 ${result.id} 를 지웠습니다. 기본 모델: ${result.defaultModel}`);
  return result;
}

/** 계획 모델 고르기(5단계 M36 routing.plan, 사용자 설정). 규칙·검증은 코어 config/update */
export async function setPlanModel(core: CoreClient): Promise<string | null | undefined> {
  const list = await core.request<ConfigModelListResult>(Methods.configModelList, {});
  const picked = await vscode.window.showQuickPick(
    [
      { label: "끄기", description: "작업 모델로 계획한다", id: null as string | null },
      ...list.models.map((m) => ({ label: m.label ?? m.id, description: `${m.model}${m.external ? " · 외부" : ""}`, id: m.id as string | null })),
    ],
    { title: "계획 모델 — 계획 호출만 이 모델로(예: 상용으로 계획, 로컬로 실행)" },
  );
  if (picked === undefined) return undefined;
  await core.request(Methods.configUpdate, { scope: "user", key: "routing.plan", ...(picked.id === null ? {} : { value: picked.id }) });
  void vscode.window.showInformationMessage(
    picked.id === null ? "CodeAgent: 계획 모델을 껐습니다" : `CodeAgent: 계획 모델 ${picked.id} — 허용이 없으면 작업 모델로 계획하고 알립니다`,
  );
  return picked.id;
}
