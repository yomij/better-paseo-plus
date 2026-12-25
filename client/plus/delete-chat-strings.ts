import type { SettingsLanguage } from "../i18n/settings-strings";

export interface DeleteChatStrings {
  menuLabel: string;
  deleteOnlyThis: string;
  deleteWithChildren: string;
  runningChildrenHint: string;
  commandTitle: string;
  slashDescription: string;
  slashArgumentHint: string;
  slashInvalidUsage: string;
  untitled: string;
  cancel: string;
  confirmDeleteTitle: string;
  confirmDeleteButton: string;
  confirmDeleteSimpleMessage: (title: string) => string;
  confirmDeleteOnlyTitle: string;
  confirmDeleteOnlyButton: string;
  confirmDeleteOnlyMessage: (title: string, subtaskCount: number, runningSubtaskCount: number) => string;
  confirmDeleteTreeTitle: string;
  confirmDeleteTreeButton: string;
  confirmDeleteTreeMessage: (title: string, subtaskCount: number) => string;
  chooseScopeTitle: string;
  chooseScopeMessage: (title: string, subtaskCount: number) => string;
  chooseOnlyButton: string;
  chooseTreeButton: (subtaskCount: number) => string;
  blockedRunning: string;
  blockedRunningSubtasks: (runningSubtaskCount: number) => string;
  blockedNotFound: string;
  blockedBackground: string;
  blockedUnsupported: string;
  deleteFailed: (detail: string) => string;
  deletePartialFailed: (deletedCount: number, detachedCount: number, detail: string) => string;
  deletedSuccess: (title: string) => string;
  deletedSelfDetachedSuccess: (title: string, detachedCount: number) => string;
  deletedTreeSuccess: (title: string, subtaskCount: number) => string;
}

const EN: DeleteChatStrings = {
  menuLabel: "Delete chat",
  deleteOnlyThis: "Delete only this chat",
  deleteWithChildren: "Delete with subtasks",
  runningChildrenHint: "Stop running subtasks first",
  commandTitle: "Delete chat",
  slashDescription: "Permanently delete the current chat (non-running chats only)",
  slashArgumentHint: "[self | tree]",
  slashInvalidUsage: "Usage: /bp-delete [self | tree]",
  untitled: "Untitled",
  cancel: "Cancel",
  confirmDeleteTitle: "Delete chat?",
  confirmDeleteButton: "Delete permanently",
  confirmDeleteSimpleMessage: (title) =>
    `Permanently delete “${title}”? This cannot be undone. The workspace and its files will be kept.`,
  confirmDeleteOnlyTitle: "Delete only this chat?",
  confirmDeleteOnlyButton: "Delete only this",
  confirmDeleteOnlyMessage: (title, subtaskCount, runningSubtaskCount) =>
    runningSubtaskCount > 0
      ? `Permanently delete “${title}”? This cannot be undone. The workspace and its files will be kept. ${runningSubtaskCount} of ${subtaskCount} subtask(s) are still running, so all subtasks will be detached and kept independent.`
      : `Permanently delete “${title}”? This cannot be undone. The workspace and its files will be kept, and ${subtaskCount} subtask(s) will be detached and kept independent.`,
  confirmDeleteTreeTitle: "Delete chat and subtasks?",
  confirmDeleteTreeButton: "Delete all permanently",
  confirmDeleteTreeMessage: (title, subtaskCount) =>
    `Permanently delete “${title}” and its ${subtaskCount} subtask(s)? This cannot be undone. The workspace and its files will be kept.`,
  chooseScopeTitle: "Delete chat with subtasks?",
  chooseScopeMessage: (title, subtaskCount) =>
    `“${title}” has ${subtaskCount} subtask(s). Permanent deletion cannot be undone; the workspace and its files will be kept.`,
  chooseOnlyButton: "Delete only this chat",
  chooseTreeButton: (subtaskCount) => `Delete with subtasks (${subtaskCount})`,
  blockedRunning: "This chat is currently running. Stop it before deleting.",
  blockedRunningSubtasks: (count) =>
    `${count} subtask(s) are still running. Stop them first, or choose “Delete only this chat”.`,
  blockedNotFound: "This chat was not found; it may already be deleted.",
  blockedBackground: "Background helper sessions cannot be deleted manually.",
  blockedUnsupported: "This Paseo host does not support deleting chats.",
  deleteFailed: (detail) => `Could not delete chat: ${detail}`,
  deletePartialFailed: (deletedCount, detachedCount, detail) => {
    const parts: string[] = [];
    if (deletedCount > 0) parts.push(`deleted ${deletedCount}`);
    if (detachedCount > 0) parts.push(`detached ${detachedCount}`);
    return `Delete incomplete (${parts.join(", ")}): ${detail}`;
  },
  deletedSuccess: (title) => `Deleted “${title}”`,
  deletedSelfDetachedSuccess: (title, detachedCount) =>
    `Deleted “${title}”; kept ${detachedCount} subtask(s) independent`,
  deletedTreeSuccess: (title, subtaskCount) =>
    `Deleted “${title}” and ${subtaskCount} subtask(s)`,
};

