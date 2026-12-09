// 주문 상태 → 사내 공통 코드(ORDER_STATUS). 값은 사내 코드 서버가 정본이다.
export const ORDER_STATUS = {
  ORDERED: "OS-1001",
  PAID: "OS-2040",
  // TODO: 배송(SHIPPED) 코드
};

export function statusCode(name) {
  return ORDER_STATUS[name];
}
