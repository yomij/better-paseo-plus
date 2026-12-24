import React, { useRef } from "react";
import { Platform, Pressable, StyleSheet, View, type TextInput as NativeTextInput } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type { MenuChrome } from "../ui/menu/menu-model";
import { ProjectIcon, type TaskTokens } from "../tasks/cards";
import { SpinnerRing } from "../tasks/cards/status-icon";
import { HOST_FONT as F, TaskText as Text, taskControlHeight, useTasksFontScale } from "../tasks/typography";
import type { CreatableProject } from "./new-conversation-logic";

export interface NewWorkspaceFormProps {
  hostId: string;
  zh: boolean;
  theme: PluginTheme;
  chrome: MenuChrome;
  tokens: TaskTokens;
  projects: readonly CreatableProject[];
  selectedProject?: CreatableProject;
  workspaceName: string;
  worktree: boolean;
  busy: boolean;
  error: string;
  onSelectProject(projectId: string): void;
  onChangeName(value: string): void;
  onToggleWorktree(): void;
  onBack(): void;
  onSubmit(): void;
}

/** 悬浮入口内嵌的轻量「新建工作区」子视图，避免再弹出重型表单模态框。 */
export function NewWorkspaceForm({
  hostId, zh, theme, chrome, tokens, projects, selectedProject,
  workspaceName, worktree, busy, error,
  onSelectProject, onChangeName, onToggleWorktree, onBack, onSubmit,
}: NewWorkspaceFormProps) {
  const colors = theme.colors;
  const scale = useTasksFontScale();
  const nameRef = useRef<NativeTextInput>(null);
  const canSubmit = !busy && Boolean(workspaceName.trim()) && Boolean(selectedProject);

  return (
    <>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, height: taskControlHeight(36, scale), paddingHorizontal: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: chrome.border }}>
        <Pressable
          testID="new-workspace-back"
          accessibilityRole="button"
          accessibilityLabel={zh ? "返回工作区列表" : "Back to workspaces"}
          disabled={busy}
          onPress={onBack}
          style={{ flexDirection: "row", alignItems: "center", gap: 2, paddingHorizontal: 4, paddingVertical: 4, borderRadius: 4, opacity: busy ? 0.45 : 1 }}
        >
          <Icon name="ChevronLeft" size={14} color={colors.foregroundMuted} />
          <Text style={{ fontSize: F.sm, color: colors.foregroundMuted }}>{zh ? "返回" : "Back"}</Text>
        </Pressable>
        <Text style={{ flex: 1, fontSize: F.base, fontWeight: "600", color: colors.foreground }}>
          {zh ? "新建工作区" : "New workspace"}
        </Text>
      </View>

      <View style={{ padding: 10, gap: 10 }}>
        {projects.length > 1 ? (
          <View style={{ gap: 5 }}>
            <Text style={{ fontSize: F.sm, color: colors.foregroundMuted }}>{zh ? "项目" : "Project"}</Text>
            <ScrollView style={{ maxHeight: 110 }} showsVerticalScrollIndicator={false}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {projects.map((project) => {
                  const chosen = project.projectId === selectedProject?.projectId;
                  return (
                    <Pressable
                      key={project.projectId}
                      testID={`new-ws-project-${project.projectId}`}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: chosen }}
                      disabled={busy}
                      onPress={() => onSelectProject(project.projectId)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        paddingHorizontal: 8,
                        paddingVertical: 4,
                        borderRadius: 6,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: chosen ? colors.accent : chrome.border,
                        backgroundColor: chosen ? colors.surface2 : colors.surface0,
                      }}
                    >
                      <ProjectIcon location={project} size={12} hostId={hostId} />
                      <Text numberOfLines={1} style={{ fontSize: F.sm, color: colors.foreground, fontWeight: chosen ? "600" : "400", maxWidth: 160 }}>
                        {project.projectName}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </ScrollView>
          </View>
        ) : selectedProject ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <ProjectIcon location={selectedProject} size={13} hostId={hostId} />
            <Text numberOfLines={1} style={{ fontSize: F.sm, color: colors.foregroundMuted }}>{selectedProject.projectName}</Text>
          </View>
        ) : null}

        <TextInput
          ref={nameRef}
          testID="new-workspace-name"
          value={workspaceName}
          onChangeText={onChangeName}
          editable={!busy}
          autoFocus={Platform.OS === "web"}
          returnKeyType="done"
          onSubmitEditing={onSubmit}
          placeholder={zh ? "输入工作区名称，回车开始对话" : "Workspace name, Enter to start"}
          placeholderTextColor={colors.foregroundMuted}
          accessibilityLabel={zh ? "工作区名称" : "Workspace name"}
          style={{
            height: taskControlHeight(34, scale),
            paddingHorizontal: 10,
            borderRadius: 6,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: chrome.border,
            backgroundColor: colors.surface0,
            color: colors.foreground,
            fontSize: Math.round(F.base * scale),
            ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as object) : null),
          }}
        />

        {selectedProject?.isGit ? (
          <Pressable
            testID="new-workspace-worktree"
            accessibilityRole="checkbox"
            accessibilityState={{ checked: worktree }}
            disabled={busy}
            onPress={onToggleWorktree}
            style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingVertical: 2 }}
          >
            <View style={{
              width: 15,
              height: 15,
              borderRadius: 4,
              borderWidth: 1,
              borderColor: worktree ? colors.accent : colors.border,
              backgroundColor: worktree ? colors.accent : "transparent",
              alignItems: "center",
              justifyContent: "center",
            }}>
              {worktree ? <Icon name="Check" size={11} color={colors.accentForeground} /> : null}
            </View>
            <Text style={{ fontSize: F.sm, color: colors.foreground }}>
              {zh ? "新建独立 Git Worktree" : "Create new Git worktree"}
            </Text>
          </Pressable>
        ) : null}

        {error ? (
          <Text accessibilityRole="alert" style={{ fontSize: F.sm, color: tokens.danger }}>{error}</Text>
        ) : null}

        <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={onBack}
            style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, opacity: busy ? 0.45 : 1 }}
          >
            <Text style={{ fontSize: F.sm, color: colors.foregroundMuted }}>{zh ? "取消" : "Cancel"}</Text>
          </Pressable>
          <Pressable
            testID="new-workspace-submit"
            accessibilityRole="button"
            disabled={!canSubmit}
            onPress={onSubmit}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 12,
              paddingVertical: 6,
              borderRadius: 6,
              backgroundColor: colors.accent,
              opacity: canSubmit ? 1 : 0.5,
            }}
          >
            {busy ? <SpinnerRing size={12} color={colors.accentForeground} /> : null}
            <Text style={{ fontSize: F.sm, fontWeight: "600", color: colors.accentForeground }}>
              {busy ? (zh ? "创建中…" : "Creating…") : (zh ? "创建并对话" : "Create & chat")}
            </Text>
          </Pressable>
        </View>
      </View>
    </>
  );
}
