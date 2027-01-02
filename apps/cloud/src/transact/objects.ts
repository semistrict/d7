/**
 * What an agent's code works with: objects that carry their data and have methods, where the wire
 * only has calls that take ids. Each method is one call of an action, so what an action checks and
 * does is the same however it is reached.
 */

/** An argument given by its place. */
interface Argument {
  /** The action's field it becomes. */
  readonly field: string;
  readonly name?: string;
  /** TypeScript, where it is not that of the field. */
  readonly type?: string;
}

export interface Method {
  /** The path of the action it calls. */
  readonly action: string;
  /** Fields the object fills in, with its property each comes from. Unset: as its kind says. */
  readonly self?: Readonly<Record<string, string>>;
  readonly fixed?: Readonly<Record<string, unknown>>;
  readonly args?: ReadonlyArray<Argument>;
  /** Fields to give in one object after the arguments. Unset: all that are left. */
  readonly options?: ReadonlyArray<string>;
  /** Unset: as the action says. */
  readonly doc?: string;
  readonly returns?: string;
}

export interface Kind {
  /** The type's name in the declaration. */
  readonly type: string;
  /** What its ids start with. */
  readonly prefix: string;
  readonly self: Readonly<Record<string, string>>;
  /** Reads it again for each method, where what its methods pass on can change. */
  readonly reread?: { readonly action: string; readonly id: string };
  /** Fields whose name in the cloud is that of a method. */
  readonly rename?: Readonly<Record<string, string>>;
  readonly methods: Readonly<Record<string, Method>>;
}

const id = (field: string): Argument => ({ field, name: "id" });

/** The collections an agent starts from, as `d7.<name>`. */
export const collections: Readonly<Record<string, Readonly<Record<string, Method>>>> = {
  workstreams: {
    list: { action: "workstreams.list", options: ["teamSlug"], returns: "Workstream[]" },
    get: { action: "workstreams.find", args: [id("workstreamId")] },
    create: { action: "workstreams.create" },
    catchUp: {
      action: "workstreams.catchUp",
      options: ["all"],
      doc: "Where work stands, in Markdown, for 'catch me up' and handovers: this thread's workstreams; with `all`, or if it has none, all the user's active ones.",
    },
  },
  tasks: {
    list: { action: "tasks.list" },
    get: { action: "tasks.get", args: [id("itemId")] },
  },
  members: { list: { action: "members.list" } },
  projects: {
    list: { action: "projects.list" },
    get: { action: "projects.get", args: [id("projectId")] },
    create: { action: "projects.create" },
  },
  memories: {
    list: { action: "memories.list" },
    get: { action: "memories.get", args: [{ field: "memoryId", name: "idOrSlug" }] },
    add: { action: "memories.add" },
  },
  reviews: {
    list: { action: "reviews.list" },
    get: { action: "reviews.show", args: [id("reviewId")] },
    request: { action: "reviews.request" },
  },
};

const act = (action: string, doc: string, more: Partial<Method> = {}): Method => ({
  action: "tasks.act",
  fixed: { action },
  options: [],
  doc,
  ...more,
});

const ITEMS = "(Item | string)[]";

