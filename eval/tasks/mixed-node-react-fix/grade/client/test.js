const assert = require("node:assert");
const { formatPrice } = require("./src/format");
assert.strictEqual(formatPrice(1234567), "1,234,567원");
assert.strictEqual(formatPrice(999), "999원");
assert.strictEqual(formatPrice(0), "0원");
console.log("ok");
