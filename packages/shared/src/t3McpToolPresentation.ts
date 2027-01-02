export type T3McpToolLogo = "t3-code";

export interface T3McpToolPresentation {
  readonly displayName: string;
  readonly logo: T3McpToolLogo;
}

export type T3McpToolSummaryAction =
  | "capabilities"
  | "delegate"
  | "task-status"
  | "task-cancel"
  | "schedule-run"
  | "schedule-create"
  | "schedule-list"
  | "schedule-update"
  | "schedule-delete"
  | "thread-create"
  | "thread-list"
  | "thread-read"
  | "thread-send"
  | "thread-wait"
  | "thread-interrupt"
  | "workflow-stop"
  | "background-wait"
  | "thread-configuration"
  | "thread-configure"
  | "thread-fork"
  | "thread-merge"
  | "thread-search"
  | "thread-transfers"
  | "thread-organize"
  | "thread-update"
  | "queue-list"
  | "queue-read"
  | "queue-edit"
  | "queue-cancel"
  | "queue-reorder"
  | "queue-steer"
  | "question-list"
  | "question-read"
  | "question-respond"
  | "secret-request"
  | "worktree-handoff"
  | "worktree-list"
  | "worktree-status"
  | "project-list"
  | "project-read"
  | "project-create"
  | "project-update"
  | "project-delete"
  | "project-clone"
  | "environment-read"
  | "environment-links"
  | "environment-link"
  | "environment-unlink"
  | "environment-update"
  | "theme-read"
  | "theme-set"
  | "widget-set"
  | "widget-list"
  | "widget-delete"
  | "side-panel-read"
  | "side-panel-use"
  | "terminal-read"
  | "terminal-use"
  | "mcp-server-list"
  | "mcp-server-update"
  | "mcp-server-remove"
  | "attachment-prepare"
  | "attachment-discard"
  | "attachment-send"
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "watch-pr"
  | "unwatch-pr"
  | "write-pr-guides"
  | "read-pr-guide"
  | "list-issues"
  | "read-issue"
  | "create-issue"
  | "comment-issue"
  | "set-issue-state"
  | "link-issue"
  | "unlink-issue"
  | "list-thread-issues"
  | "read-pr"
  | "list-repo-prs"
  | "search-repo-prs"
  | "create-pr"
  | "update-pr"
  | "respond-pr"
  | "merge-pr"
  | "review-pr"
  | "ci-logs"
  | "ci-rerun"
  | "browser"
  | "device"
  | "html-preview"
  | "html-render"
  | "send-to-user"
  | "message-reply"
  | "feedback"
  | "tool-search"
  | "workstream-read"
  | "workstream-write"
  | "workstream-task"
  | "cloud-review-read"
  | "cloud-review-write";

export interface T3McpToolDefinition {
  readonly displayName: string;
  readonly labels: readonly [action: string, running: string, completed: string, detail: string];
  readonly icon: "t3-code" | "browser" | "device" | "pull-request";
  readonly summaryAction: T3McpToolSummaryAction;
}

function tool(
  labels: T3McpToolDefinition["labels"],
  summaryAction: T3McpToolSummaryAction,
  icon: T3McpToolDefinition["icon"] = "t3-code",
  displayName = `${labels[0]} ${labels[3]}`,
): T3McpToolDefinition {
  return { displayName, labels, icon, summaryAction };
}

// Codex registers "t3-code-direct" for T3 tools kept out of Code Mode.
const T3_MCP_SERVER_ALIASES = new Set([
  "t3-code",
  "t3_code",
  "t3code",
  "t3-code-direct",
  "t3_code_direct",
]);
// Shared Antigravity processes disambiguate each session's `t3-code` server as `t3-code_<8hex>`.
const T3_MCP_HASHED_SERVER_PATTERN = /^t3[-_]?code_[0-9a-f]{8}$/i;

// `server: null` removes the server, so that call reads as a removal.
const MCP_SERVER_REMOVE = tool(
  ["Remove", "Removing", "Removed", "an MCP server"],
  "mcp-server-remove",
);

const PULL_REQUEST_SEARCH = tool(
  ["Search", "Searching", "Searched", "pull requests"],
  "search-repo-prs",
  "pull-request",
);

