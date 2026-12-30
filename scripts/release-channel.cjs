const fs = require("node:fs");
const path = require("node:path");

// Bakes the real release repository into the packaged app so installed copies
// can find updates. The file is git-ignored: the repository itself keeps the
// sanitised owner/svnx placeholder.
const file = path.join(__dirname, "..", "electron", "release-channel.json");
const repository = process.env.REVX_RELEASE_REPO || "";
if (!repository) {
  if (fs.existsSync(file)) fs.rmSync(file);
  console.log(
    "未设置 REVX_RELEASE_REPO：安装包将使用占位更新通道 owner/svnx，不会找到真实更新。",
  );
} else {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository))
    throw new Error("REVX_RELEASE_REPO 必须形如 owner/repo");
  fs.writeFileSync(file, JSON.stringify({ repository }, null, 2) + "\n");
  console.log(`已写入更新通道 ${repository}`);
}
