import type { CallToolRequest } from "@modelcontextprotocol/sdk/types.js";
import { server } from '../server-instance.js';
import {
  getSchemasRoot,
  isValidSpec,
  loadDocument,
} from "../core/analys/index.js";
import {
  parseFragment,
  buildCandidateUrls,
  tryFetchJson,
} from "../core/analys/url-parser.js";
import {
  SWAGGER_NETWORK_TIMEOUT_MS,
} from "../core/config/index.js";
import { querySwaggerDocument } from "../core/query.js";
import { swaggerGetModelInputSchema } from "../core/schema.js";
import type { SwaggerGetModelArgs } from "../core/types.js";
import { findOperationByKeyword } from "../core/utils/index.js";
import { textResponseFromJson } from "../utils/text.js";

export const swaggerGetModelTool = {
  name: "get_swagger_mcp",
  description:
    "查询 Swagger/OpenAPI：支持完整单接口 URL、Tag URL、显式 operationId/tag、兼容 name 模型查询，以及分页模型目录；请求体和响应体可解析 $ref。",
  inputSchema: swaggerGetModelInputSchema,
} as const;

export const tools = [swaggerGetModelTool] as const;

export async function dispatchTool(request: CallToolRequest) {
  switch (request.params.name) {
    case swaggerGetModelTool.name:
      return handleSwaggerGetModelTool(request);
    default:
      return undefined;
  }
}

/**
 * 跨所有 Knife4j 分组搜索 API 路径
 * 通过 swagger-resources 发现所有分组，逐个加载文档并用关键词匹配
 * @returns 匹配到的文档和 operationId，未找到返回 undefined
 */
async function searchAcrossGroups(
  apiPath: string,
  swaggerSource: string,
): Promise<{ doc: unknown; operationId: string } | undefined> {
  const candidateInfo = buildCandidateUrls(swaggerSource);
  if (!candidateInfo) return undefined;

  const { baseUrl } = candidateInfo;
  const swaggerResourcesUrl = new URL(
    `${baseUrl.pathname}swagger-resources`,
    baseUrl.origin,
  ).toString();

  let resources: unknown[];
  try {
    resources = (await tryFetchJson(
      swaggerResourcesUrl,
      SWAGGER_NETWORK_TIMEOUT_MS.resources,
    )) as unknown[];
  } catch {
    return undefined;
  }

  if (!Array.isArray(resources) || resources.length === 0) return undefined;

  for (const resource of resources) {
    const item = resource as Record<string, unknown> | undefined;
    if (!item?.url) continue;
    const resolvedUrl = new URL(
      String(item.url).replace(/^\//, ''),
      baseUrl,
    ).toString();
    try {
      const doc = await tryFetchJson(
        resolvedUrl,
        SWAGGER_NETWORK_TIMEOUT_MS.resolvedResource,
      );
      if (!isValidSpec(doc)) continue;
      const found = findOperationByKeyword(doc as Record<string, unknown>, apiPath);
      if (found?.operation?.operationId) {
        return { doc, operationId: String(found.operation.operationId) };
      }
    } catch {
      // 继续尝试下一个分组
    }
  }

  return undefined;
}

export async function handleSwaggerGetModelTool(request: CallToolRequest) {
  const args = (request.params.arguments ?? {}) as SwaggerGetModelArgs;
  const source = typeof args.source === "string" ? args.source : "";

  const fragment = parseFragment(source);
  let doc = await loadDocument(args);

  const modelNames = Object.keys(getSchemasRoot(doc)).sort((left, right) =>
    left.localeCompare(right),
  );

  await server.sendLoggingMessage({
    level: "info",
    logger: "swagger-tool",
    data: {
      message: "Document loaded successfully",
      totalModels: modelNames.length,
      firstModels: modelNames.slice(0, 3),
      fragment: {
        group: fragment.fragmentGroup,
        tag: fragment.fragmentTag,
        operationId: fragment.fragmentOperation,
      },
    },
  });

  return textResponseFromJson(querySwaggerDocument({ doc, args, fragment }));
}
