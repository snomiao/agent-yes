// Fails unless every file given is a Mach-O that carries a code signature
// (an LC_CODE_SIGNATURE load command). Runs on the Linux runner that
// cross-compiles the macOS binaries, where Apple's `codesign` does not exist.
//
// Why: the JavaScript launcher (ts/rustBinary.ts hasValidMacSignature) runs
// `codesign --verify` on a downloaded or packaged runner and throws away one
// that fails. zig links arm64 with an ad-hoc signature but x86_64 with none,
// so the Intel binary was discarded on every run and the launcher fell back to
// the TypeScript runtime. A signature that is present but damaged is beyond
// this check; the macOS smoke jobs run the real `codesign --verify`.
//
// Usage: node .github/scripts/macho-signed.mjs <file>...
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const LC_CODE_SIGNATURE = 0x1d;
const MH_MAGIC = 0xfeedface,
  MH_MAGIC_64 = 0xfeedfacf,
  FAT_MAGIC = 0xcafebabe,
  FAT_MAGIC_64 = 0xcafebabf;

/** Has the thin Mach-O starting at `offset` an LC_CODE_SIGNATURE? null: not a Mach-O. */
function thinSigned(buf, offset) {
  if (buf.length < offset + 28) return null;
  const magic = buf.readUInt32LE(offset);
  if (magic !== MH_MAGIC && magic !== MH_MAGIC_64) return null;
  const ncmds = buf.readUInt32LE(offset + 16);
  let at = offset + (magic === MH_MAGIC_64 ? 32 : 28);
  for (let i = 0; i < ncmds; i++) {
    if (buf.length < at + 8) return null;
    const cmd = buf.readUInt32LE(at),
      size = buf.readUInt32LE(at + 4);
    if (cmd === LC_CODE_SIGNATURE) return true;
    if (size < 8) return null;
    at += size;
  }
  return false;
}

/** "signed", "unsigned" or "not a Mach-O"; a universal file is signed only if every slice is. */
export function machoSignature(buf) {
  if (buf.length < 8) return "not a Mach-O";
  const fat = buf.readUInt32BE(0);
  if (fat === FAT_MAGIC || fat === FAT_MAGIC_64) {
    const count = buf.readUInt32BE(4),
      entry = fat === FAT_MAGIC_64 ? 32 : 20;
    if (count === 0) return "not a Mach-O";
    let all = true;
    for (let i = 0; i < count; i++) {
      const at = 8 + i * entry;
      if (buf.length < at + entry) return "not a Mach-O";
      const offset =
        fat === FAT_MAGIC_64 ? Number(buf.readBigUInt64BE(at + 8)) : buf.readUInt32BE(at + 8);
      const signed = thinSigned(buf, offset);
      if (signed === null) return "not a Mach-O";
      all &&= signed;
    }
    return all ? "signed" : "unsigned";
  }
  const signed = thinSigned(buf, 0);
  return signed === null ? "not a Mach-O" : signed ? "signed" : "unsigned";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error("usage: macho-signed.mjs <file>...");
    process.exit(2);
  }
  let ok = true;
  for (const file of files) {
    const verdict = machoSignature(readFileSync(file));
    console.log(`${verdict}: ${file}`);
    if (verdict !== "signed") ok = false;
  }
  if (!ok) {
    console.error(
      "::error::a macOS binary has no code signature; macOS or the launcher rejects it",
    );
    process.exit(1);
  }
}
