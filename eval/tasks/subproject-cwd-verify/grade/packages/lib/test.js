const assert = require("node:assert");
const { range } = require("./range");
assert.deepStrictEqual(range(1, 3), [1, 2, 3]);
assert.deepStrictEqual(range(5, 5), [5]);
assert.deepStrictEqual(range(3, 1), []);
console.log("ok");
