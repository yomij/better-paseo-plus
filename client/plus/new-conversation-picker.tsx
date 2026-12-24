import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, View, type TextInput as NativeTextInput, type ViewStyle } from "react-native";
import type { PaseoProject } from "@getpaseo/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { floatEdge } from "../ui/edge";
import { menuChrome } from "../ui/menu/menu-model";
import { DROPDOWN_REVEAL } from "../ui/tokens/motion";
import { useReducedMotion } from "../ui/use-reduced-motion";
import { BrandMark, ProjectIcon, taskTokens } from "../tasks/cards";
import { tipProps } from "../tasks/cards/card-hints";
import { SpinnerRing } from "../tasks/cards/status-icon";
import type { WorkspaceOption } from "../tasks/data";
import { cardApi } from "../tasks/data/route-owner";
import type { TaskCard } from "../tasks/model";
import { HOST_FONT as F, HOST_LINE, TaskText as Text, taskControlHeight, useTasksFontScale } from "../tasks/typography";
import { useRequestProjectIcons } from "../tasks/board/project-icons";
import type { BoardController } from "../tasks/board/use-board";
import {
  bindComposerImageEvents,
  imageAttemptSignature,
  openImageFilePicker,
  readImageFiles,
  type ComposerImageAttachment,
} from "./composer-images";
import { ComposerAutocompleteMenu, useComposerAutocomplete } from "./composer-autocomplete-menu";
import {
  NEW_DIR_WORKSPACE,
  NEW_WORKTREE_WORKSPACE,
  NO_PROJECT_ID,
  buildLocalProjects,
  buildWorkspaceSource,
  collectLocalBoardState,
  loadProviderCatalog,
  loadReadyProviders,
  nextRequestKey,
  pickDefaultModel,
  pickDefaultProvider,
  readSavedSelection,
  sendFollowUpMessage,
  writeSavedSelection,
  type CreationAttempt,
  type ProviderModeOption,
  type ReadyProvider,
  type ReadyProviderModel,
  type RecentConversationEntry,
  type SavedNewConversationSelection,
} from "./new-conversation-logic";
import {
  BannerDismissContext,
  BannerPill,
  ComposerImageStrip,
  ContinuePopover,
  ModelPopover,
  ProjectPopover,
  SimpleOptionPopover,
  WorkspacePopover,
  type ComposerMenu,
} from "./quick-composer-popovers";
import { QuickComposerLabelsPill, useQuickComposerLabels } from "./quick-composer-labels";

export interface NewConversationPickerProps {
  board: BoardController;
  theme: PluginTheme;
  selected?: TaskCard;
  onClose(): void;
  onCreated(agentId: string): void;
  onContinue?(card: TaskCard): void;
}

const entranceStyle = StyleSheet.create({
  card: {
    animationKeyframes: [{
      from: { opacity: DROPDOWN_REVEAL.opacity, transform: "translateY(-8px) scale(0.98)" },
      to: { opacity: 1, transform: "translateY(0px) scale(1)" },
    }],
    animationDuration: `${DROPDOWN_REVEAL.ms}ms`,
    animationTimingFunction: DROPDOWN_REVEAL.cssEase,
    animationFillMode: "both",
  } as ViewStyle,
}).card;

const NOOP_ICON_REQUEST = () => {};

/**
 * 居中悬浮的极简快速对话入口：
 * - 上半区：大圆角输入框 + 图片粘贴/拖拽/选图缩略图 + 内嵌模型/思考/权限胶囊 + 圆形发送按钮；
 * - 下半区 Banner：选择项目、切换/新建工作区，以及「接续之前的对话」；每个弹层均精准锚定在对应胶囊正下方。
 */
