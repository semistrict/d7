import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { LayersIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { createWorkstream, type WorkstreamTemplate } from "~/lib/workstreamsApi";
import { useProjects } from "~/state/entities";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Spinner } from "../../ui/spinner";
import { Textarea } from "../../ui/textarea";
import { toastManager } from "../../ui/toast";
import { applyWorkstreamDetail } from "./workstreamsLiveStore";

interface StarterItem {
  readonly id: string;
  readonly title: string;
}

interface TemplatePreset {
  readonly id: WorkstreamTemplate;
  readonly label: string;
  readonly tasks: ReadonlyArray<string>;
  readonly checks: ReadonlyArray<string>;
}

const TEMPLATE_PRESETS: ReadonlyArray<TemplatePreset> = [
  {
    id: "feature",
    label: msg("Feature Build"),
    tasks: [
      msg("Define scope, interfaces, and edge cases"),
      msg("Implement core changes across affected modules"),
      msg("Wire UI surfaces and end-to-end flows"),
    ],
    checks: [
      msg("Typecheck, lint, and unit tests pass"),
      msg("Primary user flow verified end-to-end"),
    ],
  },
  {
    id: "migration",
    label: msg("Migration"),
    tasks: [
      msg("Audit existing usage and compatibility constraints"),
      msg("Roll out new implementation with safe fallback"),
      msg("Remove legacy code paths and update docs"),
    ],
    checks: [
      msg("Zero regression on existing data and APIs"),
      msg("Rollback path documented and tested"),
    ],
  },
  {
    id: "bug_sweep",
    label: msg("Bug / CVE Sweep"),
    tasks: [
      msg("Reproduce failure cases and map affected call sites"),
      msg("Patch root causes across team threads"),
      msg("Verify fix coverage across edge cases"),
    ],
    checks: [
      msg("All reproduction cases pass cleanly"),
      msg("No newly introduced lint or type regressions"),
    ],
  },
  {
    id: "research",
    label: msg("Research & Discovery"),
    tasks: [
      msg("Survey codebase, dependencies, and constraints"),
      msg("Compare candidate approaches and tradeoffs"),
      msg("Write recommendation and next-step plan"),
    ],
    checks: [
      msg("Findings backed by primary code or benchmark evidence"),
      msg("Open questions and decision criteria recorded"),
    ],
  },
  {
    id: "custom",
    label: msg("Custom"),
    tasks: [],
    checks: [],
  },
];

const NO_PROJECT_VALUE = "__none__";

let starterCounter = 0;
function makeStarterItems(
  titles: ReadonlyArray<string>,
  resolve: (message: string) => string,
): ReadonlyArray<StarterItem> {
  return titles.map((entry) => {
    starterCounter += 1;
    return { id: `starter_${starterCounter}`, title: resolve(entry) };
  });
}

