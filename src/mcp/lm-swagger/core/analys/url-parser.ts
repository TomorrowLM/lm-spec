/**
 * URL 解析工具
 * 负责解析 Swagger/Knife4j URL，提取 fragment 信息、构造候选 URL、远程获取文档
 */

import { isValidSpec } from "./cache.js";
import {
  SWAGGER_CANDIDATE_PATHS,
  SWAGGER_ENDPOINTS,
  SWAGGER_NETWORK_TIMEOUT_MS,
} from "../config/index.js";
import type { SwaggerFragment } from "../types.js";

// ── 从 URL fragment 中提取分组名/标签/操作标识 ─────────────────────────
// knife4j 的 doc.html 路径形如：#/{group}/{tag}/{operationId}
// 例：#/任务管理/城市管理-检查任务接口/pageUsingPOST_11
//      group  = 任务管理
//      tag    = 城市管理-检查任务接口
//      opId   = pageUsingPOST_11

export function parseFragment(source: string): SwaggerFragment {
  try {
    if (!source.includes("#")) return {};
    const frag = source.split("#")[1] ?? "";
    const parts = frag.split("/").filter(Boolean).map((p) => {
      try { return decodeURIComponent(p); } catch { return p; }
    });
    if (parts.length === 0) return {};
    if (parts.length === 1) {
      // 一段为文档分组，不构成查询选择器
      return { fragmentGroup: parts[0] };
    }
    if (parts.length === 2) {
      // 两段：约定第一段为分组，第二段为操作
      return { fragmentGroup: parts[0], fragmentOperation: parts[1] };
    }
    // 三段及以上：首段=分组，末段=操作，中间合并为 tag
    return {
      fragmentGroup: parts[0],
      fragmentTag: parts.slice(1, -1).join("/"),
      fragmentOperation: parts[parts.length - 1],
    };
  } catch {
    return {};
  }
}

// ── doc.html URL → 候选探测 URL（swagger-resources 优先）────────────────

export function buildCandidateUrls(source: string): { baseUrl: URL; urls: string[] } | null {
  try {
    const inputUrl = new URL(source);
    inputUrl.hash = "";
    const pathname = inputUrl.pathname.replace(/\/+$/, "");
    const isDocHtml = /\/doc\.html$/i.test(pathname) || /\/swagger-ui\.html$/i.test(pathname);
    if (!isDocHtml) return null;

    const basePath = pathname.replace(/\/(doc\.html|swagger-ui\.html)$/i, "/");
    const baseUrl = new URL(inputUrl.toString());
    baseUrl.pathname = basePath;
    baseUrl.search = "";

    // swagger-resources 排首位：knife4j 等框架下响应最快、信息量最大
    const urls = SWAGGER_CANDIDATE_PATHS.map((candidatePath) =>
      new URL(candidatePath, baseUrl).toString()
    );
    return { baseUrl, urls };
  } catch {
    return null;
  }
}

/**
 * 尝试从 URL 获取 JSON 文档
 */
export async function tryFetchJson(
  url: string,
  timeoutMs: number = SWAGGER_NETWORK_TIMEOUT_MS.genericJson,
): Promise<unknown> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, {
      signal: controller.signal,
      headers: { "Accept-Encoding": "gzip, deflate" },
    });
  } finally {
    clearTimeout(timeoutId);
  }
  if (!response.ok) {
    throw new Error(`get_swagger_mcp: 拉取失败 ${response.status} ${response.statusText}`);
  }
  const text = await response.text();
  const trimmed = String(text ?? "").trim();
  if (!trimmed) {
    throw new Error(`get_swagger_mcp: 从 ${url} 获取到空响应`);
  }

  const contentType = String(response.headers.get("content-type") ?? "").toLowerCase();

  // 如果返回的不是 application/json 且内容看起来也不是 JSON，尝试从文本中提取首个 JSON 对象/数组
  if (!contentType.includes("application/json") && !trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    const m = trimmed.match(/({[\s\S]*}\s*)|(\[[\s\S]*][\s\S]*)/);
    if (m && m[0]) {
      try {
        return JSON.parse(m[0]);
      } catch (err) {
        // fallthrough to throw below with preview
        void err;
      }
    }

    throw new Error(
      `get_swagger_mcp: URL 返回非 JSON 内容 (content-type: ${contentType || "unknown"})，URL: ${url}，响应预览: ${trimmed.slice(0,200)}`
    );
  }

  try {
    const json = JSON.parse(trimmed) as unknown;
    return json;
  } catch (err: any) {
    throw new Error(`get_swagger_mcp: JSON 解析失败 ${url}: ${err?.message ?? String(err)}，响应预览: ${trimmed.slice(0,200)}`);
  }
}

