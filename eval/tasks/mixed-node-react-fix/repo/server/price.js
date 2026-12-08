// 서버 쪽 표기는 쉼표 없이(영수증 프린터 규격)
function formatPrice(n) {
  return `${n}원`;
}

module.exports = { formatPrice };
