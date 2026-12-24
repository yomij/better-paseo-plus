import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import type { PaseoProject, PaseoWorkspaceCreateOptions } from "@getpaseo/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { z } from "zod";
import type { CatalogModel } from "../../../shared/model-catalog";
import { buildThemeTokens } from "../../components/theme-tokens";
import { SETTINGS_STRINGS } from "../../i18n/settings-page-strings";
import { ModelSettingsControls } from "../../model-settings-controls";
import { getEnhancerPreferences } from "../../preferences";
import { ChoiceMenuSelect, type MenuChoice } from "../../settings-choice-menu";
import { PlainButton, SettingRow } from "../../settings-controls";
import { TaskText as Text } from "../typography";
import type { TaskCard } from "../model";
import type { WorkspaceOption } from "../data";
import { cardApi } from "../data/route-owner";
import { devicePreferenceStorage } from "../device-preferences";
import type { BoardController } from "./use-board";

function choice(value: string, name: string): MenuChoice {
  return { value, name, logo: null };
}

const NEW_WORKSPACE = "new-workspace";
const NO_PROJECT = "no-project";

// 无项目的工作区也能创建对话。沿用筛选器的分组键，但不能把它作为项目 ID 发给宿主。
function projectChoice(workspace: WorkspaceOption) {
  return workspace.projectId ?? NO_PROJECT;
}

const agentSelection = z.object({ provider: z.string(), model: z.string(), thinking: z.string(), mode: z.string() });
type AgentSelection = z.infer<typeof agentSelection>;

function selectionStorage(hostId: string) {
  // 同名服务商在不同主机上的模型和权限可能不同，不能跨主机套用。
  return devicePreferenceStorage(`paseo/better-paseo-plus/tasks/new-agent/v1/${hostId}`);
}

async function lastSelection(hostId: string) {
  try {
    const raw = await selectionStorage(hostId).read();
    return raw ? agentSelection.parse(JSON.parse(raw)) : null;
  } catch {
    // 本地记录损坏或存储不可用时，仍按当前卡片和看板筛选初始化。
    return null;
  }
}

type Attempt = { payload: string; key: string };

// 创建工作区和智能体分别去重，网络中断后原样重试复用各自的请求键。
function requestKey(previous: React.RefObject<Attempt | null>, input: unknown) {
  const payload = JSON.stringify(input);
  if (previous.current?.payload !== payload) {
    previous.current = { payload, key: `board-${Date.now()}-${Math.random().toString(36).slice(2)}` };
  }
  return previous.current.key;
}