export function NewWorkstreamDialog({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const projects = useProjects().filter((project) => !project.isScratch);

  const [template, setTemplate] = useState<WorkstreamTemplate>("feature");
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [projectId, setProjectId] = useState<string>(() => projects[0]?.id ?? NO_PROJECT_VALUE);
  const [defaultBranch, setDefaultBranch] = useState("main");
  const [tasks, setTasks] = useState<ReadonlyArray<StarterItem>>(() =>
    makeStarterItems(TEMPLATE_PRESETS[0]!.tasks, m),
  );
  const [checks, setChecks] = useState<ReadonlyArray<StarterItem>>(() =>
    makeStarterItems(TEMPLATE_PRESETS[0]!.checks, m),
  );
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newCheckTitle, setNewCheckTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const selectTemplate = (nextTemplate: WorkstreamTemplate) => {
    setTemplate(nextTemplate);
    const preset = TEMPLATE_PRESETS.find((entry) => entry.id === nextTemplate);
    if (!preset) return;
    setTasks(makeStarterItems(preset.tasks, m));
    setChecks(makeStarterItems(preset.checks, m));
  };

  const resetForm = () => {
    const defaultPreset = TEMPLATE_PRESETS[0]!;
    setTemplate("feature");
    setTitle("");
    setGoal("");
    setProjectId(projects[0]?.id ?? NO_PROJECT_VALUE);
    setDefaultBranch("main");
    setTasks(makeStarterItems(defaultPreset.tasks, m));
    setChecks(makeStarterItems(defaultPreset.checks, m));
    setNewTaskTitle("");
    setNewCheckTitle("");
  };

  const addStarterTask = () => {
    const trimmed = newTaskTitle.trim();
    if (!trimmed) return;
    starterCounter += 1;
    setTasks([...tasks, { id: `starter_${starterCounter}`, title: trimmed }]);
    setNewTaskTitle("");
  };

  const addStarterCheck = () => {
    const trimmed = newCheckTitle.trim();
    if (!trimmed) return;
    starterCounter += 1;
    setChecks([...checks, { id: `starter_${starterCounter}`, title: trimmed }]);
    setNewCheckTitle("");
  };

  const handleSubmit = async () => {
    const trimmedTitle = title.trim();
    if (!trimmedTitle || submitting) return;
    setSubmitting(true);
    const trimmedGoal = goal.trim();
    const result = await createWorkstream({
      title: trimmedTitle,
      ...(trimmedGoal ? { goal: trimmedGoal } : {}),
      template,
      projectId: projectId === NO_PROJECT_VALUE ? null : projectId,
      defaultBranch: defaultBranch.trim() || null,
      initialTasks: tasks
        .map((item) => item.title.trim())
        .filter(Boolean)
        .map((itemTitle) => ({ title: itemTitle })),
      initialChecks: checks
        .map((item) => item.title.trim())
        .filter(Boolean)
        .map((itemTitle) => ({ title: itemTitle })),
    });
    setSubmitting(false);

    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not create workstream`,
        description: result.error,
      });
      return;
    }

    applyWorkstreamDetail(result.data);
    resetForm();
    onOpenChange(false);
    void navigate({
      to: "/workstreams/$workstreamId",
      params: { workstreamId: result.data.workstream.id },
    });
  };

  const selectedProjectLabel =
    projectId === NO_PROJECT_VALUE
      ? gt`No project`
      : (projects.find((project) => project.id === projectId)?.title ?? gt`Select project`);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          onOpenChange(false);
        }
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <LayersIcon className="size-4 text-muted-foreground" />
              <T>New Workstream</T>
            </span>
          </DialogTitle>
          <DialogDescription>
            <T>
              A shared team room for your teammates&apos; threads, living brief, plan, and
              validation checks.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                <T>Template</T>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {TEMPLATE_PRESETS.map((preset) => (
                  <Button
                    key={preset.id}
                    size="xs"
                    variant={template === preset.id ? "default" : "outline"}
                    onClick={() => selectTemplate(preset.id)}
                  >
                    {m(preset.label)}
                  </Button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="new-workstream-title"
                className="block text-xs font-medium text-muted-foreground"
              >
                <T>Title</T>
              </label>
              <Input
                id="new-workstream-title"
                size="sm"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder={gt`e.g. OAuth2 session migration`}
                autoFocus
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="new-workstream-goal"
                className="block text-xs font-medium text-muted-foreground"
              >
                <T>Goal</T>
              </label>
              <Textarea
                id="new-workstream-goal"
                size="sm"
                rows={2}
                value={goal}
                onChange={(event) => setGoal(event.target.value)}
                placeholder={gt`What does done look like for this workstream?`}
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-muted-foreground">
                  <T>Project</T>
                </div>
                <Select
                  value={projectId}
                  onValueChange={(value) => {
                    if (typeof value === "string") setProjectId(value);
                  }}
                >
                  <SelectTrigger size="sm">
                    <SelectValue>{selectedProjectLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={NO_PROJECT_VALUE}>
                      <T>No project</T>
                    </SelectItem>
                    {projects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="new-workstream-branch"
                  className="block text-xs font-medium text-muted-foreground"
                >
                  <T>Default Branch</T>
                </label>
                <Input
                  id="new-workstream-branch"
                  size="sm"
                  font="mono"
                  value={defaultBranch}
                  onChange={(event) => setDefaultBranch(event.target.value)}
                  placeholder="main"
                />
              </div>
            </div>

            <div className="space-y-2">
              <div className="text-xs font-medium text-muted-foreground">
                <T>Starter Tasks</T>
              </div>
              {tasks.length > 0 ? (
                <div className="space-y-1.5">
                  {tasks.map((item) => (
                    <div key={item.id} className="flex items-center gap-1.5">
                      <Input
                        size="compact"
                        value={item.title}
                        onChange={(event) => {
                          const nextVal = event.target.value;
                          setTasks(
                            tasks.map((entry) =>
                              entry.id === item.id ? { ...entry, title: nextVal } : entry,
                            ),
                          );
                        }}
                      />
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt`Remove task`}
                        onClick={() => setTasks(tasks.filter((entry) => entry.id !== item.id))}
                      >
                        <Trash2Icon />
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}
              <div className="flex items-center gap-1.5">
                <Input
                  size="compact"
                  value={newTaskTitle}
                  onChange={(event) => setNewTaskTitle(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addStarterTask();
                    }
                  }}
                  placeholder={gt`Add a starter task…`}
                />
                <Button
                  size="xs"
                  variant="outline"
                  onClick={addStarterTask}
                  disabled={!newTaskTitle.trim()}
                >
                  <PlusIcon />
                  <T>Add</T>
                </Button>
              </div>
            </div>

            <div className="space-y-2">
              <div className="text-xs font-medium text-muted-foreground">
                <T>Validation Contract</T>
              </div>
              {checks.length > 0 ? (
                <div className="space-y-1.5">
                  {checks.map((item) => (
                    <div key={item.id} className="flex items-center gap-1.5">
                      <Input
                        size="compact"
                        value={item.title}
                        onChange={(event) => {
                          const nextVal = event.target.value;
                          setChecks(
                            checks.map((entry) =>
                              entry.id === item.id ? { ...entry, title: nextVal } : entry,
                            ),
                          );
                        }}
                      />
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt`Remove check`}
                        onClick={() => setChecks(checks.filter((entry) => entry.id !== item.id))}
                      >
                        <Trash2Icon />
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}
              <div className="flex items-center gap-1.5">
                <Input
                  size="compact"
                  value={newCheckTitle}
                  onChange={(event) => setNewCheckTitle(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addStarterCheck();
                    }
                  }}
                  placeholder={gt`Add an acceptance check…`}
                />
                <Button
                  size="xs"
                  variant="outline"
                  onClick={addStarterCheck}
                  disabled={!newCheckTitle.trim()}
                >
                  <PlusIcon />
                  <T>Add</T>
                </Button>
              </div>
            </div>
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            onClick={() => void handleSubmit()}
            disabled={submitting || !title.trim()}
          >
            {submitting ? <Spinner size="xs" /> : null}
            <T>Create Workstream</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
