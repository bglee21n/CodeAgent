const assert = require("node:assert");
const { slugify, capitalize } = require("./str");

assert.strictEqual(capitalize("abc"), "Abc");
assert.strictEqual(slugify("Hello World"), "hello-world");
assert.strictEqual(slugify("  Node.js & TypeScript!  "), "node-js-typescript");
assert.strictEqual(slugify("a--b__c"), "a-b-c");
assert.strictEqual(slugify("2026 Plan v2"), "2026-plan-v2");
console.log("ok");
