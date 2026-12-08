const assert = require("node:assert");
const { formatPrice } = require("./price");
assert.strictEqual(formatPrice(9900), "9900원");
console.log("ok");
