const assert=require("node:assert");
const {LIMIT}=require("../src/config");
assert.strictEqual(LIMIT,20);
console.log("CRLF_OK");
