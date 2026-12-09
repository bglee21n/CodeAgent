/**
 * 승인 흐름(3단계 계획 M20) — VS Code 없이 시험하도록 화면 동작은 ports 로 받는다.
 * 파일 도구 승인은 diff 편집기(지금 ↔ 제안)로 열고, destructive 등급은 승인 전에 확인 창을 한 번 더 띄운다.
 * diff 편집기를 닫는 것은 거절이 아니다(채팅 카드에서 다시 연다). 답했거나 코어가 거두면 편집기를 닫는다.
 */
import type { ApprovalRequest, ApprovalResponse, FileProposal } from "@codeagent/protocol";

export type FileApproval = ApprovalRequest & { proposal: FileProposal };

export function isFileApproval(request: ApprovalRequest): request is FileApproval {
  return request.proposal !== undefined;
}

/** 원격 반영·되돌리기·삭제처럼 되돌리기 어려운 명령은 승인 전에 한 번 더 묻는다 */
export function needsSecondConfirm(request: ApprovalRequest): boolean {
  return request.grade === "destructive";
}

export function commandText(request: ApprovalRequest): string {
  const input = request.input as { command?: unknown; cwd?: unknown } | null;
  if (input !== null && typeof input === "object" && typeof input.command === "string") return input.command;
  return `${request.tool} ${JSON.stringify(request.input)}`;
}

export function confirmText(request: ApprovalRequest): { message: string; detail: string } {
  const input = request.input as { cwd?: unknown } | null;
  const cwd = input !== null && typeof input === "object" && typeof input.cwd === "string" ? input.cwd : ".";
  return {
    message: "되돌리기 어려운 작업입니다. 실행할까요?",
    detail: [`명령: ${commandText(request)}`, `실행 폴더: ${cwd}`, `등급: ${request.grade}`, ...(request.reason === undefined ? [] : [`이유: ${request.reason}`])].join("\n"),
  };
}

function basename(rel: string): string {
  const parts = rel.split("/");
  return parts[parts.length - 1] ?? rel;
}

export function diffTitle(proposal: FileProposal): string {
  const name = basename(proposal.path);
  return proposal.created ? `${name} (새 파일 제안 — 승인 대기)` : `${name} (지금 ↔ 제안 — 승인 대기)`;
}

/** diff 편집기 양쪽 문서. key 는 가상 문서 URI 의 query(폴더가 여럿이어도 겹치지 않게 흐름이 매긴다) */
export interface DiffDocs {
  key: string;
  path: string;
  before: string;
  after: string;
  title: string;
}

export interface ApprovalPorts {
  /**
   * diff 편집기를 연다. 돌려준 값은 그 편집기의 오른쪽(제안) 문서 식별자.
   * ready 는 편집기를 띄우기 **전에** 그 식별자로 부른다 — 편집기가 보이자마자 누른 ✓ 가 요청을 찾게(M24 에서 발견한 경합)
   */
  openDiff(folderKey: string, docs: DiffDocs, ready?: (documentId: string) => void): Promise<string>;
  /** 연 diff 편집기를 닫고 가상 문서를 버린다 */
  closeDiff(documentId: string): void;
  /** 승인/거절/diff 보기 알림(답하지 않아도 된다) */
  notify?(folderKey: string, request: FileApproval): void;
  /** 확인 창. 승인하면 true */
  confirm(message: string, detail: string): Promise<boolean>;
  /** 거절 이유 입력. 입력 창을 취소하면 undefined(거절하지 않는다), 빈 글이면 이유 없이 거절 */
  askReason(target: string): Promise<string | undefined>;
}

interface Open {
  folderKey: string;
  request: ApprovalRequest;
  key: string;
  documentId?: string;
}

export class ApprovalFlow {
  private readonly open = new Map<string, Open>();
  private seq = 0;

  constructor(
    private readonly ports: ApprovalPorts,
    /** 채팅 쪽에 답을 넘긴다(대기 중이 아니면 false) */
    private readonly answer: (id: string, answer: ApprovalResponse, folderKey: string) => boolean,
  ) {}