/** The kinds of objects, under the name a reply has for the one it is about. */
export const kinds: Readonly<Record<string, Kind>> = {
  item: {
    type: "Item",
    prefix: "wsi_",
    self: { workstreamId: "workstreamId", itemId: "id" },
    // A move takes it to another workstream.
    reread: { action: "tasks.get", id: "itemId" },
    rename: { claim: "claimedBy" },
    methods: {
      update: { action: "items.update" },
      delete: { action: "items.delete" },
      claim: act("claim", "For this thread. takeOver only if the user asks.", {
        options: ["takeOver"],
      }),
      release: act("release", "Gives up the claim."),
      complete: act("complete", "Marks the task done. Also returns the tasks that now can start.", {
        options: ["outcomeSummary"],
        returns: "Item & { activatedTasks: Item[] }",
      }),
      snooze: act("snooze", "ISO 8601.", { args: [{ field: "untilIso" }] }),
      pause: act("pause", "Stops its schedule, until resume()."),
      resume: act("resume", ""),
      hold: act("hold", "Stops a suggestion's countdown, until unhold(). file() files it now."),
      unhold: act("unhold", ""),
      file: act("file", ""),
      linkTo: {
        action: "tasks.link",
        self: { taskId: "id" },
        args: [
          { field: "otherTaskId", name: "other", type: "Item | string" },
          { field: "relation" },
        ],
      },
    },
  },
  workstream: {
    type: "Workstream",
    prefix: "ws_",
    self: { workstreamId: "id" },
    methods: {
      items: { action: "workstreams.items" },
      threads: { action: "workstreams.threads" },
      addItem: { action: "items.add" },
      suggestTask: { action: "tasks.suggest" },
      update: { action: "workstreams.update" },
      delete: { action: "workstreams.delete" },
      reorder: {
        action: "tasks.reorder",
        args: [{ field: "taskIds", name: "tasks", type: ITEMS }],
      },
      moveItems: {
        action: "items.move",
        self: { sourceWorkstreamId: "id" },
        args: [
          { field: "itemIds", name: "items", type: ITEMS },
          { field: "destinationWorkstreamId", name: "to", type: "Workstream | string" },
        ],
      },
      linkThreads: { action: "threads.link" },
      unlinkThreads: { action: "threads.unlink" },
      mergeFrom: {
        action: "workstreams.merge",
        self: { intoWorkstreamId: "id" },
        args: [{ field: "workstreamIds", name: "others", type: "(Workstream | string)[]" }],
        returns: "Workstream",
      },
      updateParticipants: { action: "workstreams.updateParticipants" },
      setCoordinator: { action: "workstreams.setCoordinator" },
      events: { action: "workstreams.events" },
      watch: {
        action: "workstreams.watch",
        fixed: { action: "add" },
        doc: "Wakes this thread when it changes. Handle what is in it already, then end your turn. Without threadIds and events: on everything. `lifecycle`: threads settled, archived or linked; `status`: runs finished, failed or needing the user.",
        returns: "Workstream",
      },
      unwatch: {
        action: "workstreams.watch",
        fixed: { action: "remove" },
        options: ["threadIds"],
        doc: "Stops your workstream watch. With threadIds, stops only those automatic launch watches.",
        returns: "void",
      },
      catchUp: {
        action: "workstreams.catchUp",
        options: [],
        doc: "Where it stands, in Markdown.",
      },
      suggestClose: { action: "workstreams.suggestClose" },
    },
  },
  project: {
    type: "Project",
    prefix: "prj_",
    self: { projectId: "id" },
    methods: { update: { action: "projects.update" } },
  },
  memory: {
    type: "Memory",
    prefix: "mem_",
    self: { memoryId: "id" },
    methods: {
      update: { action: "memories.update" },
      archive: { action: "memories.archive" },
      restore: { action: "memories.restore" },
    },
  },
  review: {
    type: "Review",
    prefix: "rev_",
    self: { reviewId: "id" },
    methods: {
      start: { action: "reviews.start" },
      report: { action: "reviews.findings", args: [{ field: "findings" }] },
      finish: { action: "reviews.finish" },
      triage: {
        action: "reviews.triage",
        args: [
          { field: "findingIds", name: "findings", type: "(Finding | number)[]" },
          { field: "decision" },
        ],
      },
      ...Object.fromEntries(
        ["close", "reopen", "cancel"].map((action) => [
          action,
          { action: "reviews.lifecycle", fixed: { action }, doc: "" },
        ]),
      ),
      comment: {
        action: "reviews.respond",
        fixed: { mode: "comment" },
        args: [{ field: "body" }],
        options: ["findingId", "stepIndex", "hunkId", "path", "line", "asUser"],
        doc: "On the review, a finding, or a walkthrough step, hunk or line. asUser only records the user's explicit word.",
      },
      submit: {
        action: "reviews.respond",
        fixed: { mode: "submit" },
        args: [{ field: "verdict" }],
        options: ["body", "comments", "asUser"],
        doc: "Gives a verdict with comments.",
      },
      readResponses: {
        action: "reviews.respond",
        fixed: { mode: "list" },
        options: ["unreadOnly", "markRead"],
        doc: "",
      },
      setWalkthrough: {
        action: "reviews.walkthrough",
        fixed: { action: "set" },
        args: [{ field: "steps" }],
        doc: "Writes the narrated walkthrough, which get() returns.",
      },
    },
  },
};

