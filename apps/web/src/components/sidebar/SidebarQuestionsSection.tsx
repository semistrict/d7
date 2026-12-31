import {
  filterUserQuestions,
  formatUserQuestionSelectionSummary,
  isUserQuestionAttentionStatus,
} from "@t3tools/client-runtime/user-question";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";

import { useAllUserQuestions } from "../../state/userQuestions";
import { cn } from "../../lib/utils";
import { textDirection } from "../../textDirection";
import { QuestionCountdown } from "../chat/QuestionCountdown";
import { QuestionStatusIcon, UserQuestionDetailDialog } from "../chat/UserQuestionDetailDialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "../ui/sidebar";

export interface SidebarQuestionsSectionProps {
  readonly scopedProjectKeys?: ReadonlySet<string> | null;
  readonly scopedThreadIds?: ReadonlySet<string> | null | undefined;
  readonly excludedThreadIds?: ReadonlySet<string> | null | undefined;
  readonly excludedEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly searchQuery?: string;
  readonly threads?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly projectId: ProjectId;
  }>;
  readonly projectByKey?: ReadonlyMap<string, { readonly title: string }>;
}

export function SidebarQuestionsSection({
  scopedProjectKeys = null,
  scopedThreadIds = null,
  excludedThreadIds = null,
  excludedEnvironmentIds,
  searchQuery,
  threads,
  projectByKey,
}: SidebarQuestionsSectionProps = {}) {
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const allUnfilteredQuestions = useAllUserQuestions();
  const [collapsed, setCollapsed] = useState(false);
  const [showResolved, setShowResolved] = useState(false);
  const [selectedQuestionKey, setSelectedQuestionKey] = useState<string | null>(null);

  const allQuestions =
    scopedThreadIds == null && excludedThreadIds == null
      ? allUnfilteredQuestions
      : allUnfilteredQuestions.filter(
          (entry) =>
            (scopedThreadIds == null || scopedThreadIds.has(entry.question.threadId)) &&
            (excludedThreadIds == null || !excludedThreadIds.has(entry.question.threadId)),
        );

  if (allQuestions.length === 0) return null;

  const threadProjectIdByKey =
    threads && threads.length > 0
      ? new Map(
          threads.map(
            (thread) => [`${thread.environmentId}:${thread.id}`, thread.projectId] as const,
          ),
        )
      : undefined;
  const projectTitleByKey =
    projectByKey && projectByKey.size > 0
      ? new Map([...projectByKey.entries()].map(([key, project]) => [key, project.title] as const))
      : undefined;
  const filteredQuestions = filterUserQuestions(allQuestions, {
    scopedProjectKeys,
    excludedEnvironmentIds,
    searchQuery,
    threadProjectIdByKey,
    projectTitleByKey,
  });

  if (filteredQuestions.length === 0) return null;

  const isSearching = (searchQuery ?? "").trim().length > 0;
  const isCollapsed = collapsed && !isSearching;
  const attentionQuestions = filteredQuestions.filter((entry) =>
    isUserQuestionAttentionStatus(entry.question.status),
  );
  const visibleQuestions = showResolved || isSearching ? filteredQuestions : attentionQuestions;
  const shownQuestions = visibleQuestions.slice(0, 12);
  const selectedEntry =
    selectedQuestionKey === null
      ? null
      : (allQuestions.find(
          (entry) => `${entry.environmentId}:${entry.question.id}` === selectedQuestionKey,
        ) ?? null);

  if (shownQuestions.length === 0 && selectedEntry === null) return null;

  return (
    <>
      {shownQuestions.length > 0 ? (
        <SidebarGroup className="shrink-0" data-sidebar-questions-section="true">
          <div className="flex items-center justify-between gap-1 px-2 pb-1">
            <button
              type="button"
              onClick={() => setCollapsed((value) => !value)}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-2xs font-semibold tracking-wider text-sidebar-muted-foreground uppercase hover:text-sidebar-foreground"
            >
              <ChevronDownIcon
                className={cn("size-3 shrink-0 transition-transform", isCollapsed && "-rotate-90")}
                aria-hidden
              />
              <span className="truncate">
                <T>Questions</T>
              </span>
              {!showResolved && !isSearching ? (
                <Badge variant="warning" size="sm">
                  {shownQuestions.length}
                </Badge>
              ) : (
                <span className="text-3xs tabular-nums text-muted-foreground">
                  {shownQuestions.length}
                </span>
              )}
            </button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setShowResolved((value) => !value)}
              aria-label={showResolved ? gt`Show open questions only` : gt`Show all questions`}
            >
              {showResolved ? <T>Open</T> : <T>All</T>}
            </Button>
          </div>

          {!isCollapsed ? (
            <SidebarMenu>
              {shownQuestions.map((entry) => {
                const { environmentId, question: record } = entry;
                const firstQuestion = record.questions[0];
                const key = `${environmentId}:${record.id}`;
                const assumedSummary =
                  record.status === "assumed" && firstQuestion && record.assumption
                    ? formatUserQuestionSelectionSummary(
                        record.assumption.selections[firstQuestion.id],
                      )
                    : "";
                return (
                  <SidebarMenuItem key={key}>
                    <SidebarMenuButton
                      size="sm"
                      className="h-auto items-start"
                      onClick={() => setSelectedQuestionKey(key)}
                    >
                      <span className="mt-1 shrink-0">
                        <QuestionStatusIcon status={record.status} />
                      </span>
                      <div className="min-w-0 flex-1 py-0.5">
                        <div className="flex items-center gap-1.5">
                          <span
                            className="min-w-0 flex-1 truncate text-xs font-medium text-sidebar-foreground"
                            dir={textDirection(firstQuestion?.header ?? "")}
                          >
                            {firstQuestion?.header ?? gt`Question`}
                          </span>
                          <QuestionCountdown
                            inactiveAt={record.status === "pending" ? record.inactiveAt : null}
                            className="px-0 py-0 text-3xs"
                          />
                          {record.questions.length > 1 ? (
                            <span className="shrink-0 text-3xs tabular-nums text-muted-foreground">
                              {record.questions.length}
                            </span>
                          ) : null}
                        </div>
                        <div
                          className="truncate text-2xs text-sidebar-muted-foreground"
                          dir={textDirection(firstQuestion?.question ?? "")}
                        >
                          {firstQuestion?.question}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1 truncate text-3xs text-muted-foreground">
                          <span className="truncate">{record.threadTitle ?? record.threadId}</span>
                          {assumedSummary ? (
                            <>
                              <span>·</span>
                              <span className="truncate text-info">
                                {gt`Assumed: ${{ choice: assumedSummary }}`}
                              </span>
                            </>
                          ) : null}
                        </div>
                      </div>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          ) : null}
        </SidebarGroup>
      ) : null}

      {selectedEntry !== null ? (
        <UserQuestionDetailDialog
          key={`${selectedEntry.environmentId}:${selectedEntry.question.id}`}
          target={{
            kind: "record",
            environmentId: selectedEntry.environmentId,
            question: selectedEntry.question,
            showThreadLink: true,
          }}
          onNavigateThread={() => {
            if (isMobile) setOpenMobile(false);
          }}
          onClose={() => setSelectedQuestionKey(null)}
        />
      ) : null}
    </>
  );
}