  private keyOf(folderKey: string, id: string): string {
    return `${folderKey}\n${id}`;
  }

  private find(id: string, folderKey?: string): Open | undefined {
    if (folderKey !== undefined) return this.open.get(this.keyOf(folderKey, id));
    for (const o of this.open.values()) if (o.request.id === id) return o;
    return undefined;
  }

  /** 승인 요청이 들어왔다. 파일 도구면 diff 편집기를 연다 */
  async opened(folderKey: string, request: ApprovalRequest): Promise<void> {
    const entry: Open = { folderKey, request, key: `p${++this.seq}` };
    this.open.set(this.keyOf(folderKey, request.id), entry);
    if (!isFileApproval(request)) return;
    this.ports.notify?.(folderKey, request);
    await this.show(request.id, folderKey);
  }

  /** diff 편집기를 (다시) 연다. 파일 승인이 아니거나 이미 끝났으면 false */
  async show(id: string, folderKey?: string): Promise<boolean> {
    const entry = this.find(id, folderKey);
    if (entry === undefined || !isFileApproval(entry.request)) return false;
    const p = entry.request.proposal;
    const documentId = await this.ports.openDiff(entry.folderKey, { key: entry.key, path: p.path, before: p.before, after: p.after, title: diffTitle(p) }, (id) => {
      if (this.find(entry.request.id, entry.folderKey) === entry) entry.documentId = id;
    });
    // 여는 동안 답이 왔으면 바로 닫는다
    if (this.find(id, entry.folderKey) !== entry) {
      this.ports.closeDiff(documentId);
      return false;
    }
    entry.documentId = documentId;
    return true;
  }

  /** 승인 요청이 끝났다(답했거나 거뒀다) */
  closed(id: string, folderKey?: string): void {
    const entry = this.find(id, folderKey);
    if (entry === undefined) return;
    this.open.delete(this.keyOf(entry.folderKey, id));
    if (entry.documentId !== undefined) this.ports.closeDiff(entry.documentId);
  }

  /** diff 편집기 문서 → 승인 요청 */
  forDocument(documentId: string): { id: string; folderKey: string } | undefined {
    for (const o of this.open.values()) if (o.documentId === documentId) return { id: o.request.id, folderKey: o.folderKey };
    return undefined;
  }

  request(id: string, folderKey?: string): ApprovalRequest | undefined {
    return this.find(id, folderKey)?.request;
  }

  /** 승인 전 확인(destructive 만 확인 창). 대기 중이 아니면 false */
  async confirmApprove(id: string, folderKey?: string): Promise<boolean> {
    const entry = this.find(id, folderKey);
    if (entry === undefined) return false;
    if (!needsSecondConfirm(entry.request)) return true;
    const text = confirmText(entry.request);
    const ok = await this.ports.confirm(text.message, text.detail);
    // 확인 창을 띄운 사이에 거둬졌을 수 있다
    return ok && this.find(id, entry.folderKey) === entry;
  }

  /** 승인(diff 편집기·알림·명령에서). 실제로 답을 넘겼으면 true */
  async approve(id: string, folderKey?: string): Promise<boolean> {
    const entry = this.find(id, folderKey);
    if (entry === undefined) return false;
    if (!(await this.confirmApprove(id, entry.folderKey))) return false;
    return this.answer(id, { approved: true }, entry.folderKey);
  }

  /** 거절. feedback 을 주지 않으면 이유를 묻는다(입력 창을 취소하면 거절하지 않는다) */
  async reject(id: string, folderKey?: string, feedback?: string): Promise<boolean> {
    const entry = this.find(id, folderKey);
    if (entry === undefined) return false;
    const target = isFileApproval(entry.request) ? entry.request.proposal.path : commandText(entry.request);
    const reason = feedback ?? (await this.ports.askReason(target));
    if (reason === undefined) return false;
    const trimmed = reason.trim();
    return this.answer(id, trimmed === "" ? { approved: false } : { approved: false, feedback: trimmed }, entry.folderKey);
  }

  get size(): number {
    return this.open.size;
  }
}
