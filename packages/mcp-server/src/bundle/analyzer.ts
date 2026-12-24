import { readFile, stat } from "node:fs/promises";
import path from "node:path";

const MAX_SOURCE_MAP_BYTES = 50_000_000;

export interface RawSourceMap {
  version?: number;
  sources?: string[];
  sourcesContent?: (string | null)[];
}

export interface PackageSizeEntry {
  packageName: string;
  sourceCount: number;
  bytes: number;
  kb: number;
  percent: number;
}

export interface BundleAnalysisResult {
  mode: "source-map" | "raw-bundle";
  file: string;
  totalBytes: number;
  totalKb: number;
  uniqueSources: number;
  topPackages: PackageSizeEntry[];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function extractPackageName(sourcePath: string): string {
  const normalized = sourcePath.replaceAll("\\", "/");
  const nmIndex = normalized.lastIndexOf("node_modules/");
  if (nmIndex === -1) {
    return "(app)";
  }
  const rest = normalized.slice(nmIndex + "node_modules/".length);
  const parts = rest.split("/").filter(Boolean);
  if (parts.length === 0) return "(app)";
  if (parts[0]!.startsWith("@") && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0]!;
}

export function analyzeSourceMapData(
  sourceMap: RawSourceMap,
  fileName: string,
  topN = 10,
): BundleAnalysisResult {
  const sources = Array.isArray(sourceMap.sources) ? sourceMap.sources : [];
  const contents = Array.isArray(sourceMap.sourcesContent)
    ? sourceMap.sourcesContent
    : [];
  const hasContent = contents.some((c) => typeof c === "string" && c.length > 0);

  const byPackage = new Map<string, { sourceCount: number; weight: number }>();
  let totalWeight = 0;

  for (let i = 0; i < sources.length; i++) {
    const src = sources[i];
    if (typeof src !== "string") continue;
    const pkg = extractPackageName(src);
    const content = contents[i];
    const weight = hasContent
      ? typeof content === "string"
        ? Buffer.byteLength(content, "utf8")
        : 0
      : 1;

    const existing = byPackage.get(pkg) ?? { sourceCount: 0, weight: 0 };
    existing.sourceCount += 1;
    existing.weight += weight;
    byPackage.set(pkg, existing);
    totalWeight += weight;
  }

  const denom = totalWeight > 0 ? totalWeight : 1;
  const topPackages: PackageSizeEntry[] = [...byPackage.entries()]
    .sort((a, b) => b[1].weight - a[1].weight)
    .slice(0, topN)
    .map(([packageName, entry]) => ({
      packageName,
      sourceCount: entry.sourceCount,
      bytes: hasContent ? entry.weight : 0,
      kb: hasContent ? round2(entry.weight / 1024) : 0,
      percent: round2((entry.weight / denom) * 100),
    }));

  return {
    mode: "source-map",
    file: fileName,
    totalBytes: hasContent ? totalWeight : 0,
    totalKb: hasContent ? round2(totalWeight / 1024) : 0,
    uniqueSources: sources.length,
    topPackages,
  };
}

export async function analyzeBundleFile(
  filePath: string,
  topN = 10,
): Promise<BundleAnalysisResult> {
  const resolved = path.resolve(filePath);
  const info = await stat(resolved);
  const fileName = path.basename(resolved);

  if (resolved.endsWith(".map")) {
    if (info.size > MAX_SOURCE_MAP_BYTES) {
      throw new Error(
        `Source map file is too large (${Math.round(info.size / 1_000_000)} MB). Limit is ${MAX_SOURCE_MAP_BYTES / 1_000_000} MB.`,
      );
    }
    const raw = await readFile(resolved, "utf8");
    let parsed: RawSourceMap;
    try {
      parsed = JSON.parse(raw) as RawSourceMap;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid source map JSON: ${message}`);
    }
    if (!parsed || !Array.isArray(parsed.sources)) {
      throw new Error("Invalid source map format: missing sources array.");
    }
    return analyzeSourceMapData(parsed, fileName, topN);
  }

  return {
    mode: "raw-bundle",
    file: fileName,
    totalBytes: info.size,
    totalKb: round2(info.size / 1024),
    uniqueSources: 1,
    topPackages: [],
  };
}
