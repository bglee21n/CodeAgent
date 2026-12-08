const assert = require("node:assert");
const { formatDate } = require("./date");

assert.strictEqual(formatDate(new Date(2026, 0, 5)), "2026-01-05");
assert.strictEqual(formatDate(new Date(2026, 11, 31)), "2026-12-31");
assert.strictEqual(formatDate(new Date(1999, 8, 9)), "1999-09-09");
console.log("ok");
