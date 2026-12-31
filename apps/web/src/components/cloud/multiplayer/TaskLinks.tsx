import { isOptimisticWorkstreamItemId } from "@t3tools/client-runtime/workstreams";
import {
  TASK_RELATIONS,
  type TaskRelation,
  type WorkstreamTaskLink,
} from "@t3tools/contracts/workstreams";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CheckIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import type { WorkstreamItemRecord } from "./multiplayerApi";
import { useWorkstreamItems } from "./multiplayerLiveStore";
import { WorkstreamMarkdown } from "./WorkstreamMarkdown";

function Relation({ relation }: { readonly relation: WorkstreamTaskLink["relation"] }) {
  switch (relation) {
    case "blocks":
      return <T>Blocks</T>;
    case "blocked_by":
      return <T>Blocked by</T>;
    case "related":
      return <T>Related to</T>;
    case "mentioned_by":
      return <T>Linked from</T>;
    case "mentions":
      return null;
  }
}

export function TaskLinks({
  links,
  disabled,
  onRemove,
}: {
  readonly links: readonly WorkstreamTaskLink[];
  readonly disabled: boolean;
  readonly onRemove: (id: string, relation: TaskRelation) => void;
}) {
  const gt = useGT();
  const visible = links.filter((link) => link.relation !== "mentions");
  if (!visible.length) return null;
  return (
    <div className="flex flex-col items-start gap-0.5">
      {visible.map(({ relation, taskId, title, workstreamId, done }) => (
        <div
          key={relation + taskId}
          className="flex max-w-full items-center gap-1.5 text-xs text-muted-foreground"
        >
          <span
            className={cn(
              "shrink-0",
              relation === "blocked_by" && !done && "font-medium text-warning-foreground",
            )}
          >
            <Relation relation={relation} />
          </span>
          <Link
            to="/workstreams/$workstreamId"
            params={{ workstreamId }}
            search={{ item: taskId }}
            className={cn(
              "truncate text-primary hover:underline",
              done && "text-muted-foreground line-through",
            )}
          >
            <WorkstreamMarkdown text={title} inline inert />
          </Link>
          {relation !== "mentioned_by" && relation !== "mentions" ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              disabled={disabled}
              aria-label={gt`Unlink ${{ title }}`}
              onClick={() => onRemove(taskId, relation)}
            >
              <XIcon />
            </Button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function TaskLinkDialog({
  item,
  disabled,
  onLink,
  onClose,
}: {
  readonly item: WorkstreamItemRecord;
  readonly disabled: boolean;
  readonly onLink: (id: string, relation: TaskRelation) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const items = useWorkstreamItems();
  const [query, setQuery] = useState("");
  const [relation, setRelation] = useState<TaskRelation>("related");
  const search = query.trim().toLowerCase();
  const candidates = Array.from(items.values())
    .filter(
      ({ item: other, workstreamTitle }) =>
        other.kind === "task" &&
        other.id !== item.id &&
        !isOptimisticWorkstreamItemId(other.id) &&
        (!search || `${other.title} ${workstreamTitle} ${other.id}`.toLowerCase().includes(search)),
    )
    .sort(
      (a, b) =>
        Number(b.workstreamId === item.workstreamId) -
          Number(a.workstreamId === item.workstreamId) ||
        Number(a.item.status === "done") - Number(b.item.status === "done"),
    )
    .slice(0, 50);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Link task</T>
          </DialogTitle>
          <DialogDescription>
            <WorkstreamMarkdown text={item.title} inline inert />
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3">
            <div className="flex flex-wrap gap-1 rounded-lg bg-muted p-1">
              {TASK_RELATIONS.map((value) => (
                <Button
                  key={value}
                  type="button"
                  className="flex-1"
                  size="sm"
                  aria-pressed={value === relation}
                  variant={value === relation ? "outline" : "ghost-muted"}
                  onClick={() => setRelation(value)}
                >
                  <Relation relation={value} />
                </Button>
              ))}
            </div>
            <Input
              aria-label={gt`Search tasks`}
              placeholder={gt`Search tasks`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <div className="max-h-[min(18rem,40dvh)] overflow-y-auto">
              {candidates.length ? (
                candidates.map(({ item: other, workstreamTitle }) => {
                  const linked = item.links?.some(
                    (link) => link.taskId === other.id && link.relation === relation,
                  );
                  return (
                    <Button
                      key={other.id}
                      type="button"
                      variant="ghost"
                      disabled={disabled || linked}
                      size="multiline"
                      className="w-full justify-start text-left"
                      onClick={() => onLink(other.id, relation)}
                    >
                      <span className="min-w-0 flex-1">
                        <span
                          className={cn(
                            "block truncate",
                            other.status === "done" && "line-through",
                          )}
                        >
                          <WorkstreamMarkdown text={other.title} inline inert />
                        </span>
                        <span className="block truncate text-xs font-normal text-muted-foreground">
                          {workstreamTitle}
                        </span>
                      </span>
                      {linked ? <CheckIcon /> : null}
                    </Button>
                  );
                })
              ) : (
                <p className="p-3 text-center text-sm text-muted-foreground">
                  <T>No matching tasks</T>
                </p>
              )}
            </div>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