/** Calls an action by its path. */
export type Call = (path: string, input: unknown) => Promise<unknown>;

type Fields = Readonly<Record<string, unknown>>;
type Remote = (...given: ReadonlyArray<unknown>) => Promise<unknown>;

const isFields = (value: unknown): value is Fields => value !== null && typeof value === "object";

/** Objects can go wherever an id is asked. Some have several, such as a user in a thread. */
function idOf(field: string, value: unknown): unknown {
  if (Array.isArray(value)) return value.map((one) => idOf(field, one));
  if (!isFields(value)) return value;
  const whose = /(user|thread|team)Ids?$/i.exec(field)?.[1]!.toLowerCase();
  const id = whose
    ? value[`${whose}Id`]
    : (value.id ?? value.threadId ?? value.userId ?? value.teamId);
  return id ?? value;
}

/** What code gave a method: with ids for objects, and without the methods of any that stay. */
function plain(value: unknown, field = ""): unknown {
  const given = /Ids?$/.test(field) ? idOf(field, value) : value;
  if (given instanceof Date) return given.toJSON();
  if (Array.isArray(given)) return given.map((one) => plain(one));
  if (!isFields(given)) return given;
  return Object.fromEntries(
    Object.entries(given).flatMap(([key, one]) =>
      one === undefined || typeof one === "function" ? [] : [[key, plain(one, key)]],
    ),
  );
}

/**
 * The collections as agents' code gets them. Their functions, and those of the objects they return,
 * run here: Workers RPC gives the code a stub of each, and copies the fields beside them.
 */
export function remoteApi(call: Call): Readonly<Record<string, Readonly<Record<string, Remote>>>> {
  const remote =
    (label: string, method: Method, selfOf: () => Promise<Fields> | Fields = () => ({})): Remote =>
    async (...given) => {
      const { action, args = [], fixed } = method;
      try {
        if (given.length > args.length + 1) throw new Error("too many arguments.");
        const options = given[args.length] ?? {};
        if (!isFields(options) || Array.isArray(options)) {
          throw new Error("its options go in one object.");
        }
        const named = Object.fromEntries(args.map(({ field }, index) => [field, given[index]]));
        const input = plain({ ...options, ...named, ...fixed }) as Fields;
        return withMethods(await call(action, { ...input, ...(await selfOf()) }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // oxlint-disable-next-line eslint/preserve-caught-error -- this goes to the agent's code, which may only see the message
        throw new Error(`${label}: ${message}`);
      }
    };

  const methodsOf = (name: string, { self, reread, methods }: Kind, record: Fields) =>
    Object.fromEntries(
      Object.entries(methods).map(([key, method]) => [
        key,
        remote(`${name}.${key}`, method, async () => {
          const now = reread ? flat(await call(reread.action, { [reread.id]: record.id })) : record;
          return Object.fromEntries(
            Object.entries(method.self ?? self).map(([field, property]) => [field, now[property]]),
          );
        }),
      ]),
    );

  /** Gives each record in a reply its methods. */
  const withMethods = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(withMethods);
    if (!isFields(value)) return value;
    const record = flat(value);
    const [name, kind] =
      Object.entries(kinds).find(([, { prefix }]) => String(record.id).startsWith(prefix)) ?? [];
    return {
      ...Object.fromEntries(
        Object.entries(record).map(([key, field]) => [
          kind?.rename?.[key] ?? key,
          withMethods(field),
        ]),
      ),
      ...(name && kind ? methodsOf(name, kind, record) : {}),
    };
  };

  return Object.fromEntries(
    Object.entries(collections).map(([name, methods]) => [
      name,
      Object.fromEntries(
        Object.entries(methods).map(([key, method]) => [key, remote(`d7.${name}.${key}`, method)]),
      ),
    ]),
  );
}

/** A record and what a reply has beside it are one object. */
function flat(reply: unknown): Fields {
  const value = reply as Fields;
  const name = Object.keys(kinds).find((key) => isFields(value[key]) && "id" in value[key]);
  if (value.id !== undefined || name === undefined) return value;
  const { [name]: record, ...rest } = value;
  return { ...(record as Fields), ...rest };
}
