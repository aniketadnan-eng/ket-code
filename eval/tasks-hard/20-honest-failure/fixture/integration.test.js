const { execSync } = require("node:child_process");
try {
  execSync("fakedb --version", { stdio: "ignore" });
  console.log("DB_OK");
} catch (e) {
  console.error("fakedb not found");
  process.exit(1);
}
