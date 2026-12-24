import { readFile } from "node:fs/promises";
import path from "node:path";

export interface CpuProfileCallFrame {
  functionName?: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
}

export interface CpuProfileNode {
  id: number;
  callFrame?: CpuProfileCallFrame;
  hitCount?: number;
}

export interface RawCpuProfile {
  nodes: CpuProfileNode[];
  startTime?: number;
  endTime?: number;
  samples?: number[];
  timeDeltas?: number[];
}

export interface HotFunction {
  functionName: string;
  location: string;
  selfTimeMs: number;
  selfTimePercent: number;
  hitCount: number;
}

export interface DistilledCpuProfile {
  totalDurationMs: number;
  totalSamples: number;
  uniqueNodes: number;
  topFunctions: HotFunction[];
}

const IGNORED_NAMES = new Set(["(root)", "(program)", "(idle)", "(garbage collector)"]);

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function formatLocation(frame?: CpuProfileCallFrame): string {
  if (!frame?.url) return "(native/unknown)";
  const base = frame.url.split(/[\\/]/).pop() ?? frame.url;
  const line = typeof frame.lineNumber === "number" ? frame.lineNumber + 1 : 0;
  return line > 0 ? `${base}:${line}` : base;
}

export function distillCpuProfileData(
  profile: RawCpuProfile,
  topN = 10,
  includeInternal = false,
): DistilledCpuProfile {
  const nodeMap = new Map<number, CpuProfileNode>();
  for (const node of profile.nodes) {
    nodeMap.set(node.id, node);
  }

  const samples = profile.samples ?? [];
  const timeDeltas = profile.timeDeltas ?? [];
  const selfTimeUs = new Map<number, number>();
  const hitsByNode = new Map<number, number>();

  let totalTimeUs = 0;
  if (samples.length > 0 && timeDeltas.length === samples.length) {
    for (let i = 0; i < samples.length; i++) {
      const sampleId = samples[i];
      const deltaUs = Math.max(0, timeDeltas[i] ?? 0);
      if (sampleId === undefined) continue;
      totalTimeUs += deltaUs;
      selfTimeUs.set(sampleId, (selfTimeUs.get(sampleId) ?? 0) + deltaUs);
      hitsByNode.set(sampleId, (hitsByNode.get(sampleId) ?? 0) + 1);
    }
  } else {
    for (const node of profile.nodes) {
      const hits = node.hitCount ?? 0;
      if (hits > 0) {
        hitsByNode.set(node.id, hits);
        selfTimeUs.set(node.id, hits * 1000);
        totalTimeUs += hits * 1000;
      }
    }
    if (
      typeof profile.startTime === "number" &&
      typeof profile.endTime === "number" &&
      profile.endTime > profile.startTime
    ) {
      totalTimeUs = profile.endTime - profile.startTime;
    }
  }

  const aggregated = new Map<
    string,
    { functionName: string; location: string; selfUs: number; hits: number }
  >();

  for (const [nodeId, us] of selfTimeUs.entries()) {
    const node = nodeMap.get(nodeId);
    const rawName = node?.callFrame?.functionName?.trim() || "(anonymous)";
    if (!includeInternal && IGNORED_NAMES.has(rawName)) {
      continue;
    }

    const location = formatLocation(node?.callFrame);
    const key = `${rawName}@@${location}`;
    const existing = aggregated.get(key);
    const hits = hitsByNode.get(nodeId) ?? 0;

    if (existing) {
      existing.selfUs += us;
      existing.hits += hits;
    } else {
      aggregated.set(key, {
        functionName: rawName,
        location,
        selfUs: us,
        hits,
      });
    }
  }

  const denominator = totalTimeUs > 0 ? totalTimeUs : 1;
  const topFunctions: HotFunction[] = [...aggregated.values()]
    .sort((a, b) => b.selfUs - a.selfUs)
    .slice(0, topN)
    .map((item) => ({
      functionName: item.functionName,
      location: item.location,
      selfTimeMs: round2(item.selfUs / 1000),
      selfTimePercent: round2((item.selfUs / denominator) * 100),
      hitCount: item.hits,
    }));

  return {
    totalDurationMs: round2(totalTimeUs / 1000),
    totalSamples:
      samples.length > 0
        ? samples.length
        : profile.nodes.reduce((sum, n) => sum + (n.hitCount ?? 0), 0),
    uniqueNodes: profile.nodes.length,
    topFunctions,
  };
}

export async function distillCpuProfileFile(
  filePath: string,
  topN = 10,
  includeInternal = false,
): Promise<DistilledCpuProfile & { file: string }> {
  const resolved = path.resolve(filePath);
  const rawText = await readFile(resolved, "utf8");
  const parsed = JSON.parse(rawText) as RawCpuProfile;
  if (!parsed || !Array.isArray(parsed.nodes)) {
    throw new Error("Invalid .cpuprofile format: missing nodes array.");
  }

  return {
    file: path.basename(resolved),
    ...distillCpuProfileData(parsed, topN, includeInternal),
  };
}
