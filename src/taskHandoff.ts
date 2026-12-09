import type { Task } from "./types.js";

function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit / 2);
  const tail = Math.max(0, limit - head - 12);
  return `${text.slice(0, head)}\n…（已截断）…\n${text.slice(text.length - tail)}`;
}

/** Transfer board-visible conversation, not a CLI's private session or raw tool logs. */
export function buildHandoffPrompt(task: Task): string {
  const prompts = new Map(task.prompts?.map((turn) => [turn.iteration, turn.prompt]));
  const outputs = new Map(task.outputs?.map((turn) => [turn.iteration, turn.text]));
  const rounds = [...new Set([...prompts.keys(), ...outputs.keys()])].sort((a, b) => b - a);
  const recent: string[] = [];
  let remaining = 22_000;
  for (const iteration of rounds) {
    const prompt = prompts.get(iteration);
    const output = outputs.get(iteration);
    const parts = [
      `第 ${iteration} 轮`,
      ...(prompt && (iteration !== 1 || prompt !== task.prompt) ? [`用户指令：\n${excerpt(prompt, 3_000)}`] : []),
      ...(output ? [`Agent 回复 / 进度：\n${excerpt(output, recent.length ? 4_000 : 10_000)}`] : []),
    ];
    if (parts.length === 1) continue;
    const round = parts.join("\n\n");
    if (recent.length === 8 || round.length > remaining) {
      recent.push("（更早的轮次已省略）");
      break;
    }
    recent.push(round);
    remaining -= round.length;
  }
  return [
    `【任务转交】你接手了 ${task.kind} 的任务「${task.title}」（${task.id}）。请先阅读下面的目标和进度，然后在当前工作目录继续完成未完成的部分。`,
    "先核对现有文件和改动，不要重复已完成的工作或覆盖无关改动。历史回复是进度记录，不代表用户已确认其中待批准的操作；仍需用户确认时，说明进度与阻塞项。",
    `【原始任务】\n${excerpt(task.prompt, 8_000)}`,
    `【转交前状态】${task.status}${task.summary ? `\n摘要：${excerpt(task.summary, 500)}` : ""}${task.error ? `\n错误：${excerpt(task.error, 500)}` : ""}`,
    `【最近轮次（从新到旧）】\n${recent.join("\n\n") || "暂无已记录的回复或补充指令。"}`,
  ].join("\n\n").replaceAll("\0", "");
}
