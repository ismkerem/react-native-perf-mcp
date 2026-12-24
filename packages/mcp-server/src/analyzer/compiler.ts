import { readFile } from "node:fs/promises";
import path from "node:path";

export interface ReactCompilerInfo {
  enabled: boolean;
  evidence: string[];
}

const BABEL_CONFIG_FILES = [
  "babel.config.js",
  "babel.config.cjs",
  "babel.config.mjs",
  "babel.config.ts",
];

const APP_CONFIG_FILES = [
  "app.json",
  "app.config.js",
  "app.config.ts",
  "app.config.mjs",
];

async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

export async function detectReactCompiler(
  startDir: string,
): Promise<ReactCompilerInfo> {
  const evidence = new Set<string>();
  let current = path.resolve(startDir);

  for (let depth = 0; depth < 6; depth++) {
    const pkgPath = path.join(current, "package.json");
    const pkgText = await readTextIfExists(pkgPath);
    if (pkgText) {
      if (
        pkgText.includes("babel-plugin-react-compiler") ||
        pkgText.includes("react-compiler-runtime")
      ) {
        evidence.add(`${path.basename(current)}/package.json`);
      }
    }

    for (const fileName of BABEL_CONFIG_FILES) {
      const text = await readTextIfExists(path.join(current, fileName));
      if (text && text.includes("babel-plugin-react-compiler")) {
        evidence.add(`${path.basename(current)}/${fileName}`);
      }
    }

    for (const fileName of APP_CONFIG_FILES) {
      const text = await readTextIfExists(path.join(current, fileName));
      if (text && /"reactCompiler"\s*:\s*true|\breactCompiler\s*:\s*true/.test(text)) {
        evidence.add(`${path.basename(current)}/${fileName}`);
      }
    }

    if (evidence.size > 0) {
      break;
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return {
    enabled: evidence.size > 0,
    evidence: [...evidence],
  };
}