const ZH: DeleteChatStrings = {
  menuLabel: "删除对话",
  deleteOnlyThis: "仅删除当前对话",
  deleteWithChildren: "同时删除所有子任务",
  runningChildrenHint: "请先停止运行中的子任务",
  commandTitle: "删除对话",
  slashDescription: "永久删除当前对话（仅限未运行对话）",
  slashArgumentHint: "[self | tree]",
  slashInvalidUsage: "用法：/bp-delete [self | tree]",
  untitled: "未命名对话",
  cancel: "取消",
  confirmDeleteTitle: "确定删除对话？",
  confirmDeleteButton: "永久删除",
  confirmDeleteSimpleMessage: (title) =>
    `确定永久删除「${title}」吗？删除后无法恢复，工作区及其文件会保留。`,
  confirmDeleteOnlyTitle: "仅删除当前对话？",
  confirmDeleteOnlyButton: "仅删除当前对话",
  confirmDeleteOnlyMessage: (title, subtaskCount, runningSubtaskCount) =>
    runningSubtaskCount > 0
      ? `确定永久删除「${title}」吗？删除后无法恢复，工作区及其文件会保留。当前仍有 ${runningSubtaskCount}/${subtaskCount} 个子任务在运行，下属子任务会解除关联并独立保留。`
      : `确定永久删除「${title}」吗？删除后无法恢复，工作区及其文件会保留，下属 ${subtaskCount} 个子任务会解除关联并独立保留。`,
  confirmDeleteTreeTitle: "连同子任务一起删除？",
  confirmDeleteTreeButton: "永久删除全部",
  confirmDeleteTreeMessage: (title, subtaskCount) =>
    `确定永久删除「${title}」及其 ${subtaskCount} 个子任务吗？删除后无法恢复，工作区及其文件会保留。`,
  chooseScopeTitle: "选择删除范围",
  chooseScopeMessage: (title, subtaskCount) =>
    `「${title}」下有 ${subtaskCount} 个子任务。永久删除后无法恢复，工作区及其文件会保留。`,
  chooseOnlyButton: "仅删除当前对话",
  chooseTreeButton: (subtaskCount) => `连同子任务一起删除 (${subtaskCount})`,
  blockedRunning: "对话正在运行中，请先停止后再删除。",
  blockedRunningSubtasks: (count) =>
    `仍有 ${count} 个子任务在运行，请先停止子任务，或改为「仅删除当前对话」。`,
  blockedNotFound: "未找到该对话，可能已被删除。",
  blockedBackground: "系统后台辅助会话不支持手动删除。",
  blockedUnsupported: "当前 Paseo 版本不支持删除对话。",
  deleteFailed: (detail) => `删除对话失败：${detail}`,
  deletePartialFailed: (deletedCount, detachedCount, detail) => {
    const parts: string[] = [];
    if (deletedCount > 0) parts.push(`已删除 ${deletedCount} 个`);
    if (detachedCount > 0) parts.push(`已解绑 ${detachedCount} 个子任务`);
    return `删除未完全完成（${parts.join("，")}）：${detail}`;
  },
  deletedSuccess: (title) => `已删除对话「${title}」`,
  deletedSelfDetachedSuccess: (title, detachedCount) =>
    `已删除对话「${title}」，${detachedCount} 个子任务已独立保留`,
  deletedTreeSuccess: (title, subtaskCount) =>
    `已删除对话「${title}」及 ${subtaskCount} 个子任务`,
};

export function deleteChatStrings(language: SettingsLanguage): DeleteChatStrings {
  return language === "zh" ? ZH : EN;
}
