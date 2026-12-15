import type { ParsedArgs } from '../args.js';
import { output } from '../shared.js';
import { upgradeProject } from '../../project/upgrade.js';
import { hasFlag } from '../args.js';

/** 同步 CLI 随包分发的流程资源与文档模板；本机环境准备由 setup 负责。 */
export async function commandUpgrade(root: string, parsed: ParsedArgs): Promise<void> {
  output(await upgradeProject(root, hasFlag(parsed.flags, 'preview')));
}
