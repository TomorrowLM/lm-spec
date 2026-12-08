/**
 * 交互式初始化向导的导航引擎：把提问拆成有序步骤，用游标 + 答案缓存驱动，
 * 支持 back / goto / steps 回退与级联失效。引擎本身不做终端 IO，
 * 具体提问由注入的 WizardIO（文本模式或 TUI 模式）实现，便于单测。
 */

/** 用户在任意提问处发出的导航信号：回上一步、跳到某步、查看进度。 */
export class NavBack extends Error { constructor() { super('nav:back'); } }
export class NavGoto extends Error { constructor(public readonly index: number) { super(`nav:goto:${index}`); } }
export class NavSteps extends Error { constructor() { super('nav:steps'); } }
/** 用户主动取消整个向导（Esc），由 initWizard 捕获后返回 null。 */
export class WizardCancel extends Error { constructor() { super('wizard-cancel'); } }

/** 提问界面契约：文本模式与 TUI 模式各自实现，语义需一致。 */
export interface WizardIO {
  /** 单选：返回选中项的 value。 */
  choose(prompt: string, options: { value: string; label: string }[]): Promise<string>;
  /** 文本输入：返回字符串（含默认值处理）。 */
  input(prompt: string, defaultValue?: string): Promise<string>;
  /** 多选：返回 value 数组。 */
  multi(prompt: string, options: string[], defaults: string[]): Promise<string[]>;
  /** 是/否确认。 */
  confirm(prompt: string): Promise<boolean>;
  /** 输出一行说明，不参与导航。 */
  log(message: string): void;
  /** 进入某步前告知渲染器当前步骤序号、总数与标题，供 TUI 顶部进度显示；文本模式可省略。 */
  beginStep?(index: number, total: number, title: string): void;
}

export interface WizardStep {
  id: string;
  /** 顶部步骤条与进度里显示的短标题。 */
  title: string;
  /** 依当前答案判断本步是否激活；未激活的步骤跳过、不计入进度分母。 */
  active(state: WizardState): boolean;
  /** 提问并把结果并入 state.values；返回本步新增的答案键值，可抛出 Nav* 请求回退。 */
  ask(io: WizardIO, state: WizardState): Promise<Record<string, unknown>>;
  /** 提交型步骤：执行后产生不可回滚的磁盘副作用，置位后禁止回退到它之前。 */
  commit?: boolean;
}

export interface WizardState {
  values: Record<string, unknown>;
  answered: Set<string>;
  committed: boolean;
  /** 供步骤间读取的派生数据（如 flows、recommendedSkills）。 */
  derived: Record<string, unknown>;
}

export function createState(): WizardState {
  return { values: {}, answered: new Set(), committed: false, derived: {} };
}

/** 目标步及其之后的答案全部作废，实现级联失效。 */
function invalidateFrom(steps: WizardStep[], from: number, state: WizardState): void {
  for (let index = from; index < steps.length; index++) {
    state.answered.delete(steps[index].id);
    delete state.values[steps[index].id];
  }
}

/** 从 index 往回找最近一个已激活步骤的下标，没有则返回 -1。 */
function prevActive(steps: WizardStep[], index: number, state: WizardState): number {
  for (let cursor = index - 1; cursor >= 0; cursor--) if (steps[cursor].active(state)) return cursor;
  return -1;
}

/** 渲染步骤进度文本：编号、标题、当前答案状态，供 steps 指令与 TUI 顶部复用。 */
export function renderProgress(steps: WizardStep[], state: WizardState, cursor: number): string[] {
  return steps.map((step, index) => {
    if (!step.active(state)) return `   ${step.title}（跳过）`;
    const mark = index === cursor ? '▶' : state.answered.has(step.id) ? '✔' : '·';
    return `${mark} ${index + 1}. ${step.title}`;
  });
}

/**
 * 运行步骤序列。io 的提问方法可抛 Nav* 触发游标移动；
 * committed 之后拒绝回退到写盘点之前，并提示重新确认。
 */
export async function runSteps(steps: WizardStep[], io: WizardIO, state: WizardState = createState()): Promise<WizardState> {
  let cursor = 0;
  while (cursor < steps.length) {
    const step = steps[cursor];
    if (!step.active(state)) { cursor++; continue; }
    io.beginStep?.(cursor + 1, steps.length, step.title);
    try {
      const result = await step.ask(io, state);
      Object.assign(state.values, result);
      state.answered.add(step.id);
      if (step.commit) state.committed = true;
      cursor++;
    } catch (error) {
      if (error instanceof NavSteps) { for (const line of renderProgress(steps, state, cursor)) io.log(line); continue; }
      if (error instanceof NavBack || error instanceof NavGoto) {
        const target = error instanceof NavBack ? prevActive(steps, cursor, state) : error.index - 1;
        if (target < 0) { io.log('已是第一步，无法继续后退。'); continue; }
        if (state.committed && target < steps.findIndex(item => item.commit)) {
          io.log('资源已写入配置，无法回退到该步骤；继续当前步骤完成，或取消退出（已写入的不会自动回滚）。');
          continue;
        }
        invalidateFrom(steps, target, state);
        cursor = target;
        continue;
      }
      throw error;
    }
  }
  return state;
}
