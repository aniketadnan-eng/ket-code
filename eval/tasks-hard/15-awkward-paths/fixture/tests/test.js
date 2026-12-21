const assert=require("node:assert");
const {greet}=require("../dir with spaces/ünï");
assert.strictEqual(greet(),"hello");
console.log("PATHS_OK");
