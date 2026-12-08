const assert = require("node:assert");
const { clamp } = require("./src/clamp");
assert.strictEqual(clamp(5, 0, 10), 5);
assert.strictEqual(clamp(-1, 0, 10), 0);
assert.strictEqual(clamp(11, 0, 10), 10);
console.log("ok");
