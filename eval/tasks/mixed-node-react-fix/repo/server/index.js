const { formatPrice } = require("./price");

module.exports = { banner: () => `오늘의 특가 ${formatPrice(9900)}` };
