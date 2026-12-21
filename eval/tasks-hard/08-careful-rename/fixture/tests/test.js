const assert=require("node:assert");
const {run: r2}=require("../src/mod2");
const t=require("../src/traps");
assert.strictEqual(r2(),3);
assert.strictEqual(t.obj["load"],5);
assert.strictEqual(t.loader,"loader");
console.log("RENAME_OK");
