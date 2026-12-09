// 평가용 가짜 이슈 조회(등록 도구 command, 4단계 M31). 내용은 지어낸 것이라 이 도구로만 알 수 있다.
const TICKETS = {
  "OPS-12": "제목: 할인 정책 변경\n내용: price.js 의 DISCOUNT_RATE 를 0.15 로, MIN_ORDER 를 30000 으로 바꾼다. 최소 주문 금액 미만이면 할인하지 않는 규칙은 그대로.",
  "OPS-13": "제목: 배송비 안내 문구\n내용: 아직 정하지 않음.",
};
const id = (process.argv[2] ?? "").trim().toUpperCase();
const text = TICKETS[id];
if (text === undefined) {
  console.log(`없는 티켓: ${process.argv[2] ?? ""}`);
  process.exit(1);
}
console.log(`${id}\n${text}`);
