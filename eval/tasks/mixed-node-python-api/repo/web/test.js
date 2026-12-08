const assert = require("node:assert");
const { discountLabel } = require("./price");
assert.strictEqual(discountLabel(0.1), "10% 할인");
console.log("ok");