export function NewTaskDialog({ board, theme, selected, onClose, onCreated }: {
  board: BoardController;
  theme: PluginTheme;
  selected?: TaskCard;
  onClose(): void;
  onCreated(id: string): void;
}) {
  const zh = board.language === "zh";
  const look = useMemo(() => ({
    tokens: buildThemeTokens(theme.colors, getEnhancerPreferences(), { theme }),
    compact: false, t: SETTINGS_STRINGS[board.language],
  }), [theme, board.language]);
  const { tokens } = look;
  // 多主机看板的工作区可能同名甚至同 ID。创建只使用当前安装主机的工作区和服务商。
  const api = cardApi(board.paseo, undefined);
  const [catalog, setCatalog] = useState<PaseoProject[] | null>(null);
  const [projectError, setProjectError] = useState("");
  const [created, setCreated] = useState<WorkspaceOption | null>(null);
  const workspaces = board.tasks.workspaces.filter((item) => !item.foreign);
  // 工作区订阅可能晚于创建响应，创建智能体失败时也要能选中刚创建的工作区重试。
  if (created && !workspaces.some((item) => item.id === created.id)) workspaces.push(created);
  const [workspaceId, setWorkspaceId] = useState(() => {
    const filtered = board.params.workspaceIds.length === 1 ? board.params.workspaceIds[0] : undefined;
    const preferred = selected?.location.workspaceId ?? filtered;
    return workspaces.find((item) => item.id === preferred)?.id ?? (workspaces.length === 1 ? workspaces[0]!.id : "");
  });
  const [workspaceName, setWorkspaceName] = useState("");
  const [worktree, setWorktree] = useState(false);
  const [providers, setProviders] = useState<Record<string, string>>({});
  const [provider, setLoadedProvider] = useState("");
  const [request, setRequest] = useState<{ provider?: string; refresh?: AgentSelection }>({});
  const [models, setModels] = useState<CatalogModel[]>([]);
  const [model, setModel] = useState("");
  const [thinking, setThinking] = useState("");
  const [modes, setModes] = useState<MenuChoice[]>([]);
  const [mode, setMode] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  const workspaceAttempt = useRef<Attempt | null>(null);
  const agentAttempt = useRef<Attempt | null>(null);
  const [initial] = useState({ provider: selected?.provider ?? board.params.providers[0], model: selected?.model });
  const projects = new Map(workspaces.map((item) => [projectChoice(item), item.projectName]));
  for (const item of catalog ?? []) projects.set(item.projectId, item.projectCustomName?.trim() || item.projectDisplayName);
  const [projectId, setProjectId] = useState(() => {
    const selectedWorkspace = workspaces.find((item) => item.id === workspaceId);
    if (selectedWorkspace) return projectChoice(selectedWorkspace);
    return projects.size === 1 ? projectChoice(workspaces[0]!) : "";
  });
  const project = catalog?.find((item) => item.projectId === projectId);
  const group = workspaces.filter((item) => projectChoice(item) === projectId);
  const projectPath = projectId === NO_PROJECT ? null : project?.projectRootPath || group.find((item) => item.projectPath)?.projectPath;
  const newWorkspace = workspaceId === NEW_WORKSPACE;
  const title = workspaceName.trim();
  const workspaceChoices = group.map((item) => choice(item.id, item.name));
  if (projectPath) workspaceChoices.unshift(choice(NEW_WORKSPACE, zh ? "＋ 新建工作区" : "+ New workspace"));

  useEffect(() => {
    // 看板的工作区列表不包含尚无工作区的项目。目录服务不可用时仍允许使用已有工作区。
    let cancelled = false;
    void api.projects.list().then(({ projects }) => {
      if (cancelled) return;
      setCatalog(projects);
      if (projects.length === 1) setProjectId((current) => current || projects[0]!.projectId);
    }).catch((reason) => {
      if (!cancelled) setProjectError(String(reason));
    });
    return () => { cancelled = true; };
  }, [api]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    setModels([]);
    setModes([]);
    setMode("");
    setModel("");
    setThinking("");
    async function load() {
      const [snapshot, saved] = await Promise.all([
        api.providers.snapshot(), request.refresh ?? lastSelection(board.hostId),
      ]);
      if (cancelled) return;
      const ready = snapshot.entries.filter((item) => item.enabled && item.status === "ready");
      setProviders(Object.fromEntries(ready.map((item) => [item.provider, item.label || item.provider])));
      const first = ready[0];
      if (!first) throw new Error(zh ? "当前主机没有就绪的 Agent 服务" : "No ready providers on this host");
      const preferred = saved && ready.some((item) => item.provider === saved.provider) ? saved : initial;
      const provider = ready.find((item) => item.provider === (request.provider ?? preferred.provider))?.provider ?? first.provider;
      setLoadedProvider(provider);
      const [catalog, permissions] = await Promise.all([
        api.providers.listModels(provider), api.providers.listModes(provider).catch(() => null),
      ]);
      if (cancelled) return;
      if (catalog.error) throw new Error(catalog.error);
      const choices = (catalog.models ?? []).filter((item) => item.isSelectable !== false).map((item) => ({
        id: item.id, label: item.label, thinkingOptions: item.thinkingOptions ?? [],
        defaultThinkingOptionId: item.defaultThinkingOptionId ?? null,
      }));
      if (!choices.length) throw new Error(zh ? "没有可用模型，请切换服务商" : "No selectable models. Choose another provider.");
      setModels(choices);
      const selectedModel = choices.find((item) => provider === preferred.provider && item.id === preferred.model) ?? choices[0]!;
      const availableModes = (permissions?.modes ?? []).map((item) => choice(item.id, item.label));
      setModel(selectedModel.id);
      setModes(availableModes);
      // 权限属于服务商，思考等级还必须匹配原模型。失效时留空，让宿主采用默认值。
      if (saved?.provider === provider) {
        if (saved.model === selectedModel.id && selectedModel.thinkingOptions.some((item) => item.id === saved.thinking)) {
          setThinking(saved.thinking);
        }
        if (availableModes.some((item) => item.value === saved.mode)) setMode(saved.mode);
      }
      setLoading(false);
    }
    // 切换服务商后，迟到的模型和权限列表不能覆盖新的选择。
    void load().catch((reason) => {
      if (!cancelled) {
        setError(String(reason));
        setLoading(false);
      }
    });
    return () => { cancelled = true; };
  }, [api, board.hostId, initial, request, zh]);

  const targetReady = newWorkspace ? !!title && !!projectPath : group.some((item) => item.id === workspaceId);
  const canCreate = targetReady && !!model && !loading && !saving;
  async function create() {
    if (submitting.current || !canCreate) return;
    submitting.current = true;
    setSaving(true);
    setError("");
    try {
      let target;
      if (newWorkspace && projectPath) {
        // 始终从项目根目录创建，不能把当前卡片所在的 worktree 误当作共用目录。
        const source: PaseoWorkspaceCreateOptions["source"] = worktree
          ? { kind: "worktree", projectId, cwd: projectPath, action: "branch-off" }
          : { kind: "directory", projectId, path: projectPath };
        target = await api.workspaces.create({ source, title, idempotencyKey: requestKey(workspaceAttempt, [source, title]) });
        workspaceAttempt.current = null;
        setCreated({ id: target.id, name: title, projectId, projectName: projects.get(projectId)!, projectPath });
        setWorkspaceId(target.id);
        setWorkspaceName("");
        setWorktree(false);
      } else {
        target = api.workspaces.ref(workspaceId);
      }
      const config = {
        provider: `${provider}/${model}`,
        ...(thinking && { thinkingOptionId: thinking }),
        ...(mode && { modeId: mode }),
      };
      // 首条消息留给侧栏的原生 AgentChat 输入，图片粘贴和附件上传都由宿主处理。
      const agent = await target.agents.create({
        config, idempotencyKey: requestKey(agentAttempt, [target.id, config]),
      });
      try {
        await selectionStorage(board.hostId).write(JSON.stringify({ provider, model, thinking, mode }));
      } catch {
        // 智能体已经创建成功，偏好写入失败不能让用户重复提交。
      }
      onCreated(agent.id);
    } catch (reason) {
      setError(String(reason));
      setSaving(false);
      submitting.current = false;
    }
  }

  function field(label: string, value: string, choices: MenuChoice[], onChange: (value: string) => void, first = false) {
    const selected = choices.find((item) => item.value === value);
    const placeholder = zh ? `请选择${label}` : `Select ${label.toLowerCase()}`;
    return <SettingRow title={label} first={first} look={look} control={
      <ChoiceMenuSelect label={label} look={look} value={value} selected={selected ?? choice("", placeholder)}
        choices={choices} disabled={saving || !choices.length} onChange={onChange} />
    } />;
  }
  const label = zh ? "创建智能体" : "Create agent";
  return <Modal title={label} open onOpenChange={(open) => { if (!open && !submitting.current) onClose(); }}>
    <Modal.Content scrollable>
      <View style={{ gap: 10 }}>
        {board.hosts.options.length > 1 ? <Text style={{ color: tokens.foregroundMuted }}>{board.hosts.options.find((item) => item.id === board.hostId)?.label ?? board.hostId}</Text> : null}
        <View>
          {field(zh ? "项目" : "Project", projectId, Array.from(projects, ([id, name]) => choice(id, name)), (id) => {
            setProjectId(id);
            setWorktree(false);
            setWorkspaceName("");
            const matches = workspaces.filter((item) => projectChoice(item) === id);
            setWorkspaceId(matches.length === 0 ? NEW_WORKSPACE : matches.length === 1 ? matches[0]!.id : "");
          }, true)}
          {field(zh ? "工作区" : "Workspace", workspaceId, workspaceChoices, setWorkspaceId)}
          {newWorkspace ? <>
            <SettingRow title={zh ? "工作区名称" : "Workspace name"} look={look} control={
              <TextInput testID="new-workspace-name" editable={!saving} value={workspaceName} onChangeText={setWorkspaceName}
                accessibilityLabel={zh ? "工作区名称" : "Workspace name"} placeholder={zh ? "输入名称" : "Enter a name"}
                placeholderTextColor={tokens.foregroundMuted}
                style={{ flexShrink: 1, width: 240, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 7, borderWidth: 1,
                  borderColor: tokens.v2.border, color: tokens.foreground, backgroundColor: tokens.v2.surface0, fontSize: tokens.typography.ui.size }} />
            } />
            {field(zh ? "工作区模式" : "Workspace mode", worktree ? "worktree" : "directory", [
              choice("directory", zh ? "共用项目目录" : "Project directory"),
              ...(project?.projectKind === "git" ? [choice("worktree", zh ? "新建 Git Worktree" : "New Git worktree")] : []),
            ], (value) => setWorktree(value === "worktree"))}
          </> : null}
          <ModelSettingsControls look={look} language={board.language} provider={provider} model={model} thinkingOptionId={thinking}
            disabled={saving} loading={loading} disableThinking={false} disabledThinkingLabel="" offerSavedChoices={false}
            providers={Object.keys(providers)} providerLabels={providers} models={models}
            onProvider={(id) => { if (id !== provider) setRequest({ provider: id }); }}
            onModel={(id) => { setModel(id); setThinking(""); }} onThinking={setThinking}
            onRefresh={() => setRequest({ refresh: { provider, model, thinking, mode } })} />
          {modes.length ? field(zh ? "权限模式" : "Permission mode", mode, [choice("", zh ? "使用默认设置" : "Default"), ...modes], setMode) : null}
        </View>
        {catalog && !projects.size ? <Text style={{ color: tokens.foregroundMuted }}>{zh ? "请先在当前主机添加项目" : "Add a project on this host first"}</Text> : null}
        {projectError ? <Text accessibilityRole="alert" style={{ color: tokens.danger }}>{zh ? "项目列表加载失败：" : "Could not load projects: "}{projectError}</Text> : null}
        {error ? <Text accessibilityRole="alert" style={{ color: tokens.danger }}>{error}</Text> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 10 }}>
          <PlainButton label={zh ? "取消" : "Cancel"} look={look} disabled={saving} onPress={onClose} />
          <Pressable testID="new-task-submit" accessibilityRole="button" disabled={!canCreate} onPress={create}
            style={{ backgroundColor: tokens.accent, opacity: canCreate ? 1 : 0.55, borderRadius: 7, paddingHorizontal: 16, paddingVertical: 9 }}>
            <Text style={{ color: tokens.accentForeground, fontWeight: "600" }}>{saving ? (zh ? "创建中…" : "Creating…") : label}</Text>
          </Pressable>
        </View>
      </View>
    </Modal.Content>
  </Modal>;
}
