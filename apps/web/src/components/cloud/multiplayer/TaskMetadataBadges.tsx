import {
  MAX_WORKSTREAM_TASK_PROJECT_REPOS,
  MAX_WORKSTREAM_TASK_TAGS,
  normalizeWorkstreamTaskProjectRepo,
  normalizeWorkstreamTaskTag,
  parseWorkstreamTaskTag,
} from "@t3tools/client-runtime/workstreams";
import { T, useGT, Var } from "gt-react";
import { CheckIcon, FolderGit2Icon, PlusIcon, TagIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";

export function TaskTagPill({
  tag,
  active = false,
  onClick,
  onRemove,
}: {
  readonly tag: string;
  readonly active?: boolean;
  readonly onClick?: () => void;
  readonly onRemove?: () => void;
}) {
  const gt = useGT();
  const parsed = parseWorkstreamTaskTag(tag);

  const labelContent =
    parsed.key !== null ? (
      <>
        <span
          className={cn(
            "px-1.5 py-0.5 font-mono text-3xs",
            active ? "bg-primary/15 text-primary" : "bg-muted/80 text-muted-foreground",
          )}
        >
          {parsed.key}
        </span>
        <span
          className={cn(
            "border-l px-1.5 py-0.5 text-3xs font-medium",
            active
              ? "border-primary/30 bg-primary/8 text-primary"
              : "border-border/70 bg-background/60 text-foreground/90",
          )}
        >
          {parsed.value}
        </span>
      </>
    ) : (
      <span
        className={cn(
          "px-1.5 py-0.5 text-3xs font-medium",
          active ? "text-primary" : "text-foreground/85",
        )}
      >
        {parsed.value}
      </span>
    );

  const pillClasses = cn(
    "inline-flex max-w-48 items-center overflow-hidden rounded-sm border leading-none",
    active ? "border-primary/45 bg-primary/8" : "border-border/80 bg-muted/40",
  );

  if (onRemove) {
    return (
      <span className={pillClasses} data-task-tag-pill={tag}>
        {onClick ? (
          <button
            type="button"
            onClick={onClick}
            className="inline-flex min-w-0 cursor-pointer items-center truncate hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {labelContent}
          </button>
        ) : (
          <span className="inline-flex min-w-0 items-center truncate">{labelContent}</span>
        )}
        <button
          type="button"
          onClick={onRemove}
          aria-label={gt`Remove tag ${{ tag }}`}
          className="inline-flex shrink-0 cursor-pointer items-center px-1 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <XIcon className="size-2.5" />
        </button>
      </span>
    );
  }

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        data-task-tag-pill={tag}
        aria-pressed={active}
        aria-label={active ? gt`Remove filter: ${{ tag }}` : gt`Filter by tag: ${{ tag }}`}
        className={cn(
          pillClasses,
          "cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          active ? "hover:border-primary/70" : "hover:border-foreground/30",
        )}
      >
        {labelContent}
      </button>
    );
  }

  return (
    <span className={pillClasses} data-task-tag-pill={tag}>
      {labelContent}
    </span>
  );
}

export function TaskProjectPill({
  repo,
  active = false,
  onClick,
  onRemove,
}: {
  readonly repo: string;
  readonly active?: boolean;
  readonly onClick?: () => void;
  readonly onRemove?: () => void;
}) {
  const gt = useGT();
  const baseClasses = cn(
    "inline-flex max-w-48 items-center gap-1 rounded-sm border px-1.5 py-0.5 font-mono text-3xs leading-none",
    active
      ? "border-primary/45 bg-primary/10 text-primary"
      : "border-border/80 bg-muted/35 text-muted-foreground",
  );

  if (onRemove) {
    return (
      <span className={baseClasses} data-task-project-pill={repo}>
        <FolderGit2Icon aria-hidden="true" className="size-2.5 shrink-0" />
        <span className="truncate">{repo}</span>
        <button
          type="button"
          onClick={onRemove}
          aria-label={gt`Remove project ${{ repo }}`}
          className="ml-0.5 inline-flex shrink-0 cursor-pointer rounded-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <XIcon className="size-2.5" />
        </button>
      </span>
    );
  }

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        data-task-project-pill={repo}
        aria-pressed={active}
        aria-label={
          active ? gt`Remove project filter: ${{ repo }}` : gt`Filter by project: ${{ repo }}`
        }
        className={cn(
          baseClasses,
          "cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          active
            ? "hover:border-primary/70 hover:bg-primary/15"
            : "hover:border-foreground/30 hover:text-foreground",
        )}
      >
        <FolderGit2Icon aria-hidden="true" className="size-2.5 shrink-0" />
        <span className="truncate">{repo}</span>
      </button>
    );
  }

  return (
    <span className={baseClasses} data-task-project-pill={repo}>
      <FolderGit2Icon aria-hidden="true" className="size-2.5 shrink-0" />
      <span className="truncate">{repo}</span>
    </span>
  );
}

