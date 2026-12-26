const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const rootDir = path.resolve(__dirname, "..");
const outJs = path.join(rootDir, "src", "pb", "v1", "sync.js");
const outDts = path.join(rootDir, "src", "pb", "v1", "sync.d.ts");

function resolveProtoFiles() {
  const cliArg = process.argv[2];
  const candidates = [];
  if (cliArg) {
    candidates.push(path.resolve(process.cwd(), cliArg));
  }
  if (process.env.FAST_NOTE_SYNC_PROTO_DIR) {
    candidates.push(path.resolve(process.env.FAST_NOTE_SYNC_PROTO_DIR));
  }
  if (process.env.FAST_NOTE_SYNC_SERVICE_DIR) {
    candidates.push(path.resolve(process.env.FAST_NOTE_SYNC_SERVICE_DIR, "internal", "proto", "v1"));
  }
  candidates.push(
    path.resolve(rootDir, "..", "fast-note-sync-service", "internal", "proto", "v1"),
    path.resolve(rootDir, "proto", "v1"),
  );

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const stat = fs.statSync(candidate);
    if (stat.isFile()) {
      const dir = path.dirname(candidate);
      const files = [candidate];
      const structureProto = path.join(dir, "structure.proto");
      if (path.basename(candidate) === "sync.proto" && fs.existsSync(structureProto)) {
        files.push(structureProto);
      }
      return files;
    }
    if (stat.isDirectory()) {
      const syncProto = path.join(candidate, "sync.proto");
      if (fs.existsSync(syncProto)) {
        const files = [syncProto];
        const structureProto = path.join(candidate, "structure.proto");
        if (fs.existsSync(structureProto)) {
          files.push(structureProto);
        }
        return files;
      }
    }
  }

  console.error(
    "Unable to locate sync.proto. Clone fast-note-sync-service next to this repo, " +
    "set FAST_NOTE_SYNC_SERVICE_DIR=/path/to/fast-note-sync-service (or FAST_NOTE_SYNC_PROTO_DIR), " +
    "or pass the proto file/directory as an argument: npm run proto -- /path/to/internal/proto/v1",
  );
  process.exit(1);
}

function resolveBin(name) {
  const ext = process.platform === "win32" ? ".cmd" : "";
  const localBin = path.join(rootDir, "node_modules", ".bin", `${name}${ext}`);
  if (fs.existsSync(localBin)) return localBin;
  return `${name}${ext}`;
}

const protoFiles = resolveProtoFiles();
console.log(`Generating protobuf bindings from:\n  ${protoFiles.join("\n  ")}`);

execFileSync(
  resolveBin("pbjs"),
  ["-t", "static-module", "-w", "es6", "-o", outJs, ...protoFiles],
  { cwd: rootDir, stdio: "inherit" },
);
execFileSync(
  resolveBin("pbts"),
  ["-o", outDts, outJs],
  { cwd: rootDir, stdio: "inherit" },
);
execFileSync(
  process.execPath,
  [path.join(__dirname, "fix-proto.cjs")],
  { cwd: rootDir, stdio: "inherit" },
);
