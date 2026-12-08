// 화면에 보이는 할인 문구(계산은 api 가 한다)
function discountLabel(rate) {
  return `${Math.round(rate * 100)}% 할인`;
}

module.exports = { discountLabel };