const T3_MCP_TOOL_DEFINITIONS = {
  link_pull_request: tool(
    ["Link", "Linking", "Linked", "a pull request"],
    "link-pr",
    "pull-request",
  ),
  link_pull_requests: tool(
    ["Link", "Linking", "Linked", "pull requests"],
    "link-pr",
    "pull-request",
  ),
  unlink_pull_request: tool(
    ["Unlink", "Unlinking", "Unlinked", "a pull request"],
    "unlink-pr",
    "pull-request",
  ),
  unlink_pull_requests: tool(
    ["Unlink", "Unlinking", "Unlinked", "pull requests by state"],
    "unlink-pr",
    "pull-request",
  ),
  list_thread_pull_requests: tool(
    ["Check", "Checking", "Checked", "linked pull requests"],
    "list-prs",
    "pull-request",
  ),
  watch_pull_request: tool(
    ["Watch", "Watching", "Watching", "a pull request"],
    "watch-pr",
    "pull-request",
  ),
  unwatch_pull_request: tool(
    ["Stop watching", "Unwatching", "Stopped watching", "a pull request"],
    "unwatch-pr",
    "pull-request",
  ),
  write_pull_request_guides: tool(
    ["Write", "Writing", "Started writing", "review guides"],
    "write-pr-guides",
    "pull-request",
  ),
  read_pull_request_guide: tool(
    ["Read", "Reading", "Read", "a review guide"],
    "read-pr-guide",
    "pull-request",
  ),
  list_issues: tool(["List", "Listing", "Listed", "issues"], "list-issues"),
  read_issue: tool(["Read", "Reading", "Read", "an issue"], "read-issue"),
  create_issue: tool(["File", "Filing", "Filed", "an issue"], "create-issue"),
  comment_on_issue: tool(
    ["Comment on", "Commenting on", "Commented on", "an issue"],
    "comment-issue",
  ),
  set_issue_state: tool(["Change", "Changing", "Changed", "an issue's state"], "set-issue-state"),
  link_issue: tool(["Link", "Linking", "Linked", "an issue"], "link-issue"),
  unlink_issue: tool(["Unlink", "Unlinking", "Unlinked", "an issue"], "unlink-issue"),
  list_thread_issues: tool(["Check", "Checking", "Checked", "linked issues"], "list-thread-issues"),
  pull_request_read: tool(["Read", "Reading", "Read", "a pull request"], "read-pr", "pull-request"),
  pull_request_list: tool(
    ["List", "Listing", "Listed", "pull requests"],
    "list-repo-prs",
    "pull-request",
  ),
  pull_request_create: tool(
    ["Open", "Opening", "Opened", "a pull request"],
    "create-pr",
    "pull-request",
  ),
  pull_request_update: tool(
    ["Update", "Updating", "Updated", "a pull request"],
    "update-pr",
    "pull-request",
  ),
  pull_request_respond: tool(
    ["Respond", "Responding", "Responded", "on a pull request"],
    "respond-pr",
    "pull-request",
  ),
  pull_request_review: tool(
    ["Review", "Reviewing", "Reviewed", "a pull request"],
    "review-pr",
    "pull-request",
  ),
  ci_logs: tool(["Read", "Reading", "Read", "CI logs"], "ci-logs", "pull-request"),
  ci_rerun: tool(["Re-run", "Re-running", "Re-ran", "CI"], "ci-rerun", "pull-request"),
  pull_request_merge: tool(
    ["Merge", "Merging", "Merged", "a pull request"],
    "merge-pr",
    "pull-request",
  ),
  orchestrator_capabilities: tool(
    ["Get", "Getting", "Got", "orchestration capabilities"],
    "capabilities",
  ),
  delegate_task: tool(["Delegate", "Delegating", "Delegated", "a child task"], "delegate"),
  task_status: tool(["Get", "Getting", "Got", "delegated task status"], "task-status"),
  task_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a delegated task"],
    "task-cancel",
  ),
  schedule_task: tool(["Schedule", "Scheduling", "Scheduled", "a task"], "schedule-create"),
  list_scheduled_tasks: tool(["List", "Listing", "Listed", "scheduled tasks"], "schedule-list"),
  update_scheduled_task: tool(
    ["Update", "Updating", "Updated", "a scheduled task"],
    "schedule-update",
  ),
  delete_scheduled_task: tool(
    ["Delete", "Deleting", "Requested deletion of", "a scheduled task"],
    "schedule-delete",
  ),
  request_secret: tool(["Ask for", "Asking for", "Asked for", "a secret"], "secret-request"),
  ask_user_question: tool(["Ask", "Asking", "Asked", "the user a question"], "question-respond"),
  record_question_assumption: tool(
    ["Record", "Recording", "Recorded", "a question assumption"],
    "question-respond",
  ),
  keep_question_open: tool(
    ["Keep", "Keeping", "Kept", "a question open for the user"],
    "question-respond",
  ),
  create_threads: tool(["Create", "Creating", "Created", "D7 threads"], "thread-create"),
  t3_thread_start: tool(["Start", "Starting", "Started", "a D7 thread"], "thread-create"),
  t3_thread_list: tool(["List", "Listing", "Listed", "D7 threads"], "thread-list"),
  t3_thread_read: tool(["Read", "Reading", "Read", "a D7 thread"], "thread-read"),
  t3_thread_send: tool(["Send", "Sending", "Sent", "to a D7 thread"], "thread-send"),
  t3_thread_ask: tool(["Ask", "Asking", "Asked", "a D7 thread"], "thread-send"),
  t3_thread_answer: tool(["Answer", "Answering", "Answered", "a D7 thread"], "thread-send"),
  t3_thread_wait: tool(["Wait", "Waiting", "Waited", "for a D7 thread"], "thread-wait"),
  t3_workflow_stop: tool(
    ["Stop", "Stopping", "Requested a stop for", "a workflow"],
    "workflow-stop",
  ),
  d7_select: tool(["Update", "Updating", "Updated", "watches"], "thread-wait"),
  t3_background_wait: tool(
    ["Update", "Updating", "Updated", "background waits"],
    "background-wait",
  ),
  t3_thread_interrupt: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a D7 thread"],
    "thread-interrupt",
  ),
  t3_thread_force_stop: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a D7 thread"],
    "thread-interrupt",
  ),
  t3_worktree_handoff: tool(
    ["Hand off", "Handing off", "Handed off", "thread to a git worktree"],
    "worktree-handoff",
  ),
  t3_worktree_status: tool(["Get", "Getting", "Got", "thread worktree status"], "worktree-status"),
  preview_status: tool(["Get", "Getting", "Got", "preview browser status"], "browser", "browser"),
  preview_open: tool(
    ["Open", "Opening", "Opened", "a page in the preview browser"],
    "browser",
    "browser",
  ),
  preview_navigate: tool(
    ["Navigate", "Navigating", "Navigated", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_dialog: tool(
    ["Respond", "Responding", "Responded", "to a preview browser dialog"],
    "browser",
    "browser",
  ),
  preview_snapshot: tool(
    ["Take a snapshot of", "Taking a snapshot of", "Took a snapshot of", "the preview page"],
    "browser",
    "browser",
    "Snapshot the preview page",
  ),
  preview_act: tool(["Use", "Using", "Used", "the preview browser"], "browser", "browser"),
  preview_click: tool(
    ["Click", "Clicking", "Clicked", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_press: tool(
    ["Press", "Pressing", "Pressed", "a key in the preview browser"],
    "browser",
    "browser",
  ),
  preview_type: tool(["Type", "Typing", "Typed", "in the preview browser"], "browser", "browser"),
  preview_hover: tool(
    ["Hover", "Hovering", "Hovered", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_select: tool(
    ["Choose", "Choosing", "Chose", "an option in the preview browser"],
    "browser",
    "browser",
  ),
  preview_drag: tool(
    ["Drag", "Dragging", "Dragged", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_upload: tool(
    ["Upload", "Uploading", "Uploaded", "files to the preview browser"],
    "browser",
    "browser",
  ),
  preview_scroll: tool(
    ["Scroll", "Scrolling", "Scrolled", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_resize: tool(
    ["Resize", "Resizing", "Resized", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_evaluate: tool(
    ["Evaluate", "Evaluating", "Evaluated", "script in the preview browser"],
    "browser",
    "browser",
  ),
  preview_wait_for: tool(
    ["Wait", "Waiting", "Waited", "for the preview page"],
    "browser",
    "browser",
  ),
  preview_set_appearance: tool(
    ["Set", "Setting", "Set", "preview browser appearance"],
    "browser",
    "browser",
  ),
  preview_recording_start: tool(
    ["Start", "Starting", "Started", "recording the preview browser"],
    "browser",
    "browser",
  ),
  preview_recording_stop: tool(
    ["Stop", "Stopping", "Stopped", "recording the preview browser"],
    "browser",
    "browser",
  ),
  device_list: tool(["List", "Listing", "Listed", "simulators and emulators"], "device", "device"),
  device_open: tool(
    ["Open", "Opening", "Opened", "a device in the Device panel"],
    "device",
    "device",
  ),
  device_screenshot: tool(
    ["Take a screenshot of", "Taking a screenshot of", "Took a screenshot of", "the device"],
    "device",
    "device",
  ),
  device_close: tool(["Close", "Closing", "Closed", "a device"], "device", "device"),
  run_scheduled_task_now: tool(
    ["Run", "Running", "Requested a run of", "a scheduled task"],
    "schedule-run",
  ),
  t3_queue: tool(["Manage", "Managing", "Managed", "queued messages"], "queue-edit"),
  t3_pending_request: tool(
    ["Handle", "Handling", "Handled", "pending questions"],
    "question-respond",
  ),
  t3_workflow: tool(["Use", "Using", "Used", "workflow runs"], "thread-send"),
  t3_submit_output: tool(["Submit", "Submitting", "Submitted", "the result"], "thread-send"),
  t3_queue_list: tool(["List", "Listing", "Listed", "queued messages"], "queue-list"),
  t3_queue_read: tool(["Read", "Reading", "Read", "a queued message"], "queue-read"),
  t3_queue_edit: tool(["Edit", "Editing", "Edited", "a queued message"], "queue-edit"),
  t3_queue_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a queued run"],
    "queue-cancel",
  ),
  t3_queue_reorder: tool(["Reorder", "Reordering", "Reordered", "a queued run"], "queue-reorder"),
  t3_queue_promote_to_steer: tool(
    ["Steer with", "Steering with", "Requested steering with", "a queued message"],
    "queue-steer",
  ),
  t3_pending_request_list: tool(
    ["List", "Listing", "Listed", "pending questions"],
    "question-list",
  ),
  t3_pending_request_read: tool(["Read", "Reading", "Read", "pending questions"], "question-read"),
  t3_pending_request_respond: tool(
    ["Answer", "Answering", "Answered", "pending questions"],
    "question-respond",
  ),
  t3_thread_configuration: tool(
    ["Read", "Reading", "Read", "thread configuration"],
    "thread-configuration",
  ),
  t3_thread_configure: tool(["Use", "Using", "Used", "thread model settings"], "thread-configure"),
  t3_thread_transfer: tool(["Use", "Using", "Used", "thread transfers"], "thread-fork"),
  t3_thread_fork: tool(["Fork", "Forking", "Requested a fork of", "this thread"], "thread-fork"),
  t3_thread_merge_back: tool(
    ["Merge", "Merging", "Requested a merge of", "thread context"],
    "thread-merge",
  ),
  t3_thread_search: tool(["Search", "Searching", "Searched", "thread content"], "thread-search"),
  t3_thread_transfers: tool(["Read", "Reading", "Read", "thread transfers"], "thread-transfers"),
  t3_thread_organize: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  t3_thread_group: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  t3_mcp_events: tool(["Manage", "Managing", "Managed", "MCP events"], "thread-wait"),
  t3_thread_identity: tool(["Set", "Setting", "Set", "persistent agent identity"], "thread-update"),
  t3_thread_watch: tool(["Watch", "Watching", "Watching", "D7 threads"], "thread-wait"),
  t3_thread_unwatch: tool(
    ["Stop watching", "Unwatching", "Stopped watching", "D7 threads"],
    "thread-wait",
  ),
  t3_thread_update: tool(["Update", "Updating", "Updated", "D7 thread metadata"], "thread-update"),
  t3_worktree_list: tool(["List", "Listing", "Listed", "workspace branches"], "worktree-list"),
  t3_preview_list: tool(["List", "Listing", "Listed", "preview tabs"], "browser", "browser"),
  t3_preview_close: tool(["Close", "Closing", "Closed", "a preview tab"], "browser", "browser"),
  t3_environment_read: tool(
    ["Read", "Reading", "Read", "environment preferences"],
    "environment-read",
  ),
  t3_thread_handoff: tool(
    ["Ask", "Asking", "Asked", "to move this thread to another environment"],
    "thread-update",
  ),
  t3_environment_links: tool(
    ["List", "Listing", "Listed", "linked environments"],
    "environment-links",
  ),
  t3_environment_link: tool(
    ["Ask to link", "Asking to link", "Asked to link", "an environment"],
    "environment-link",
  ),
  t3_environment_unlink: tool(
    ["Forget", "Forgetting", "Forgot", "a linked environment"],
    "environment-unlink",
  ),
  t3_environment_preferences_update: tool(
    ["Update", "Updating", "Updated", "environment preferences"],
    "environment-update",
  ),
  t3_theme_read: tool(["Read", "Reading", "Read", "themes"], "theme-read"),
  t3_theme_set: tool(["Set", "Setting", "Set", "the theme"], "theme-set"),
  t3_widget_set: tool(["Set", "Setting", "Set", "a Home Screen widget"], "widget-set"),
  t3_widget_list: tool(["List", "Listing", "Listed", "Home Screen widgets"], "widget-list"),
  t3_widget_delete: tool(
    ["Delete", "Deleting", "Deleted", "a Home Screen widget"],
    "widget-delete",
  ),
  side_panel_list: tool(["List", "Listing", "Listed", "side panels"], "side-panel-read"),
  side_panel_open: tool(["Open", "Opening", "Opened", "a side panel"], "side-panel-use"),
  side_panel_add: tool(["Add", "Adding", "Added", "a side panel"], "side-panel-use"),
  side_panel_call: tool(["Use", "Using", "Used", "a side panel"], "side-panel-use"),
  side_panel_remove: tool(["Remove", "Removing", "Removed", "a side panel"], "side-panel-use"),
  flamingo_search: tool(["Find", "Finding", "Found", "Flamingo tools"], "side-panel-read"),
  flamingo_call: tool(["Use", "Using", "Used", "Flamingo"], "side-panel-use"),
  terminal_list: tool(["List", "Listing", "Listed", "terminals"], "terminal-read"),
  terminal_read: tool(["Read", "Reading", "Read", "a terminal"], "terminal-read"),
  terminal_open: tool(["Open", "Opening", "Opened", "a terminal"], "terminal-use"),
  terminal_write: tool(["Type", "Typing", "Typed", "in a terminal"], "terminal-use"),
  terminal_show: tool(["Show", "Showing", "Showed", "terminals"], "terminal-use"),
  terminal_clear: tool(["Clear", "Clearing", "Cleared", "a terminal"], "terminal-use"),
  terminal_close: tool(["Close", "Closing", "Closed", "a terminal"], "terminal-use"),
  t3_mcp_servers_read: tool(["List", "Listing", "Listed", "MCP servers"], "mcp-server-list"),
  t3_mcp_server_update: tool(
    ["Set up", "Setting up", "Set up", "an MCP server"],
    "mcp-server-update",
  ),
  t3_thread_launch: tool(["Launch", "Launching", "Launched", "a project thread"], "thread-create"),
  t3_thread_import: tool(
    ["Import", "Importing", "Imported", "a thread from another environment"],
    "thread-create",
  ),
  t3_project_list: tool(["List", "Listing", "Listed", "projects"], "project-list"),
  t3_project_read: tool(["Read", "Reading", "Read", "a project"], "project-read"),
  t3_project_create: tool(["Register", "Registering", "Registered", "a project"], "project-create"),
  t3_project_update: tool(["Update", "Updating", "Updated", "a project"], "project-update"),
  t3_project_delete: tool(["Delete", "Deleting", "Deleted", "a project"], "project-delete"),
  t3_project_clone: tool(["Clone", "Cloning", "Cloned", "a repository"], "project-clone"),
  t3_attachment_prepare_upload: tool(
    ["Prepare", "Preparing", "Prepared", "an attachment upload"],
    "attachment-prepare",
  ),
  t3_attachment_discard: tool(
    ["Discard", "Discarding", "Discarded", "a pending attachment"],
    "attachment-discard",
  ),
  t3_thread_send_attachments: tool(["Send", "Sending", "Sent", "attachments"], "attachment-send"),
  html_preview: tool(["Preview", "Previewing", "Previewed", "an HTML page"], "html-preview"),
  html_render: tool(["Render", "Rendering", "Rendered", "an HTML page"], "html-render"),
  send_to_user: tool(["Send", "Sending", "Sent", "a message"], "send-to-user"),
  d7_reply_to_message: tool(["Reply", "Replying", "Replied", "to a message"], "message-reply"),
  t3_feedback: tool(["Write", "Writing", "Wrote", "D7 feedback"], "feedback"),
  tool_search: tool(["Search", "Searching", "Searched", "D7 tools"], "tool-search"),
  d7_transact: tool(["Use", "Using", "Used", "Dockyard 7"], "workstream-read"),
  d7_list_workstreams: tool(["List", "Listing", "Listed", "workstreams"], "workstream-read"),
  d7_create_workstream: tool(["Create", "Creating", "Created", "a workstream"], "workstream-write"),
  d7_get_workstream: tool(["Read", "Reading", "Read", "a workstream"], "workstream-read"),
  d7_watch_workstream: tool(["Watch", "Watching", "Watching", "a workstream"], "workstream-write"),
  d7_unwatch_workstream: tool(
    ["Stop watching", "Unwatching", "Stopped watching", "a workstream"],
    "workstream-write",
  ),
  d7_set_workstream_coordinator: tool(
    ["Update coordinator", "Updating coordinator", "Updated coordinator", "for a workstream"],
    "workstream-write",
  ),
  d7_list_workstream_events: tool(
    ["Read events", "Reading events", "Read events", "for a workstream"],
    "workstream-read",
  ),
  d7_save_coordinator_state: tool(
    ["Save state", "Saving state", "Saved state", "for a workstream coordinator"],
    "workstream-write",
  ),
  d7_catch_up: tool(["Catch up", "Catching up", "Caught up", "on workstreams"], "workstream-read"),
  d7_merge_workstreams: tool(["Merge", "Merging", "Merged", "workstreams"], "workstream-write"),
  d7_update_workstream: tool(["Update", "Updating", "Updated", "a workstream"], "workstream-write"),
  d7_add_workstream_item: tool(["Add", "Adding", "Added", "a workstream item"], "workstream-write"),
  d7_update_workstream_item: tool(
    ["Update", "Updating", "Updated", "a workstream item"],
    "workstream-write",
  ),
  d7_reorder_workstream_tasks: tool(
    ["Reorder", "Reordering", "Reordered", "workstream tasks"],
    "workstream-write",
  ),
  d7_move_workstream_items: tool(
    ["Move", "Moving", "Moved", "workstream items"],
    "workstream-write",
  ),
  d7_delete_workstream_item: tool(
    ["Delete", "Deleting", "Deleted", "a workstream item"],
    "workstream-write",
  ),
  d7_link_workstream_thread: tool(
    ["Link", "Linking", "Linked", "threads to a workstream"],
    "workstream-write",
  ),
  d7_unlink_workstream_thread: tool(
    ["Unlink", "Unlinking", "Unlinked", "threads from a workstream"],
    "workstream-write",
  ),
  d7_delete_workstream: tool(["Delete", "Deleting", "Deleted", "a workstream"], "workstream-write"),
  d7_update_workstream_participants: tool(
    ["Update", "Updating", "Updated", "who is in a workstream"],
    "workstream-write",
  ),
  d7_list_members: tool(["List", "Listing", "Listed", "organization members"], "workstream-read"),
  d7_suggest_task: tool(["Suggest", "Suggesting", "Suggested", "a task"], "workstream-task"),
  d7_suggest_close_workstream: tool(
    ["Suggest closing", "Suggesting closing", "Suggested closing", "a workstream"],
    "workstream-write",
  ),
  d7_schedule_rollout: tool(
    ["Schedule", "Scheduling", "Scheduled", "a rollout"],
    "workstream-task",
  ),
  d7_list_tasks: tool(["List", "Listing", "Listed", "workstream tasks"], "workstream-read"),
  d7_task_action: tool(["Update", "Updating", "Updated", "a workstream task"], "workstream-task"),
  d7_review_request: tool(
    ["Request", "Requesting", "Requested", "a code review"],
    "cloud-review-write",
  ),
  d7_review_list: tool(["List", "Listing", "Listed", "code reviews"], "cloud-review-read"),
  d7_review_show: tool(["Read", "Reading", "Read", "a code review"], "cloud-review-read"),
  d7_review_start: tool(["Start", "Starting", "Started", "a code review"], "cloud-review-write"),
  d7_review_findings: tool(
    ["Report", "Reporting", "Reported", "review findings"],
    "cloud-review-write",
  ),
  d7_review_finish: tool(
    ["Finish", "Finishing", "Finished", "a code review"],
    "cloud-review-write",
  ),
  d7_review_triage: tool(
    ["Triage", "Triaging", "Triaged", "review findings"],
    "cloud-review-write",
  ),
  d7_review_lifecycle: tool(
    ["Update", "Updating", "Updated", "a code review"],
    "cloud-review-write",
  ),
  d7_review_respond: tool(
    ["Respond", "Responding", "Responded", "on a code review"],
    "cloud-review-write",
  ),
  d7_review_walkthrough: tool(
    ["Update", "Updating", "Updated", "a review walkthrough"],
    "cloud-review-write",
  ),
} satisfies Record<string, T3McpToolDefinition>;

/** Every T3 MCP tool with row and summary copy; the server type-checks its toolkits against it. */
export type T3McpToolId = keyof typeof T3_MCP_TOOL_DEFINITIONS;

const T3_MCP_TOOLS: Readonly<Record<string, T3McpToolDefinition>> = T3_MCP_TOOL_DEFINITIONS;

export const T3_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(T3_MCP_TOOLS));

function normalizeT3McpToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

// Timelines resolve every work row's tool name on each update; names repeat across updates.
// ACP titles can carry whole commands, so long labels are parsed but not kept.
const toolNameCache = new Map<string, string | null>();
const TOOL_NAME_CACHE_LIMIT = 10_000;
const TOOL_NAME_CACHE_MAX_KEY_LENGTH = 256;

function resolveT3McpToolName(value: string): string | null {
  if (value.length > TOOL_NAME_CACHE_MAX_KEY_LENGTH) return parseT3McpToolName(value);
  const cached = toolNameCache.get(value);
  if (cached !== undefined) return cached;
  const name = parseT3McpToolName(value);
  if (toolNameCache.size >= TOOL_NAME_CACHE_LIMIT) toolNameCache.clear();
  toolNameCache.set(value, name);
  return name;
}

// ACP tool prefixes vary; match loosely but require a known display-name entry.
function parseT3McpToolName(value: string): string | null {
  const label = normalizeT3McpToolLabel(value);
  const mcpMatch = /^mcp__(?<server>.+?)__(?<tool>.+)$/i.exec(label);
  if (mcpMatch?.groups) {
    const { server, tool } = mcpMatch.groups;
    return server !== undefined && tool !== undefined && isT3McpServerName(server) ? tool : null;
  }

  const namespaceMatch = /^(?<server>[^\s.:/]+)(?:[.:/]|\s*·\s*)(?<tool>.+)$/i.exec(label);
  if (namespaceMatch?.groups) {
    const { server, tool } = namespaceMatch.groups;
    if (server !== undefined && tool !== undefined && isT3McpServerName(server)) {
      return tool;
    }
  }

  const prefixed =
    /^(?:Run(?:ning)?\s+)?(?:mcp[-_]{1,2})?t3[-_ ]?code(?:_[0-9a-f]{8})?(?:__|[-_.:/ ])(?<tool>.+?)\??$/i.exec(
      label,
    );
  const candidate = prefixed?.groups?.tool ?? label;
  if (Object.hasOwn(T3_MCP_TOOLS, candidate)) return candidate;
  // OpenCode 2 thread prefixes can contain underscores; choose the longest known tool-name suffix.
  if (!/^t3-code-/i.test(label)) return null;
  let longest: string | null = null;
  for (const tool of Object.keys(T3_MCP_TOOLS)) {
    if (label.endsWith(`_${tool}`) && tool.length > (longest?.length ?? 0)) longest = tool;
  }
  return longest;
}

export function isT3McpServerName(server: string): boolean {
  return (
    T3_MCP_SERVER_ALIASES.has(server.toLowerCase()) || T3_MCP_HASHED_SERVER_PATTERN.test(server)
  );
}

export function resolveT3McpToolId(toolName: string | null | undefined): string | null {
  const name = toolName == null ? null : resolveT3McpToolName(toolName);
  return name !== null && Object.hasOwn(T3_MCP_TOOLS, name) ? name : null;
}

type SummaryInput = Readonly<Record<string, unknown>>;

const asSummaryInput = (input: unknown): SummaryInput | undefined =>
  typeof input === "object" && input !== null ? (input as SummaryInput) : undefined;

/** Action tools present each call as the single-purpose tool its action replaced. */
const ACTION_TOOLS: Readonly<Record<string, (action: string) => string | undefined>> = {
  preview_act: (action) => `preview_${action}`,
  t3_queue: (action) => `t3_queue_${action}`,
  t3_pending_request: (action) => `t3_pending_request_${action}`,
  t3_thread_transfer: (action) =>
    ({ fork: "t3_thread_fork", merge_back: "t3_thread_merge_back", status: "t3_thread_transfers" })[
      action
    ],
};

const D7_CHANGES: T3McpToolDefinition = {
  ...T3_MCP_TOOL_DEFINITIONS.d7_transact,
  summaryAction: "workstream-write",
};

/** The tool each call in `d7_transact` code replaced: of a collection, or of an object's method. */
const D7_METHOD_TOOLS: Readonly<Record<string, T3McpToolId>> = {
  "workstreams.list": "d7_list_workstreams",
  "workstreams.get": "d7_get_workstream",
  "workstreams.catchUp": "d7_catch_up",
  "workstreams.create": "d7_create_workstream",
  "tasks.list": "d7_list_tasks",
  "tasks.get": "d7_list_tasks",
  "members.list": "d7_list_members",
  "reviews.request": "d7_review_request",
  "reviews.list": "d7_review_list",
  "reviews.get": "d7_review_show",
  items: "d7_get_workstream",
  threads: "d7_get_workstream",
  mergeFrom: "d7_merge_workstreams",
  updateParticipants: "d7_update_workstream_participants",
  setCoordinator: "d7_set_workstream_coordinator",
  events: "d7_list_workstream_events",
  watch: "d7_watch_workstream",
  suggestClose: "d7_suggest_close_workstream",
  linkThreads: "d7_link_workstream_thread",
  unlinkThreads: "d7_unlink_workstream_thread",
  addItem: "d7_add_workstream_item",
  moveItems: "d7_move_workstream_items",
  suggestTask: "d7_suggest_task",
  reorder: "d7_reorder_workstream_tasks",
  linkTo: "d7_task_action",
  claim: "d7_task_action",
  release: "d7_task_action",
  complete: "d7_task_action",
  snooze: "d7_task_action",
  pause: "d7_task_action",
  resume: "d7_task_action",
  hold: "d7_task_action",
  unhold: "d7_task_action",
  file: "d7_task_action",
  start: "d7_review_start",
  report: "d7_review_findings",
  finish: "d7_review_finish",
  triage: "d7_review_triage",
  comment: "d7_review_respond",
  submit: "d7_review_respond",
  readResponses: "d7_review_respond",
  setWalkthrough: "d7_review_walkthrough",
};
/** Methods that more than one kind of object has, so the code does not say what they change. */
const D7_CHANGING_METHODS = ["update", "delete", "archive", "restore", "close", "reopen", "cancel"];

/** Code that changes one kind of thing, or only reads one, is shown as the tool that did that. */
function transactDefinition(code: string): T3McpToolDefinition {
  const methods = new Set(
    [...code.matchAll(/(?:\bd7\.(\w+)\s*)?\.\s*(\w+)\s*\(/g)].map(([, collection, method]) =>
      collection === undefined ? method! : `${collection}.${method}`,
    ),
  );
  const tools = new Set(
    [...methods].flatMap((path) =>
      Object.hasOwn(D7_METHOD_TOOLS, path)
        ? [T3_MCP_TOOLS[D7_METHOD_TOOLS[path]!]!]
        : D7_CHANGING_METHODS.includes(path) || path.includes(".")
          ? [D7_CHANGES]
          : [],
    ),
  );
  const changes = [...tools].filter(({ summaryAction }) => !summaryAction.endsWith("-read"));
  const [only, ...others] = changes.length > 0 ? changes : tools;
  if (only !== undefined && others.length === 0) return only;
  return changes.length > 0 ? D7_CHANGES : T3_MCP_TOOL_DEFINITIONS.d7_transact;
}

/** Pass the call's input so an action tool resolves to the labels and summary of its action. */
export function resolveT3McpToolDefinition(
  toolName: string | null | undefined,
  input?: unknown,
): T3McpToolDefinition | null {
  const name = toolName == null ? null : resolveT3McpToolName(toolName);
  if (name === null || !Object.hasOwn(T3_MCP_TOOLS, name)) return null;
  const fields = asSummaryInput(input);
  if (name === "pull_request_list") {
    const query = fields?.query ?? asSummaryInput(fields?.args)?.query;
    if (typeof query === "string" && query.trim() !== "") return PULL_REQUEST_SEARCH;
  }
  if (name === "t3_mcp_server_update" && fields?.server === null) return MCP_SERVER_REMOVE;
  if (
    name === "t3_thread_configure" &&
    fields &&
    (fields.modelSelection ?? asSummaryInput(fields.args)?.modelSelection) === undefined
  ) {
    return T3_MCP_TOOLS.t3_thread_configuration!;
  }
  if (
    name === "schedule_task" &&
    (fields?.scheduledTaskId ?? asSummaryInput(fields?.args)?.scheduledTaskId) != null
  ) {
    return T3_MCP_TOOLS.update_scheduled_task!;
  }
  if (name === "d7_transact") {
    const code = fields?.code ?? asSummaryInput(fields?.args)?.code;
    return typeof code === "string" ? transactDefinition(code) : T3_MCP_TOOLS[name]!;
  }
  const action = fields?.action;
  const actionTool = typeof action === "string" ? ACTION_TOOLS[name]?.(action) : undefined;
  return actionTool !== undefined && Object.hasOwn(T3_MCP_TOOLS, actionTool)
    ? T3_MCP_TOOLS[actionTool]!
    : T3_MCP_TOOLS[name]!;
}

export function resolveT3McpSummaryAction(
  toolName: string | null | undefined,
  input: unknown,
): T3McpToolSummaryAction | null {
  return resolveT3McpToolDefinition(toolName, input)?.summaryAction ?? null;
}

export function resolveT3McpToolPresentation(
  toolName: string | null | undefined,
  input?: unknown,
): T3McpToolPresentation | null {
  const definition = resolveT3McpToolDefinition(toolName, input);
  return definition === null ? null : { displayName: definition.displayName, logo: "t3-code" };
}
