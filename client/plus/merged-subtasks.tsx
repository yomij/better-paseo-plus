import React, { useState } from "react";
import { Platform, View, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { mixBorder, withAlpha } from "../components/theme-tokens";
import { taskOperationIssue } from "../tasks/availability";
import type { PermissionButton } from "../tasks/actions";
import { ActionRow } from "../tasks/cards/action-row";
import { CardButton } from "../tasks/cards/action-buttons";
import { keepsAnswerLabel, requestLook } from "../tasks/cards/action-style";
import type { TimeSource } from "../tasks/cards/clock";
import { formatCardError } from "../tasks/cards/format";
import { PlanViewButton, TaskPlanDialog } from "../tasks/cards/plan-dialog";
import { cardStrings, requestTitle } from "../tasks/cards/strings";
import { SubtaskRow } from "../tasks/cards/subtask-row";
import type { TaskTokens } from "../tasks/cards/tokens";
import type { TasksLanguage } from "../tasks/i18n";
import { openOnHost, readKey, remoteCard, revealOnHost, type TaskCard, type TaskChild, type TaskHost } from "../tasks/model";
import { HOST_FONT as F, HOST_LINE, TaskText as Text } from "../tasks/typography";
import { BUTTON_LINE } from "../tasks/board/board-style";
import { autoExpandedSubtasks } from "./subtask-merge";

/**
 * 归并态父卡片内嵌的子代理异常与搜索命中视图（Plus 定制）。
 *
 * 职责划分：
 * - `UrgentSubtaskDetail`：渲染单条子代理行下方的内嵌动作/信息区——
 *   - `needs_input` 且有待处理权限/提问时：展示请求标题、摘要、查看计划按钮与「允许/拒绝/去回答」按钮；
 *   - `failed` 时：展示 1-2 行红色错误摘要，若该子代理支持标为已读则附带快捷「标为已读」按钮。
 * - `UrgentSubtasksBlock`：当父卡片的完整子任务列表处于折叠状态时，自动露出所有需要关注的
 *   子代理（待输入、失败、搜索/筛选命中项），既保持平时面板清爽，又不漏审批和报错。
 */

const WEB = Platform.OS === "web";
const TOUCH = !WEB;
const MAX_TREE_INDENT_DEPTH = 3;
const TREE_INDENT_STEP = 14;

/** 去掉与请求标题重复的摘要文本，避免出现 "Run X · X" 重复阅读。 */
function summaryBeyondTitle(title: string, summary: string | null): string | null {
  if (!summary) return null;
  const norm = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
  return norm(title).includes(norm(summary)) ? null : summary;
}

/** 根据子项层级深度计算附属详情块左侧缩进，使其与对应子任务标题对齐。 */
function detailIndent(depth: number | undefined): number {
  const level = Math.min(MAX_TREE_INDENT_DEPTH, Math.max(0, depth ?? 0));
  return level * TREE_INDENT_STEP + 26;
}

export interface UrgentSubtaskActions {
  /** 解析归并子项对应的真实 `TaskCard`（用于权限按钮、标已读与可用性检查）。 */
  resolveChildCard?(child: TaskChild): TaskCard | undefined;
  /** 为子代理卡片生成权限/提问按钮（复用看板 `buttonsFor` 缓存）。 */
  buttonsFor?(card: TaskCard): PermissionButton[];
  /** 判断某子代理是否正在执行标为已读。 */
  isChildReadPending?(card: TaskCard): boolean;
  onPermission?(card: TaskCard, button: PermissionButton): void;
  onRead?(card: TaskCard): void;
  onOpen?(agentId: string, via?: TaskHost): void;
  onReveal(agentId: string, parentId?: string, via?: TaskHost, subagentParentId?: string | null): void;
}

export interface UrgentSubtaskDetailProps extends UrgentSubtaskActions {
  parentCard: TaskCard;
  child: TaskChild;
  tokens: TaskTokens;
  theme: PluginTheme;
  language: TasksLanguage;
  compact: boolean;
  now?: number;
}

/**
 * 渲染单条异常子项的紧凑内嵌详情（权限审批条或失败报错条）。
 * 无权限请求且非失败状态时返回 `null`。
 */
export function UrgentSubtaskDetail(props: UrgentSubtaskDetailProps) {
  const { parentCard, child, tokens, theme, language, compact } = props;
  const [planOpen, setPlanOpen] = useState(false);
  const strings = cardStrings(language);
  const childCard = props.resolveChildCard?.(child);
  const indent = detailIndent(child.depth);

  // 1. 待输入权限/提问子项：展示请求摘要与就地操作按钮
  if (child.status === "needs_input" && child.permission) {
    const permission = child.permission;
    const summary = summaryBeyondTitle(permission.title, permission.summary);
    const buttons = childCard && props.buttonsFor ? props.buttonsFor(childCard) : [];
    const stackAnswers = buttons.some((button) => !button.answers && keepsAnswerLabel(button, buttons));
    const accentBorder = withAlpha(tokens.status.warning, 0.45);
    return (
      <>
        <View
          testID={`merged-subtask-permission-${child.id}`}
          style={{
            marginLeft: indent,
            marginBottom: 6,
            paddingLeft: 8,
            borderLeftWidth: 2,
            borderLeftColor: accentBorder,
            gap: 6,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
            <Text
              numberOfLines={2}
              style={{ flex: 1, fontSize: F.sm, lineHeight: HOST_LINE.sm, color: tokens.foreground }}
            >
              <Text style={{ fontWeight: "600", color: tokens.foreground }}>{requestTitle(permission, strings)}</Text>
              {summary ? <Text style={{ color: tokens.foregroundMuted }}> · {summary}</Text> : null}
            </Text>
            {permission.remaining > 0 ? (
              <Text style={{ fontSize: F.sm - 1, lineHeight: HOST_LINE.sm, color: tokens.foregroundMuted, fontVariant: ["tabular-nums"] }}>
                {strings.more(permission.remaining)}
              </Text>
            ) : null}
            {permission.body ? (
              <PlanViewButton
                tokens={tokens}
                language={language}
                lineHeight={HOST_LINE.sm}
                onPress={() => setPlanOpen(true)}
                testID={`merged-subtask-view-plan-${child.id}`}
              />
            ) : null}
          </View>
          {childCard && buttons.length > 0 && props.onPermission ? (
            <ActionRow
              gap={6}
              stack={stackAnswers}
              fill
              testID={`merged-subtask-actions-${child.id}`}
            >
              {buttons.map((button) => {
                const answer = button.kind === "open" || button.kind === "question";
                const option = !!button.answers;
                const icon = button.kind === "question"
                  ? "MessageCircleQuestion"
                  : answer || option
                    ? null
                    : button.action.behavior === "allow"
                      ? "Check"
                      : "X";
                const disabled = button.kind === "respond" && !!taskOperationIssue(childCard, "permission");
                return (
                  <CardButton
                    key={button.key}
                    label={answer ? button.label.replace(/\s*\u2197\s*$/, "") : button.label}
                    accessibilityLabel={button.label}
                    look={requestLook(button)}
                    icon={icon}
                    labelOnly={option}
                    wrapLabel={option || keepsAnswerLabel(button, buttons)}
                    tokens={tokens}
                    compact={compact}
                    disabled={disabled}
                    onPress={() => props.onPermission?.(childCard, button)}
                    testID={`merged-subtask-action-${child.id}-${button.key}`}
                  />
                );
              })}
            </ActionRow>
          ) : null}
        </View>
        {planOpen && permission.body ? (
          <TaskPlanDialog
            text={permission.body}
            theme={theme}
            language={language}
            touch={compact || TOUCH}
            onClose={() => setPlanOpen(false)}
          />
        ) : null}
      </>
    );
  }

  // 2. 失败子项：展示红色报错摘要与可选快捷「标为已读」
  if (child.status === "failed") {
    const rawError = child.error ?? childCard?.error ?? null;
    const formatted = rawError
      ? formatCardError(rawError, child.provider ?? parentCard.provider, language, props.now ?? Date.now())
      : null;
    const canMarkRead = Boolean(
      childCard &&
      childCard.readable === true &&
      !remoteCard(childCard) &&
      props.onRead,
    );
    if (!formatted && !canMarkRead) return null;
    const readPending = canMarkRead && childCard ? (props.isChildReadPending?.(childCard) ?? false) : false;
    const readDisabled = canMarkRead && childCard ? !!taskOperationIssue(childCard, "read") : false;
    return (
      <View
        testID={`merged-subtask-error-${child.id}`}
        style={{
          marginLeft: indent,
          marginBottom: 6,
          paddingLeft: 8,
          borderLeftWidth: 2,
          borderLeftColor: withAlpha(tokens.danger, 0.5),
          gap: 6,
        }}
      >
        {formatted ? (
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 4 }}>
            <View style={{ paddingTop: 2 }}>
              <Icon name="CircleX" size={12} color={tokens.danger} />
            </View>
            <Text
              numberOfLines={2}
              style={{ flex: 1, fontSize: F.sm, lineHeight: HOST_LINE.sm, color: tokens.danger }}
            >
              {formatted}
            </Text>
          </View>
        ) : null}
        {canMarkRead && childCard ? (
          <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
            <CardButton
              label={strings.markRead}
              look="plain"
              icon="CheckCheck"
              tokens={tokens}
              compact={compact}
              hug
              busy={readPending}
              disabled={readDisabled}
              onPress={() => props.onRead?.(childCard)}
              testID={`merged-subtask-read-${child.id}`}
            />
          </View>
        ) : null}
      </View>
    );
  }

  return null;
}

export interface UrgentSubtasksBlockProps extends UrgentSubtaskActions, TimeSource {
  card: TaskCard;
  tokens: TaskTokens;
  theme: PluginTheme;
  language: TasksLanguage;
  compact: boolean;
  background: string;
  sectionBorder: string;
  rowGap: number;
  animated?: boolean;
  searchQuery?: string;
}

/**
 * 父卡片折叠态下的自动展开区：仅展示待输入、失败及搜索/筛选命中的子代理。
 * 当父卡片已手动展开完整子任务列表，或当前没有异常/命中子项时，不渲染任何内容。
 */
export function UrgentSubtasksBlock(props: UrgentSubtasksBlockProps) {
  const { card, tokens, theme, language, compact, background, sectionBorder, rowGap } = props;
  const urgent = autoExpandedSubtasks(card.children);
  if (urgent.length === 0) return null;

  const strings = cardStrings(language);
  const hasWaiting = urgent.some((child) => child.status === "needs_input");
  const hasFailed = urgent.some((child) => child.status === "failed");
  const ruleColor = hasWaiting
    ? mixBorder(sectionBorder, tokens.status.warning, 0.25)
    : hasFailed
      ? mixBorder(sectionBorder, tokens.danger, 0.25)
      : sectionBorder;

  const blockStyle: ViewStyle = {
    marginTop: rowGap,
    paddingTop: Math.max(4, rowGap - 4),
    borderTopWidth: BUTTON_LINE,
    borderTopColor: ruleColor,
  };

  return (
    <View testID="task-card-urgent-subtasks" style={blockStyle}>
      {urgent.map((child) => {
        // 多层嵌套时，Provider 子代理的直接父节点是 `child.parentId`，而非最顶层 `card.id`。
        const directParentId = child.parentId ?? card.id;
        const subagentParentId = child.kind === "provider" ? directParentId : null;
        return (
          <View key={`urgent:${child.kind ?? "agent"}:${directParentId}:${child.id}`}>
            <SubtaskRow
              child={child}
              theme={theme}
              tokens={tokens}
              touch={compact || TOUCH}
              backdrop={background}
              animated={props.animated}
              language={language}
              now={props.now}
              clock={props.clock}
              searchQuery={props.searchQuery}
              testIDPrefix="urgent-subtask"
              openLabel={child.kind === "provider" ? strings.openParentTab : strings.openInWorkspace}
              accessibilityLabel={`${child.title} ${strings.status[child.status]}`}
              onPress={() => revealOnHost(child.id, card, props.onReveal, card.id, subagentParentId)}
              onOpen={props.onOpen ? () => openOnHost(child.kind === "provider" ? directParentId : child.id, card, props.onOpen) : undefined}
            />
            <UrgentSubtaskDetail
              parentCard={card}
              child={child}
              tokens={tokens}
              theme={theme}
              language={language}
              compact={compact}
              now={props.now}
              resolveChildCard={props.resolveChildCard}
              buttonsFor={props.buttonsFor}
              isChildReadPending={props.isChildReadPending}
              onPermission={props.onPermission}
              onRead={props.onRead}
              onOpen={props.onOpen}
              onReveal={props.onReveal}
            />
          </View>
        );
      })}
    </View>
  );
}

/** 供测试和调用方校验子代理的标已读唯一键（避免直接散落拼接逻辑）。 */
export function childReadPendingKey(childCard: TaskCard): string {
  return readKey(childCard);
}
