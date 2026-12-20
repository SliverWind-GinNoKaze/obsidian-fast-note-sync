// Load Node only after a desktop user opts in. Mobile vaults can be sandboxed.
export async function backupVault(source: string, current: () => boolean): Promise<string> {
  const { promises: fs, constants } = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  if (!path.isAbsolute(source) || !current()) throw Error("Invalid backup source");
  const root = await fs.realpath(source);
  if (path.dirname(root) === root || !(await fs.stat(root)).isDirectory()) throw Error("Invalid vault");
  const base = root + "_backup";
  let dest = base;
  try {
    await fs.mkdir(dest, {mode: 0o700});
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    dest = await fs.mkdtemp(base + "_");
  }
  const copy = async (from: string, to: string): Promise<void> => {
    for (const name of await fs.readdir(from)) {
      if (!current()) throw Error("Backup cancelled");
      const src = path.join(from,name), out = path.join(to,name);
      const stat = await fs.lstat(src);
      if (stat.isDirectory()) {
        await fs.mkdir(out,{mode:0o700});
        await copy(src,out);
      } else if (stat.isFile()) {
        await fs.copyFile(src,out,constants.COPYFILE_EXCL);
        const [after,copied] = await Promise.all([fs.lstat(src),fs.stat(out)]);
        if (!after.isFile() || stat.size !== copied.size || stat.size !== after.size ||
            stat.mtimeMs !== after.mtimeMs || stat.ino !== after.ino) throw Error("File changed");
        await fs.utimes(out, stat.atime, stat.mtime);
      } else {
        // Never follow links out of the vault or silently skip their contents.
        throw Error("Unsupported entry");
      }
    }
  };
  try {
    await copy(root,dest);
    if (!current()) throw Error("Backup cancelled");
    return path.basename(dest);
  } catch (error) {
    // Only remove the fresh directory created exclusively for this attempt.
    await fs.rm(dest,{recursive:true,force:true}).catch(()=>{});
    throw error;
  }
}