export function NewConversationPicker({ board, theme, selected, onClose, onCreated, onContinue }: NewConversationPickerProps) {
  const zh = board.language === "zh";
  const colors = theme.colors;
  const chrome = menuChrome(theme);
  const tokens = taskTokens(theme);
  const scale = useTasksFontScale();
  const reducedMotion = useReducedMotion();
  const api = cardApi(board.paseo, undefined);

  const [prompt, setPrompt] = useState("");
  const [cursor, setCursor] = useState(0);
  const [images, setImages] = useState<ComposerImageAttachment[]>([]);
  const [draggingImages, setDraggingImages] = useState(false);
  const [menu, setMenu] = useState<ComposerMenu | null>(null);
  const [catalog, setCatalog] = useState<PaseoProject[] | null>(null);
  const [createdWorkspace, setCreatedWorkspace] = useState<WorkspaceOption | null>(null);
  const [saved, setSaved] = useState<SavedNewConversationSelection | null>(null);
  const [readyProviders, setReadyProviders] = useState<ReadyProvider[]>([]);
  const [providersLoading, setProvidersLoading] = useState(true);

  const [providerOverride, setProviderOverride] = useState<string | undefined>(undefined);
  const [modelOverride, setModelOverride] = useState<string | undefined>(undefined);
  const [thinkingId, setThinkingId] = useState("");
  const [modeId, setModeId] = useState("");
  const [models, setModels] = useState<ReadyProviderModel[]>([]);
  const [modes, setModes] = useState<ProviderModeOption[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);

  const [projectKeyOverride, setProjectKeyOverride] = useState<string | undefined>(undefined);
  const [workspaceTargetOverride, setWorkspaceTargetOverride] = useState<string | undefined>(undefined);
  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [continueTarget, setContinueTarget] = useState<RecentConversationEntry | null>(null);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const cardRef = useRef<View>(null);
  const inputRef = useRef<NativeTextInput>(null);
  const imagesCountRef = useRef(0);
  imagesCountRef.current = images.length;
  const submitting = useRef(false);
  const workspaceAttempt = useRef<CreationAttempt | null>(null);
  const agentAttempt = useRef<CreationAttempt | null>(null);
  const mounted = useRef(true);
  const readyLoadRef = useRef<Promise<{ ready: ReadyProvider[]; saved: SavedNewConversationSelection | null }> | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const attachFiles = useCallback(async (files: File[]) => {
    if (submitting.current || !files.length) return;
    const result = await readImageFiles(files, imagesCountRef.current, zh);
    if (!mounted.current) return;
    if (result.added.length) {
      setImages((current) => [...current, ...result.added]);
    }
    if (result.error) setError(result.error);
    else if (result.added.length) setError("");
  }, [zh]);

  // 在悬浮框范围支持粘贴剪贴板图片（Cmd+V）和拖入图片文件。
  useEffect(() => {
    return bindComposerImageEvents(cardRef.current, {
      onFiles: (files) => { void attachFiles(files); },
      onDragChange: setDraggingImages,
    });
  }, [attachFiles]);

  // 打开瞬间并行预热项目列表、本机可用 Agent 与上次偏好，界面立即弹出不卡顿。
  useEffect(() => {
    let cancelled = false;
    void api.projects.list().then(({ projects }) => {
      if (!cancelled) setCatalog(projects);
    }).catch(() => {});

    const load = Promise.all([
      loadReadyProviders(api).catch(() => [] as ReadyProvider[]),
      readSavedSelection(board.hostId),
    ]).then(([ready, stored]) => ({ ready, saved: stored }));
    readyLoadRef.current = load;

    void load.then(({ ready, saved: stored }) => {
      if (cancelled) return;
      setReadyProviders(ready);
      setSaved(stored);
      setProvidersLoading(false);
    });

    return () => { cancelled = true; };
  }, [api, board.hostId]);

  const localWorkspaces = useMemo(() => {
    const list = board.tasks.workspaces.filter((item) => !item.foreign);
    if (createdWorkspace && !list.some((item) => item.id === createdWorkspace.id)) {
      return [...list, createdWorkspace];
    }
    return list;
  }, [board.tasks.workspaces, createdWorkspace]);

  const boardState = useMemo(() => collectLocalBoardState(board.tasks.lanes), [board.tasks.lanes]);

  const preferredWorkspaceId = useMemo(() => {
    const filtered = board.params.workspaceIds.length === 1 ? board.params.workspaceIds[0] : undefined;
    const candidate = selected?.location.workspaceId ?? filtered ?? saved?.workspaceId;
    return candidate && localWorkspaces.some((item) => item.id === candidate) ? candidate : undefined;
  }, [selected, board.params.workspaceIds, saved?.workspaceId, localWorkspaces]);

  const projects = useMemo(() => buildLocalProjects({
    workspaces: localWorkspaces,
    catalog,
    workspaceLatestAt: boardState.workspaceLatestAt,
    preferredWorkspaceId,
  }), [localWorkspaces, catalog, boardState.workspaceLatestAt, preferredWorkspaceId]);

  const missingIcons = useMemo(
    () => (typeof board.tasks.requestProjectIcon === "function"
      ? [...new Set(projects.flatMap((item) => (item.projectId && item.projectIcon === null ? [item.projectId] : [])))]
      : []),
    [projects, board.tasks.requestProjectIcon],
  );
  useRequestProjectIcons(missingIcons, board.tasks.requestProjectIcon ?? NOOP_ICON_REQUEST);

  const activeProject = useMemo(() => {
    if (projectKeyOverride) {
      const hit = projects.find((item) => item.key === projectKeyOverride);
      if (hit) return hit;
    }
    if (preferredWorkspaceId) {
      const hit = projects.find((item) => item.workspaces.some((ws) => ws.id === preferredWorkspaceId));
      if (hit) return hit;
    }
    if (saved?.projectId) {
      const hit = projects.find((item) => item.key === saved.projectId || item.projectId === saved.projectId);
      if (hit) return hit;
    }
    return projects[0];
  }, [projects, projectKeyOverride, preferredWorkspaceId, saved?.projectId]);

  const activeWorkspaceTarget = useMemo(() => {
    if (!activeProject) return "";
    if (workspaceTargetOverride === NEW_DIR_WORKSPACE) return NEW_DIR_WORKSPACE;
    if (workspaceTargetOverride === NEW_WORKTREE_WORKSPACE && activeProject.isGit) return NEW_WORKTREE_WORKSPACE;
    if (workspaceTargetOverride && activeProject.workspaces.some((ws) => ws.id === workspaceTargetOverride)) {
      return workspaceTargetOverride;
    }
    if (preferredWorkspaceId && activeProject.workspaces.some((ws) => ws.id === preferredWorkspaceId)) {
      return preferredWorkspaceId;
    }
    return activeProject.workspaces[0]?.id ?? (activeProject.projectId && activeProject.projectPath ? NEW_DIR_WORKSPACE : "");
  }, [activeProject, workspaceTargetOverride, preferredWorkspaceId]);

  const filterProvider = board.params.providers.length === 1 ? board.params.providers[0] : undefined;
  const activeProvider = useMemo(() => pickDefaultProvider({
    ready: readyProviders,
    override: providerOverride,
    saved,
    selectedCard: selected,
    filterProvider,
    hostLatestCard: boardState.hostLatestCard,
  }), [readyProviders, providerOverride, saved, selected, filterProvider, boardState.hostLatestCard]);

  const activeProviderEntry = readyProviders.find((item) => item.provider === activeProvider);

  const labelTargetWorkspaceId = continueTarget
    ? (continueTarget.card.location.workspaceId ?? null)
    : (activeWorkspaceTarget && !activeWorkspaceTarget.startsWith("__") ? activeWorkspaceTarget : null);
  const composerLabels = useQuickComposerLabels({
    paseo: board.paseo,
    boardLabels: board.tasks.labels,
    existingWorkspaceId: labelTargetWorkspaceId,
  });

  useEffect(() => {
    if (!activeProvider) return;
    let cancelled = false;
    setCatalogLoading(true);
    void loadProviderCatalog(api, activeProvider, activeProviderEntry).then((result) => {
      if (cancelled) return;
      setModels(result.models);
      setModes(result.modes);
      setCatalogLoading(false);
    });
    return () => { cancelled = true; };
  }, [api, activeProvider, activeProviderEntry]);

  const workspaceCard = activeWorkspaceTarget && !activeWorkspaceTarget.startsWith("__")
    ? boardState.workspaceLatestCard.get(activeWorkspaceTarget)
    : undefined;

  const activeModel = useMemo(() => pickDefaultModel({
    models,
    provider: activeProvider,
    override: modelOverride,
    workspaceCard,
    selectedCard: selected,
    providerCard: boardState.providerLatestCard.get(activeProvider),
    saved,
  }), [models, activeProvider, modelOverride, workspaceCard, selected, boardState.providerLatestCard, saved]);

  useEffect(() => {
    if (!activeModel) return;
    const options = activeModel.thinkingOptions ?? [];
    setThinkingId((current) => {
      if (current && options.some((item) => item.id === current)) return current;
      if (saved?.provider === activeProvider && saved.model === activeModel.id && saved.thinking && options.some((item) => item.id === saved.thinking)) {
        return saved.thinking;
      }
      return "";
    });
  }, [activeModel, activeProvider, saved]);

  useEffect(() => {
    setModeId((current) => {
      if (current && modes.some((item) => item.id === current)) return current;
      if (saved?.provider === activeProvider && saved.mode && modes.some((item) => item.id === saved.mode)) {
        return saved.mode;
      }
      return "";
    });
  }, [modes, activeProvider, saved]);

  const tryClose = useCallback(() => {
    if (!submitting.current) onClose();
  }, [onClose]);

  const closeMenu = useCallback(() => setMenu(null), []);
  const toggleMenu = useCallback((next: ComposerMenu) => {
    setMenu((current) => (current === next ? null : next));
  }, []);

  /** 执行发送/开始对话：支持文本与图片附件，支持接续已有对话或直接新建对话。 */
  const submit = useCallback(async () => {
    if (submitting.current) return;
    const text = prompt.trim();
    const imagePayloads = images.length ? images.map(({ data, mimeType }) => ({ data, mimeType })) : undefined;

    if (continueTarget) {
      if (!text && !imagePayloads) {
        if (continueTarget.card.location.workspaceId) {
          await composerLabels.applyToWorkspace(continueTarget.card.location.workspaceId, false);
        }
        onContinue?.(continueTarget.card);
        onClose();
        return;
      }
      submitting.current = true;
      setSaving(true);
      setError("");
      try {
        await sendFollowUpMessage(api, continueTarget.card, text, imagePayloads);
        if (continueTarget.card.location.workspaceId) {
          await composerLabels.applyToWorkspace(continueTarget.card.location.workspaceId, false);
        }
        if (mounted.current) {
          onContinue?.(continueTarget.card);
          onClose();
        }
      } catch (reason) {
        if (mounted.current) {
          setError(reason instanceof Error ? reason.message : String(reason));
          setSaving(false);
        }
        submitting.current = false;
      }
      return;
    }

    if (!activeProject || !activeWorkspaceTarget) {
      setError(zh ? "请先在下方选择一个项目或工作区" : "Select a project or workspace below first");
      return;
    }
    submitting.current = true;
    setSaving(true);
    setError("");
    try {
      let targetWorkspaceId = activeWorkspaceTarget;
      const isNewDir = targetWorkspaceId === NEW_DIR_WORKSPACE;
      const isNewWorktree = targetWorkspaceId === NEW_WORKTREE_WORKSPACE;
      if (isNewDir || isNewWorktree) {
        const title = newWorkspaceName.trim() || (text ? text.slice(0, 28) : activeProject.projectName);
        if (createdWorkspace?.projectId === activeProject.projectId && createdWorkspace.name === title) {
          targetWorkspaceId = createdWorkspace.id;
        } else {
          const source = buildWorkspaceSource(activeProject, isNewWorktree);
          const created = await api.workspaces.create({
            source,
            title,
            idempotencyKey: nextRequestKey(workspaceAttempt, [source, title]),
          });
          workspaceAttempt.current = null;
          targetWorkspaceId = created.id;
          if (mounted.current) {
            setCreatedWorkspace({
              id: created.id,
              name: title,
              projectId: activeProject.projectId,
              projectName: activeProject.projectName,
              projectKey: activeProject.projectKey,
              projectIcon: activeProject.projectIcon,
              projectPath: activeProject.projectPath,
            });
          }
        }
      }

      let ready = readyProviders;
      let stored = saved;
      if (providersLoading && readyLoadRef.current) {
        const loaded = await readyLoadRef.current;
        ready = loaded.ready;
        stored = loaded.saved;
      }
      if (!ready.length) ready = await loadReadyProviders(api);
      if (!ready.length) {
        throw new Error(zh ? "当前主机没有可用的 Agent 服务" : "No available providers on this host");
      }

      const chosenProvider = pickDefaultProvider({
        ready,
        override: providerOverride,
        saved: stored,
        selectedCard: selected,
        filterProvider,
        hostLatestCard: boardState.hostLatestCard,
      });
      const readyEntry = ready.find((item) => item.provider === chosenProvider);

      let availableModels = chosenProvider === activeProvider && models.length ? models : [];
      if (!availableModels.length) {
        const loadedCatalog = await loadProviderCatalog(api, chosenProvider, readyEntry);
        if (!loadedCatalog.models.length) {
          throw new Error(loadedCatalog.error || (zh ? "该 Agent 暂无可用模型，请切换其他 Agent" : "No selectable models for this provider"));
        }
        availableModels = loadedCatalog.models;
      }

      const chosenModel = pickDefaultModel({
        models: availableModels,
        provider: chosenProvider,
        override: chosenProvider === activeProvider ? modelOverride : undefined,
        workspaceCard: boardState.workspaceLatestCard.get(targetWorkspaceId),
        selectedCard: selected,
        providerCard: boardState.providerLatestCard.get(chosenProvider),
        saved: stored,
      });
      if (!chosenModel) {
        throw new Error(zh ? "该 Agent 暂无可用模型" : "No selectable models");
      }

      const validThinking = thinkingId && (chosenModel.thinkingOptions ?? []).some((item) => item.id === thinkingId)
        ? thinkingId
        : undefined;
      const validMode = modeId && modes.some((item) => item.id === modeId) ? modeId : undefined;
      const config = {
        provider: `${chosenProvider}/${chosenModel.id}`,
        ...(validThinking ? { thinkingOptionId: validThinking } : null),
        ...(validMode ? { modeId: validMode } : null),
      };

      const hasInitialContent = Boolean(text) || Boolean(imagePayloads);
      const agent = await api.workspaces.ref(targetWorkspaceId).agents.create({
        config,
        ...(hasInitialContent ? { prompt: text } : null),
        ...(imagePayloads ? { images: imagePayloads } : null),
        idempotencyKey: nextRequestKey(agentAttempt, [targetWorkspaceId, config, text, imageAttemptSignature(images)]),
      });
      agentAttempt.current = null;
      await composerLabels.applyToWorkspace(targetWorkspaceId, isNewDir || isNewWorktree);
      await writeSavedSelection(board.hostId, {
        provider: chosenProvider,
        model: chosenModel.id,
        ...(validThinking ? { thinking: validThinking } : null),
        ...(validMode ? { mode: validMode } : null),
        projectId: activeProject.key !== NO_PROJECT_ID ? activeProject.key : undefined,
        workspaceId: targetWorkspaceId,
      });
      if (mounted.current) onCreated(agent.id);
    } catch (reason) {
      if (mounted.current) {
        setError(reason instanceof Error ? reason.message : String(reason));
        setSaving(false);
      }
      submitting.current = false;
    }
  }, [
    prompt, images, continueTarget, onContinue, onClose, api, activeProject, activeWorkspaceTarget,
    newWorkspaceName, createdWorkspace, readyProviders, saved, providersLoading, providerOverride,
    selected, filterProvider, boardState, activeProvider, models, modelOverride, thinkingId,
    modeId, modes, board.hostId, zh, onCreated, composerLabels,
  ]);

  const applyCompletion = useCallback((nextText: string, nextCursor: number) => {
    setPrompt(nextText);
    setCursor(nextCursor);
    if (error) setError("");
    if (Platform.OS === "web") {
      const syncSelection = () => {
        const element = inputRef.current as unknown as HTMLTextAreaElement | null;
        element?.focus?.();
        element?.setSelectionRange?.(nextCursor, nextCursor);
      };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(syncSelection);
      else setTimeout(syncSelection, 0);
    }
  }, [error]);

  const autocomplete = useComposerAutocomplete({
    api,
    text: prompt,
    cursor,
    workspaceId: continueTarget
      ? (continueTarget.card.location.workspaceId ?? undefined)
      : (activeWorkspaceTarget && !activeWorkspaceTarget.startsWith("__") ? activeWorkspaceTarget : undefined),
    projectId: continueTarget
      ? (continueTarget.projectId ?? undefined)
      : (activeProject?.projectId ?? undefined),
    cwd: continueTarget
      ? (continueTarget.card.location.cwd ?? undefined)
      : (activeProject?.projectPath ?? undefined),
    agentId: continueTarget?.id,
    provider: continueTarget ? continueTarget.card.provider : activeProvider,
    model: continueTarget ? (continueTarget.card.model ?? undefined) : activeModel?.id,
    modeId: modeId || undefined,
    thinkingOptionId: thinkingId || undefined,
    disabled: saving || menu !== null,
    onApply: applyCompletion,
  });

  const latestKeyRef = useRef({ menu, tryClose, submit, autocompleteKeyDown: autocomplete.handleKeyDown });
  latestKeyRef.current = { menu, tryClose, submit, autocompleteKeyDown: autocomplete.handleKeyDown };

  useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const now = latestKeyRef.current;
      // 补全菜单展开时优先处理方向键、Tab/Enter 插入与 Esc 关闭补全。
      if (now.autocompleteKeyDown(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (now.menu) setMenu(null);
        else now.tryClose();
        return;
      }
      if (event.key === "Enter" && !event.shiftKey) {
        const target = event.target as HTMLElement | null;
        if (!target) return;
        const inComposer = target.getAttribute?.("data-testid") === "quick-composer-input"
          || Boolean(target.closest?.('[data-testid="quick-composer-input"]'));
        if (!inComposer) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) void now.submit();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const thinkingOptions = activeModel?.thinkingOptions ?? [];
  const selectedThinking = thinkingOptions.find((item) => item.id === thinkingId);
  const selectedMode = modes.find((item) => item.id === modeId);
  const selectedWorkspaceObj = activeProject?.workspaces.find((ws) => ws.id === activeWorkspaceTarget);
  const workspacePillLabel = activeWorkspaceTarget === NEW_WORKTREE_WORKSPACE
    ? (newWorkspaceName.trim() || (zh ? "新建 Worktree" : "New worktree"))
    : activeWorkspaceTarget === NEW_DIR_WORKSPACE
      ? (newWorkspaceName.trim() || (zh ? "项目目录" : "Project dir"))
      : (selectedWorkspaceObj?.name ?? (zh ? "选择工作区" : "Workspace"));
  const workspacePillIcon = activeWorkspaceTarget === NEW_WORKTREE_WORKSPACE
    ? "GitBranch"
    : activeWorkspaceTarget === NEW_DIR_WORKSPACE
      ? "Folder"
      : "FolderGit2";

  const modelPillLabel = providersLoading
    ? (zh ? "加载中…" : "Loading…")
    : activeModel?.label || activeModel?.id || activeProviderEntry?.label || (zh ? "选择模型" : "Model");

  const hasContent = Boolean(prompt.trim()) || images.length > 0;
  const canSubmit = !saving && (Boolean(continueTarget) || (Boolean(activeProject) && Boolean(activeWorkspaceTarget)));
  const topMenuOpen = menu === "model" || menu === "thinking" || menu === "mode";
  const bannerMenuOpen = menu === "project" || menu === "workspace" || menu === "labels" || menu === "continue";
  const backdropColor = tokens.isDark ? "rgba(0, 0, 0, 0.48)" : "rgba(0, 0, 0, 0.22)";
  const entrance = Platform.OS === "web" && !reducedMotion ? entranceStyle : null;

  return (
    <BannerDismissContext.Provider value={closeMenu}>
    <View
      testID="new-conversation-overlay"
      style={[StyleSheet.absoluteFill, { zIndex: 40, alignItems: "center", paddingTop: "13%", paddingHorizontal: 16 }]}
    >
      <Pressable
        testID="new-conversation-backdrop"
        accessibilityLabel={zh ? "关闭快速对话" : "Close quick chat"}
        onPress={() => (menu ? setMenu(null) : tryClose())}
        style={[StyleSheet.absoluteFill, { backgroundColor: backdropColor }]}
      />

      <View
        ref={cardRef}
        collapsable={false}
        testID="new-conversation-picker"
        style={[
          {
            width: "100%",
            maxWidth: 640,
            borderRadius: 16,
            backgroundColor: tokens.card.background,
            ...floatEdge(draggingImages ? colors.accent : chrome.edge, chrome.shadow),
            elevation: 12,
          },
          entrance,
        ]}
      >
        {continueTarget ? (
          <View
            testID="quick-composer-continue-bar"
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 14,
              paddingVertical: 7,
              backgroundColor: colors.surface1,
              borderTopLeftRadius: 16,
              borderTopRightRadius: 16,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: chrome.border,
            }}
          >
            <Icon name="History" size={13} color={colors.accent} />
            <Text style={{ fontSize: F.sm, color: colors.foregroundMuted }}>
              {zh ? "接续对话：" : "Continuing:"}
            </Text>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: F.sm, fontWeight: "500", color: colors.foreground }}>
              {continueTarget.title}
            </Text>
            <Pressable
              testID="quick-composer-continue-clear"
              accessibilityRole="button"
              accessibilityLabel={zh ? "切回新建对话" : "Switch back to new chat"}
              onPress={() => { setContinueTarget(null); setError(""); }}
              style={{ flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4 }}
            >
              <Icon name="X" size={12} color={colors.foregroundMuted} />
              <Text style={{ fontSize: F.sm - 1, color: colors.foregroundMuted }}>{zh ? "改建新对话" : "New chat"}</Text>
            </Pressable>
          </View>
        ) : null}

        {/* 主对话输入框区：支持图片缩略图、@文件与 /命令补全，以及内嵌控制胶囊 */}
        <View style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 10, gap: 10, zIndex: topMenuOpen || autocomplete.open ? 45 : 20 }}>
          {images.length > 0 ? (
            <ComposerImageStrip images={images} saving={saving} zh={zh} colors={colors} chrome={chrome} onRemove={(id) => setImages((current) => current.filter((img) => img.id !== id))} />
          ) : null}

          <View style={{ position: "relative", zIndex: autocomplete.open ? 60 : 1 }}>
            <TextInput
              ref={inputRef}
              testID="quick-composer-input"
              multiline
              value={prompt}
              onChangeText={(value) => {
                setPrompt(value);
                const el = Platform.OS === "web" ? (inputRef.current as unknown as HTMLTextAreaElement | null) : null;
                setCursor(typeof el?.selectionStart === "number" ? el.selectionStart : value.length);
                if (error) setError("");
              }}
              onSelectionChange={(event) => {
                const pos = event.nativeEvent?.selection?.end;
                if (typeof pos === "number") setCursor(pos);
              }}
              editable={!saving}
              autoFocus={Platform.OS === "web"}
              placeholder={continueTarget
                ? (zh ? "输入消息、@files、/commands 或粘贴图片继续对话…" : "Send a follow-up (@files, /commands, or paste images)…")
                : (zh ? "给智能体发消息，支持 @files、/commands 和粘贴图片，回车开始…" : "Message an agent (@files, /commands, or paste images), Enter to start…")}
              placeholderTextColor={colors.foregroundMuted}
              accessibilityLabel={zh ? "输入对话消息" : "Message input"}
              style={{
                minHeight: taskControlHeight(64, scale),
                maxHeight: 200,
                padding: 0,
                fontSize: Math.round((F.base + 1) * scale),
                lineHeight: Math.round((HOST_LINE.base + 2) * scale),
                color: colors.foreground,
                textAlignVertical: "top",
                ...(Platform.OS === "web" ? ({ outlineStyle: "none", resize: "none" } as object) : null),
              }}
            />
            <ComposerAutocompleteMenu
              open={autocomplete.open}
              trigger={autocomplete.trigger}
              entries={autocomplete.entries}
              loading={autocomplete.loading}
              activeIndex={autocomplete.activeIndex}
              scrollSeq={autocomplete.scrollSeq}
              onHover={autocomplete.setActiveIndex}
              onSelect={autocomplete.selectEntry}
              zh={zh}
              theme={theme}
              chrome={chrome}
            />
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, zIndex: topMenuOpen ? 40 : 1 }}>
            <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4 }}>
              {Platform.OS === "web" ? (
                <Pressable
                  testID="composer-add-image"
                  accessibilityRole="button"
                  accessibilityLabel={zh ? "添加图片" : "Attach image"}
                  {...tipProps(zh ? "添加图片（也支持粘贴或拖入）" : "Attach image (or paste / drop)")}
                  disabled={saving}
                  onPress={() => openImageFilePicker((files) => { void attachFiles(files); })}
                  style={{
                    width: 26,
                    height: 26,
                    borderRadius: 6,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: saving ? 0.45 : 1,
                    ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as object) : null),
                  }}
                >
                  <Icon name="Plus" size={15} color={colors.foregroundMuted} />
                </Pressable>
              ) : null}

              {continueTarget ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 4 }}>
                  <BrandMark provider={continueTarget.card.provider} hostId={board.hostId} size={14} tokens={tokens} />
                  <Text numberOfLines={1} style={{ fontSize: F.sm, color: colors.foregroundMuted }}>
                    {[continueTarget.card.providerLabel || continueTarget.card.provider, continueTarget.card.model].filter(Boolean).join(" · ")}
                  </Text>
                </View>
              ) : (
                <>
                  <BannerPill
                    testID="composer-model-pill"
                    leading={activeProvider ? <BrandMark provider={activeProvider} hostId={board.hostId} size={14} tokens={tokens} /> : <Icon name="Sparkles" size={13} color={colors.foregroundMuted} />}
                    label={modelPillLabel}
                    active={menu === "model"}
                    disabled={saving || providersLoading || readyProviders.length === 0}
                    tip={zh ? "切换 Agent 或模型" : "Switch provider or model"}
                    onPress={() => toggleMenu("model")}
                    colors={colors}
                    popover={menu === "model" ? (
                      <ModelPopover
                        providers={readyProviders}
                        activeProvider={activeProvider}
                        models={models}
                        activeModelId={activeModel?.id ?? ""}
                        loading={catalogLoading}
                        hostId={board.hostId}
                        zh={zh}
                        theme={theme}
                        chrome={chrome}
                        tokens={tokens}
                        onSelectProvider={(provider) => {
                          if (provider === activeProvider) return;
                          setProviderOverride(provider);
                          setModelOverride(undefined);
                          setThinkingId("");
                          setModeId("");
                          setError("");
                        }}
                        onSelectModel={(modelId) => {
                          setModelOverride(modelId);
                          setThinkingId("");
                          setMenu(null);
                          setError("");
                        }}
                      />
                    ) : null}
                  />
                  {thinkingOptions.length > 0 ? (
                    <BannerPill
                      testID="composer-thinking-pill"
                      leading={<Icon name="Brain" size={13} color={colors.foregroundMuted} />}
                      label={selectedThinking?.label || selectedThinking?.id || (zh ? "默认思考" : "Default")}
                      active={menu === "thinking"}
                      disabled={saving}
                      tip={zh ? "思考等级" : "Thinking level"}
                      onPress={() => toggleMenu("thinking")}
                      colors={colors}
                      popover={menu === "thinking" ? (
                        <SimpleOptionPopover
                          testID="popover-thinking"
                          value={thinkingId}
                          theme={theme}
                          chrome={chrome}
                          options={[
                            { id: "", label: zh ? "默认思考" : "Model default" },
                            ...thinkingOptions.map((item) => ({ id: item.id, label: item.label || item.id })),
                          ]}
                          onSelect={(value) => { setThinkingId(value); setMenu(null); }}
                        />
                      ) : null}
                    />
                  ) : null}
                  {modes.length > 0 ? (
                    <BannerPill
                      testID="composer-mode-pill"
                      leading={<Icon name="Shield" size={13} color={colors.foregroundMuted} />}
                      label={selectedMode?.label || (zh ? "默认权限" : "Default mode")}
                      active={menu === "mode"}
                      disabled={saving}
                      tip={zh ? "权限模式" : "Permission mode"}
                      onPress={() => toggleMenu("mode")}
                      colors={colors}
                      popover={menu === "mode" ? (
                        <SimpleOptionPopover
                          testID="popover-mode"
                          value={modeId}
                          theme={theme}
                          chrome={chrome}
                          options={[
                            { id: "", label: zh ? "默认权限" : "Default mode" },
                            ...modes,
                          ]}
                          onSelect={(value) => { setModeId(value); setMenu(null); }}
                        />
                      ) : null}
                    />
                  ) : null}
                </>
              )}
            </View>

            <Pressable
              testID="quick-composer-submit"
              accessibilityRole="button"
              accessibilityLabel={continueTarget
                ? (hasContent ? (zh ? "发送并打开对话" : "Send and open") : (zh ? "打开对话" : "Open chat"))
                : (hasContent ? (zh ? "发送并开始新对话" : "Send and start chat") : (zh ? "直接新建空对话" : "Start empty chat"))}
              {...tipProps(hasContent ? (zh ? "发送 (Enter)" : "Send (Enter)") : (zh ? "开始对话 (Enter)" : "Start chat (Enter)"))}
              disabled={!canSubmit}
              onPress={() => { void submit(); }}
              style={{
                width: 32,
                height: 32,
                borderRadius: 16,
                backgroundColor: colors.accent,
                opacity: canSubmit ? 1 : 0.45,
                alignItems: "center",
                justifyContent: "center",
                ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as object) : null),
              }}
            >
              {saving
                ? <SpinnerRing size={14} color={colors.accentForeground} />
                : <Icon name="CornerDownLeft" size={15} color={colors.accentForeground} />}
            </Pressable>
          </View>
        </View>

        {error ? (
          <View style={{ paddingHorizontal: 16, paddingVertical: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: chrome.border }}>
            <Text accessibilityRole="alert" style={{ fontSize: F.sm, color: tokens.danger }}>{error}</Text>
          </View>
        ) : null}

        {/* 下方 Banner：选项目、切换/新建工作区，以及接续之前对话 */}
        <View
          testID="quick-composer-banner"
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 6,
            paddingHorizontal: 10,
            paddingVertical: 7,
            backgroundColor: colors.surface1,
            borderBottomLeftRadius: 16,
            borderBottomRightRadius: 16,
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: chrome.border,
            zIndex: bannerMenuOpen ? 35 : 15,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4, flexShrink: 1 }}>
            <BannerPill
              testID="banner-project-pill"
              leading={activeProject?.projectId
                ? <ProjectIcon location={activeProject} size={14} hostId={board.hostId} />
                : <Icon name="FolderKanban" size={13} color={colors.foregroundMuted} />}
              label={activeProject?.projectName ?? (zh ? "选择项目" : "Project")}
              active={menu === "project"}
              disabled={saving || projects.length === 0}
              tip={zh ? "选择项目" : "Select project"}
              onPress={() => toggleMenu("project")}
              colors={colors}
              popover={menu === "project" ? (
                <ProjectPopover
                  projects={projects}
                  selectedKey={activeProject?.key ?? ""}
                  hostId={board.hostId}
                  zh={zh}
                  theme={theme}
                  chrome={chrome}
                  onSelect={(projectKey) => {
                    setProjectKeyOverride(projectKey);
                    setWorkspaceTargetOverride(undefined);
                    setNewWorkspaceName("");
                    setContinueTarget(null);
                    setMenu(null);
                    setError("");
                  }}
                />
              ) : null}
            />
            {activeProject ? (
              <BannerPill
                testID="banner-workspace-pill"
                leading={<Icon name={workspacePillIcon} size={13} color={colors.foregroundMuted} />}
                label={workspacePillLabel}
                active={menu === "workspace"}
                disabled={saving}
                tip={zh ? "切换工作区或新建工作区 / Worktree" : "Switch or create workspace / worktree"}
                onPress={() => toggleMenu("workspace")}
                colors={colors}
                popover={menu === "workspace" ? (
                  <WorkspacePopover
                    project={activeProject}
                    projects={projects}
                    selectedTarget={activeWorkspaceTarget}
                    newWorkspaceName={newWorkspaceName}
                    zh={zh}
                    theme={theme}
                    chrome={chrome}
                    onChangeNewName={setNewWorkspaceName}
                    onSelectWorkspace={(projectKey, workspaceId) => {
                      setProjectKeyOverride(projectKey);
                      setWorkspaceTargetOverride(workspaceId);
                      setNewWorkspaceName("");
                      setContinueTarget(null);
                      setMenu(null);
                      setError("");
                    }}
                    onSelectMode={(mode) => {
                      setWorkspaceTargetOverride(mode);
                      setContinueTarget(null);
                      setError("");
                    }}
                  />
                ) : null}
              />
            ) : null}
            {(activeProject || continueTarget?.card.location.workspaceId) ? (
              <QuickComposerLabelsPill
                catalog={composerLabels.catalog}
                selected={composerLabels.selected}
                open={menu === "labels"}
                disabled={saving}
                zh={zh}
                theme={theme}
                chrome={chrome}
                onPress={() => toggleMenu("labels")}
                onToggle={composerLabels.toggle}
                onCreateAndSelect={composerLabels.createAndSelect}
              />
            ) : null}
          </View>

          {boardState.continuable.length > 0 ? (
            <BannerPill
              testID="banner-continue-pill"
              leading={<Icon name="History" size={13} color={continueTarget ? colors.accent : colors.foregroundMuted} />}
              label={continueTarget ? (zh ? "切换历史对话" : "Switch chat") : (zh ? "接续之前对话" : "Continue chat")}
              active={menu === "continue"}
              disabled={saving}
              tip={zh ? "选择之前的对话继续发送或直接打开" : "Pick a previous conversation to continue"}
              onPress={() => toggleMenu("continue")}
              colors={colors}
              popover={menu === "continue" ? (
                <ContinuePopover
                  items={boardState.continuable}
                  selectedId={continueTarget?.id}
                  preferProjectId={activeProject?.projectId}
                  zh={zh}
                  theme={theme}
                  chrome={chrome}
                  onPick={(item) => {
                    setContinueTarget(item);
                    setMenu(null);
                    setError("");
                    inputRef.current?.focus();
                  }}
                  onOpenDirect={(item) => {
                    onContinue?.(item.card);
                    onClose();
                  }}
                />
              ) : null}
            />
          ) : null}
        </View>
      </View>
    </View>
    </BannerDismissContext.Provider>
  );
}
