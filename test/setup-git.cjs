// Test setup: make sure child processes (git, node) resolve to binaries that can run.
// On this machine Node's PATH can lead with a Hermes agent-payload git inside a
// WindowsApps package folder that Windows blocks (EACCES on spawn). Prepend the
// system Git for Windows bin so tests exercise a real, working git.
const { execFileSync } = require("node:child_process");
const { existsSync } = require("node:fs");

const candidates = [
  "C:/Program Files/Git/cmd/git.exe",
  "C:/Program Files/Git/mingw64/bin/git.exe",
  "C:/Program Files/Git/bin/git.exe",
];

function findWorkingGit() {
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      execFileSync(p, ["--version"], { stdio: "ignore" });
      return p;
    } catch { /* try next */ }
  }
  return null;
}

const git = findWorkingGit();
if (git) {
  const dir = git.replace(/[\\/][^\\/]*$/, "");
  const path = process.env.PATH ?? process.env.Path ?? "";
  if (!path.split(";").some((p) => p.toLowerCase().includes(dir.toLowerCase()))) {
    process.env.PATH = `${dir};${path}`;
  }
}
