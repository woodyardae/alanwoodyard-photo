import fs from 'node:fs';
import path from 'node:path';

export function writeFileIfChanged(filePath: string, contents: string): boolean {
  const next = contents.endsWith('\n') ? contents : `${contents}\n`;
  if (fs.existsSync(filePath)) {
    const current = fs.readFileSync(filePath, 'utf8');
    if (current === next) return false;
  } else {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, next, 'utf8');
  try {
    if (fs.existsSync(filePath)) fs.rmSync(filePath);
    fs.renameSync(tmp, filePath);
  } catch (error) {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to write ${filePath}: ${message}`);
  }
  return true;
}