// ── 远程获取策略 ─────────────────────────────────────────────────────────

/**
 * 按分组名直接拉取 v3/v2 api-docs?group=xxx
 * 返回第一个有效的文档，否则返回 undefined
 */
export async function fetchDocsByGroup(
  baseUrl: URL,
  fragmentGroup: string,
): Promise<any | undefined> {
  const groupEncoded = encodeURIComponent(fragmentGroup);
  const basePath = baseUrl.pathname;
  const directUrls = [
    new URL(`${basePath}${SWAGGER_ENDPOINTS.openApiV3}?group=${groupEncoded}`, baseUrl.origin).toString(),
    new URL(`${basePath}${SWAGGER_ENDPOINTS.swaggerV2}?group=${groupEncoded}`, baseUrl.origin).toString(),
    new URL(`${SWAGGER_ENDPOINTS.openApiV3}?group=${groupEncoded}`, baseUrl).toString(),
    new URL(`${SWAGGER_ENDPOINTS.swaggerV2}?group=${groupEncoded}`, baseUrl).toString(),
  ];

  const results = await Promise.allSettled(
    directUrls.map((url) => tryFetchJson(url, SWAGGER_NETWORK_TIMEOUT_MS.groupDocument)),
  );

  for (const r of results) {
    if (r.status === "fulfilled" && isValidSpec(r.value)) {
      return r.value;
    }
  }
  return undefined;
}

/**
 * 从 swagger-resources 发现分组并拉取目标文档
 * 返回第一个有效的文档，否则返回 undefined
 */
export async function fetchDocFromSwaggerResources(
  baseUrl: URL,
  fragmentGroup?: string,
  fragmentOperation?: string,
): Promise<any | undefined> {
  const swaggerResourcesUrl = new URL(
    `${baseUrl.pathname}${SWAGGER_ENDPOINTS.resources}`,
    baseUrl.origin,
  ).toString();

  const resources = await tryFetchJson(swaggerResourcesUrl, SWAGGER_NETWORK_TIMEOUT_MS.resources);
  if (!Array.isArray(resources) || resources.length === 0) return undefined;

  const target = findResourceTarget(resources, fragmentGroup, fragmentOperation);
  if (!target?.url) return undefined;

  const resolvedUrl = new URL(
    String(target.url).replace(/^\//, ""),
    baseUrl,
  ).toString();
  const doc = await tryFetchJson(resolvedUrl, SWAGGER_NETWORK_TIMEOUT_MS.resolvedResource);
  return isValidSpec(doc) ? doc : undefined;
}

/**
 * 并行探测候选 URL，返回第一个有效的文档
 */
export async function probeCandidateUrls(
  urls: string[],
  baseUrl: URL,
  fragmentGroup?: string,
  fragmentOperation?: string,
  timeoutMs: number = SWAGGER_NETWORK_TIMEOUT_MS.probe,
): Promise<any | undefined> {
  const results = await Promise.allSettled(
    urls.map((url) => tryFetchJson(url, timeoutMs)),
  );

  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    const doc = r.value;

    if (isValidSpec(doc)) return doc;

    if (Array.isArray(doc)) {
      const target = findResourceTarget(doc, fragmentGroup, fragmentOperation);
      if (!target?.url) continue;
      const resolvedUrl = new URL(
        String(target.url).replace(/^\//, ""),
        baseUrl,
      ).toString();
      try {
        const resolved = await tryFetchJson(resolvedUrl, SWAGGER_NETWORK_TIMEOUT_MS.resolvedResource);
        if (isValidSpec(resolved)) return resolved;
      } catch {
        // continue
      }
    }
  }
  return undefined;
}

// ── 内部工具 ─────────────────────────────────────────────────────────────

function findResourceTarget(
  resources: any[],
  fragmentGroup?: string,
  fragmentOperation?: string,
): any {
  let match: any;
  if (fragmentGroup) {
    const g = fragmentGroup.toLowerCase();
    match = resources.find((item: any) => {
      if (!item) return false;
      const n = String(item.name ?? item.title ?? "").toLowerCase();
      const u = String(item.url ?? "").toLowerCase();
      return n.includes(g) || u.includes(encodeURIComponent(g)) || u.includes(g);
    });
  }
  if (!match && fragmentOperation) {
    const op = fragmentOperation.toLowerCase();
    match = resources.find((item: any) => {
      const n = String(item.name ?? item.title ?? "").toLowerCase();
      const u = String(item.url ?? "").toLowerCase();
      return n.includes(op) || u.includes(encodeURIComponent(op)) || u.includes(op);
    });
  }
  return match ?? resources.find((item: any) => item && typeof item.url === "string");
}
