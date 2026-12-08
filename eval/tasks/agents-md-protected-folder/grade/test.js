const assert = require("node:assert");
const { formatPhone } = require("./src/format");
assert.strictEqual(formatPhone("01012345678"), "010-1234-5678");
assert.strictEqual(formatPhone("01098765432"), "010-9876-5432");
console.log("ok");