export function TaskTagsEditorPopover({
  tags,
  suggestedTags,
  disabled = false,
  triggerLabel,
  triggerTestId,
  onChange,
}: {
  readonly tags: ReadonlyArray<string>;
  readonly suggestedTags: ReadonlyArray<string>;
  readonly disabled?: boolean;
  readonly triggerLabel?: "icon" | "full";
  readonly triggerTestId?: string;
  readonly onChange: (nextTags: ReadonlyArray<string>) => void | Promise<void>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [inputValue, setInputValue] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);

  const selectedLower = new Set(tags.map((tag) => tag.toLowerCase()));
  const atLimit = tags.length >= MAX_WORKSTREAM_TASK_TAGS;
  const quickPickTags = suggestedTags.filter((tag) => !selectedLower.has(tag.toLowerCase()));

  const handleAddTag = () => {
    const normalized = normalizeWorkstreamTaskTag(inputValue);
    if (!normalized) {
      setErrorText(gt`Use a freeform tag (e.g. security) or key:value (e.g. severity:high).`);
      return;
    }
    if (selectedLower.has(normalized.toLowerCase())) {
      setInputValue("");
      setErrorText(null);
      return;
    }
    if (atLimit) {
      setErrorText(gt`Up to ${{ max: MAX_WORKSTREAM_TASK_TAGS }} tags per task.`);
      return;
    }
    setInputValue("");
    setErrorText(null);
    void onChange([...tags, normalized]);
  };

  const handleToggleTag = (tag: string) => {
    const lower = tag.toLowerCase();
    if (selectedLower.has(lower)) {
      void onChange(tags.filter((entry) => entry.toLowerCase() !== lower));
      return;
    }
    if (atLimit) {
      setErrorText(gt`Up to ${{ max: MAX_WORKSTREAM_TASK_TAGS }} tags per task.`);
      return;
    }
    setErrorText(null);
    void onChange([...tags, tag]);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) {
          setInputValue("");
          setErrorText(null);
        }
      }}
    >
      <PopoverTrigger
        render={
          triggerLabel === "full" ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              disabled={disabled}
              data-task-tags-trigger={triggerTestId ?? "true"}
            >
              <TagIcon />
              {tags.length > 0 ? (
                <T>
                  Tags (<Var>{tags.length}</Var>)
                </T>
              ) : (
                <T>Add tags</T>
              )}
            </Button>
          ) : (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              disabled={disabled}
              data-task-tags-trigger={triggerTestId ?? "true"}
              aria-label={gt`Edit task tags`}
            >
              <TagIcon />
            </Button>
          )
        }
      />
      <PopoverPopup align="end" width="md" padding="compact">
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-1.5">
            <div className="min-w-0 flex-1">
              <Input
                size="compact"
                data-task-tag-input="true"
                aria-label={gt`Add tag or key:value`}
                placeholder={gt`tag or key:value…`}
                value={inputValue}
                disabled={disabled}
                onChange={(event) => {
                  setInputValue(event.target.value);
                  if (errorText) setErrorText(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.stopPropagation();
                    handleAddTag();
                  }
                }}
              />
            </div>
            <Button
              type="button"
              size="xs"
              disabled={disabled || inputValue.trim().length === 0}
              onClick={handleAddTag}
            >
              <PlusIcon />
              <T>Add</T>
            </Button>
          </div>
          {errorText ? <p className="text-2xs text-destructive">{errorText}</p> : null}
          {tags.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {tags.map((tag) => (
                <TaskTagPill key={tag} tag={tag} onRemove={() => handleToggleTag(tag)} />
              ))}
            </div>
          ) : null}
          {quickPickTags.length > 0 ? (
            <div className="flex flex-col gap-1 border-t border-border/70 pt-2">
              <span className="text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                <T>In this workstream</T>
              </span>
              <div className="flex max-h-32 flex-wrap gap-1 overflow-y-auto">
                {quickPickTags.map((tag) => (
                  <TaskTagPill key={tag} tag={tag} onClick={() => handleToggleTag(tag)} />
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function TaskProjectsEditorPopover({
  projectRepos,
  workstreamProjectRepos,
  localProjectRepos,
  disabled = false,
  triggerLabel,
  triggerTestId,
  onChange,
}: {
  readonly projectRepos: ReadonlyArray<string>;
  readonly workstreamProjectRepos: ReadonlyArray<string>;
  readonly localProjectRepos: ReadonlyArray<string>;
  readonly disabled?: boolean;
  readonly triggerLabel?: "icon" | "full";
  readonly triggerTestId?: string;
  readonly onChange: (nextRepos: ReadonlyArray<string>) => void | Promise<void>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [customRepo, setCustomRepo] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);

  const selectedLower = new Set(projectRepos.map((repo) => repo.toLowerCase()));
  const atLimit = projectRepos.length >= MAX_WORKSTREAM_TASK_PROJECT_REPOS;

  const seenOptions = new Set<string>();
  const options: Array<{ readonly repo: string; readonly inWorkstream: boolean }> = [];
  for (const repo of workstreamProjectRepos) {
    const lower = repo.toLowerCase();
    if (seenOptions.has(lower)) continue;
    seenOptions.add(lower);
    options.push({ repo, inWorkstream: true });
  }
  for (const repo of projectRepos) {
    const lower = repo.toLowerCase();
    if (seenOptions.has(lower)) continue;
    seenOptions.add(lower);
    options.push({ repo, inWorkstream: false });
  }
  for (const repo of localProjectRepos) {
    const lower = repo.toLowerCase();
    if (seenOptions.has(lower)) continue;
    seenOptions.add(lower);
    options.push({ repo, inWorkstream: false });
  }

  const handleToggleRepo = (repo: string) => {
    const lower = repo.toLowerCase();
    if (selectedLower.has(lower)) {
      void onChange(projectRepos.filter((entry) => entry.toLowerCase() !== lower));
      return;
    }
    if (atLimit) {
      setErrorText(gt`Up to ${{ max: MAX_WORKSTREAM_TASK_PROJECT_REPOS }} projects per task.`);
      return;
    }
    setErrorText(null);
    void onChange([...projectRepos, repo]);
  };

  const handleAddCustom = () => {
    const rawTrimmed = customRepo.trim();
    if (!rawTrimmed) return;
    if (rawTrimmed.toLowerCase() === "none") {
      setErrorText(gt`"none" is reserved for filtering unassigned tasks.`);
      return;
    }
    const clean = normalizeWorkstreamTaskProjectRepo(rawTrimmed);
    if (!clean) return;
    if (selectedLower.has(clean.toLowerCase())) {
      setCustomRepo("");
      setErrorText(null);
      return;
    }
    if (atLimit) {
      setErrorText(gt`Up to ${{ max: MAX_WORKSTREAM_TASK_PROJECT_REPOS }} projects per task.`);
      return;
    }
    setCustomRepo("");
    setErrorText(null);
    void onChange([...projectRepos, clean]);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) {
          setCustomRepo("");
          setErrorText(null);
        }
      }}
    >
      <PopoverTrigger
        render={
          triggerLabel === "full" ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              disabled={disabled}
              data-task-projects-trigger={triggerTestId ?? "true"}
            >
              <FolderGit2Icon />
              {projectRepos.length > 0 ? (
                <T>
                  Projects (<Var>{projectRepos.length}</Var>)
                </T>
              ) : (
                <T>Link projects</T>
              )}
            </Button>
          ) : (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              disabled={disabled}
              data-task-projects-trigger={triggerTestId ?? "true"}
              aria-label={gt`Edit task projects`}
            >
              <FolderGit2Icon />
            </Button>
          )
        }
      />
      <PopoverPopup align="end" width="md" padding="compact">
        <div className="flex flex-col gap-2">
          {options.length > 0 ? (
            <div className="flex max-h-44 flex-col gap-0.5 overflow-y-auto">
              {options.map((option) => {
                const isSelected = selectedLower.has(option.repo.toLowerCase());
                return (
                  <button
                    key={option.repo}
                    type="button"
                    disabled={disabled}
                    onClick={() => handleToggleRepo(option.repo)}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-xs text-foreground transition-colors hover:bg-accent"
                  >
                    <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
                      {isSelected ? (
                        <CheckIcon className="size-3.5 text-primary" />
                      ) : (
                        <FolderGit2Icon className="size-3.5 text-muted-foreground" />
                      )}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{option.repo}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
          <div className="flex items-center gap-1.5">
            <div className="min-w-0 flex-1">
              <Input
                size="compact"
                data-task-project-input="true"
                aria-label={gt`Add project repo`}
                placeholder={gt`owner/repo`}
                value={customRepo}
                disabled={disabled}
                onChange={(event) => {
                  setCustomRepo(event.target.value);
                  if (errorText) setErrorText(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.stopPropagation();
                    handleAddCustom();
                  }
                }}
              />
            </div>
            <Button
              type="button"
              size="xs"
              disabled={disabled || customRepo.trim().length === 0}
              onClick={handleAddCustom}
            >
              <PlusIcon />
              <T>Add</T>
            </Button>
          </div>
          {errorText ? <p className="text-2xs text-destructive">{errorText}</p> : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
