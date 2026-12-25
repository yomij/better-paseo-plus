import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { subscribeHostLanguage } from "../i18n/host-language";
import { resolveLanguage } from "../i18n/settings-strings";
import { getEnhancerPreferences, subscribeEnhancerPreferences } from "../preferences";
import { deleteChatStrings } from "./delete-chat-strings";
import { deleteChatRpcFromClient, parseDeleteSlashArgs, runDeleteChatFlow } from "./delete-chat-flow";
import { getPlusChatToast } from "./delete-chat-sync";

const DELETE_CHAT_KEYWORDS = [
  "delete",
  "remove",
  "chat",
  "conversation",
  "agent",
  "删除",
  "删除对话",
  "会话",
] as const;

type DeleteEntryClient = Pick<PluginClientContext, "addCommandCenterItem" | "addSlashCommand" | "rpc">;

function currentLanguage() {
  return resolveLanguage(getEnhancerPreferences().language);
}

/**
 * 从 Paseo 普通对话页的任意入口（工作过程菜单、命令面板、斜杠命令）触发删除当前对话。
 */
export function triggerDeleteChatFromPage(
  client: Pick<PluginClientContext, "rpc">,
  input: {
    agentId: string;
    title?: string | null;
    preferredScope?: "self" | "tree" | "ask";
    theme?: PluginTheme;
  },
): Promise<boolean> {
  return runDeleteChatFlow({
    agentId: input.agentId,
    fallbackTitle: input.title,
    preferredScope: input.preferredScope ?? "ask",
    language: currentLanguage(),
    rpc: deleteChatRpcFromClient(client.rpc as never),
    theme: input.theme,
  });
}

/**
 * 为 Paseo 普通对话页注册跨平台「删除对话」入口：
 * 1. 命令面板项（`context: "agent"`，Cmd/Ctrl+K 可搜「删除对话 / Delete chat」）；
 * 2. 斜杠命令 `/bp-delete [self | tree]`（`context: "agent"`）。
 *
 * 标题与提示随偏好设置及宿主语言自动重新注册更新。返回清理函数。
 */
export function installDeleteChatEntry(client: DeleteEntryClient): () => void {
  let live = true;
  let language = currentLanguage();

  const register = (lang: ReturnType<typeof currentLanguage>) => {
    const strings = deleteChatStrings(lang);
    const removeCommand = client.addCommandCenterItem({
      id: "plus-delete-chat",
      title: strings.commandTitle,
      icon: "Trash2",
      context: "agent",
      keywords: [...DELETE_CHAT_KEYWORDS],
      onSelect({ agent, rpc }) {
        void runDeleteChatFlow({
          agentId: agent.id,
          fallbackTitle: agent.title,
          preferredScope: "ask",
          language: currentLanguage(),
          rpc: deleteChatRpcFromClient(rpc as never),
        });
      },
    });
    const removeSlash = client.addSlashCommand({
      name: "bp-delete",
      description: strings.slashDescription,
      argumentHint: strings.slashArgumentHint,
      context: "agent",
      onSubmit({ agent, args, rpc }) {
        const langNow = currentLanguage();
        const scope = parseDeleteSlashArgs(args);
        if (!scope) {
          const text = deleteChatStrings(langNow).slashInvalidUsage;
          getPlusChatToast()?.error(text);
          return;
        }
        void runDeleteChatFlow({
          agentId: agent.id,
          fallbackTitle: agent.title,
          preferredScope: scope,
          language: langNow,
          rpc: deleteChatRpcFromClient(rpc as never),
        });
      },
    });
    return () => {
      void removeSlash();
      void removeCommand();
    };
  };

  let cleanup = register(language);
  const relabel = () => {
    if (!live) return;
    const next = currentLanguage();
    if (next === language) return;
    language = next;
    cleanup();
    cleanup = register(next);
  };

  const unsubscribePreferences = subscribeEnhancerPreferences(relabel);
  const unsubscribeHostLanguage = subscribeHostLanguage(relabel);

  return () => {
    live = false;
    unsubscribePreferences();
    unsubscribeHostLanguage();
    cleanup();
  };
}
