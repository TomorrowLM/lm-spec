export type ResourceKind = 'skill' | 'mcp';
export type SkillScope = 'project' | 'shared';

export interface SkillHit {
  name: string;
  scope: SkillScope;
  /** SKILL.md 的绝对路径，存在即视为该技能可用。 */
  file: string;
  /** 相对工作区或用户目录的展示路径，便于提示用户。 */
  display: string;
}

export interface McpHit {
  name: string;
  /** 配置文件绝对路径。 */
  file: string;
  display: string;
  /** 宿主标识：codex / vscode / project。 */
  host: string;
}

export interface ResourceProbe {
  skills: { name: string; found: SkillHit[]; missing: boolean }[];
  mcps: { name: string; found: McpHit[]; missing: boolean }[];
  /** 实际检查过的位置，供 doctor 与提示展示，避免用户不知道去哪找。 */
  searched: { kind: ResourceKind; location: string; exists: boolean }[];
}

