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
  /** It changes nothing, so its object need not be read again. */
  readonly reads?: true;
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
  /** Fields whose name on the wire is that of a method. */
  readonly rename?: Readonly<Record<string, string>>;
  /** How its objects are read again. */
  readonly read: {
    readonly action: string;
    /** The field for its id. */
    readonly id: string;
  };
  /** Fields that only reading one by itself gives. Unset: those a reply has beside the record. */
  readonly details?: ReadonlyArray<string>;
  readonly methods: Readonly<Record<string, Method>>;
}

const id = (field: string): Argument => ({ field, name: "id" });

/** The collections an agent starts from, as `d7.<name>`. */
export const collections: Readonly<Record<string, Readonly<Record<string, Method>>>> = {
  workstreams: {
    list: { action: "workstreams.list" },
    get: { action: "workstreams.get", args: [id("workstreamId")] },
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
    rename: { claim: "claimedBy" },
    read: { action: "tasks.get", id: "itemId" },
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
    read: { action: "workstreams.peek", id: "workstreamId" },
    methods: {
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
      },
      updateParticipants: { action: "workstreams.updateParticipants" },
      setCoordinator: { action: "workstreams.setCoordinator" },
      events: { action: "workstreams.events", reads: true },
      watch: {
        action: "workstreams.watch",
        fixed: { action: "add" },
        returns: "WorkstreamDetail",
      },
      unwatch: {
        action: "workstreams.watch",
        fixed: { action: "remove" },
        options: [],
        doc: "",
        returns: "void",
      },
      catchUp: {
        action: "workstreams.catchUp",
        reads: true,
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
    read: { action: "projects.get", id: "projectId" },
    methods: { update: { action: "projects.update" } },
  },
  memory: {
    type: "Memory",
    prefix: "mem_",
    self: { memoryId: "id" },
    read: { action: "memories.get", id: "memoryId" },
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
    read: { action: "reviews.show", id: "reviewId" },
    details: ["responses", "events", "walkthrough", "userGuidance", "userGuidanceTruncated"],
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

/**
 * JavaScript that makes `d7` of a function that calls an action by its path. It is text because it
 * runs beside the agent's code, where nothing can be imported. The tool-use evals run it too, on
 * mocks that cannot be read again.
 */
export const connectSource = `const connect = (call, constants, readAgain = call) => {
  const collections = ${JSON.stringify(collections)};
  const kinds = ${JSON.stringify(kinds)};

  const strict = (name, members) => new Proxy(members, {
    get: (own, key) => {
      if (typeof key === "symbol" || key in own) return own[key];
      throw new Error(name + " has no " + key + ". It has " + Object.keys(own).join(", ") + ".");
    },
  });

  /** Objects can go wherever an id is asked. Some have several, such as a user in a thread. */
  const idOf = (field, value) => {
    if (Array.isArray(value)) return value.map((one) => idOf(field, one));
    const whose = /(user|thread|team)Ids?$/i.exec(field)?.[1].toLowerCase();
    return (whose ? value?.[whose + "Id"] : value?.id ?? value?.threadId ?? value?.userId ?? value?.teamId) ?? value;
  };
  const plain = (input) =>
    JSON.parse(JSON.stringify(input, (key, value) => (/Ids?$/.test(key) ? idOf(key, value) : value)));

  /** A promise whose value's fields and methods can be used before it is there. */
  const chain = (promise) => new Proxy({}, {
    get: (_, key) => {
      if (key === "then" || key === "catch" || key === "finally") return promise[key].bind(promise);
      if (typeof key === "symbol" || key === "toJSON") throw new Error("A call has to be awaited before its result is used.");
      const field = () => chain(promise.then((value) => value[key]));
      return new Proxy(() => {}, {
        get: (_, next) => field()[next],
        apply: (_, __, given) => chain(promise.then((value) => {
          if (typeof value[key] !== "function") throw new Error(key + " is not a method of what was returned.");
          return value[key](...given);
        })),
      });
    },
  });

  const kindOf = (value) =>
    Object.keys(kinds).find((name) => value && Object.getPrototypeOf(value) === prototypes[name]);

  /** Which fields of an object only came with its record, as they do in some replies. */
  const beside = new WeakMap();

  /**
   * Makes an object what a newer record of it says, also where that leaves a field out. What came
   * with the object stays, and what comes with the newer record is only for one from such a reply.
   */
  const update = (own, newer) => {
    const [had, has] = [own, newer].map((object) => beside.get(object) ?? []);
    const alike = had.some((key) => has.includes(key));
    for (const key of Object.keys(own)) {
      if (!(key in newer) && !had.includes(key)) delete own[key];
    }
    for (const [key, value] of Object.entries(newer)) {
      if (!(key in own) && has.includes(key)) {
        if (!alike) continue;
        had.push(key);
      }
      // What the code already took out of a list stays what is in it.
      own[key] = Array.isArray(value) && Array.isArray(own[key])
        ? value.map((next) => {
            const held = next?.id && own[key].find((one) => one.id === next.id);
            return held ? update(held, next) : next;
          })
        : value;
    }
    return own;
  };

  /** Makes the objects a method was about what the cloud has by now. */
  const keepUp = (about) => Promise.all(about.filter(kindOf).map(async (object) => {
    const { action, id } = kinds[kindOf(object)].read;
    // One that cannot be read is gone, which the call itself did not mind.
    const newer = objects(await readAgain(action, { [id]: object.id }).catch(() => null));
    if (newer) update(object, newer);
  }));

  const invoke = (label, { action, args = [], fixed, reads }, self, own, given) => chain((async () => {
    try {
      if (given.length > args.length + 1) throw new Error("too many arguments.");
      const values = await Promise.all(given);
      const options = values[args.length] ?? {};
      if (typeof options !== "object" || Array.isArray(options)) {
        throw new Error("its options go in one object.");
      }
      const input = { ...fixed, ...options };
      for (const [field, property] of Object.entries(self)) input[field] ??= own[property];
      args.forEach(({ field }, index) => { input[field] = values[index]; });
      const result = objects(await call(action, plain(input)));
      if (own && !reads) await keepUp([own, ...values.flat()]);
      return result;
    } catch (error) {
      throw new Error(label + ": " + error.message);
    }
  })());

  const prototypes = Object.fromEntries(Object.entries(kinds).map(([name, kind]) => [
    name,
    Object.defineProperties({}, Object.fromEntries(Object.entries(kind.methods).map(([key, method]) => [
      key,
      { value(...given) { return invoke(name + "." + key, method, method.self ?? kind.self, this, given); } },
    ]))),
  ]));

  /** Gives each record in a reply its methods. A record and what came with it are one object. */
  const objects = (value) => {
    if (value === null || typeof value !== "object") return value;
    for (const [key, field] of Object.entries(value)) value[key] = objects(field);
    for (const [name, { prefix, rename = {}, details = [] }] of Object.entries(kinds)) {
      if (String(value.id).startsWith(prefix)) {
        for (const [from, to] of Object.entries(rename)) {
          if (from in value) { value[to] = value[from]; delete value[from]; }
        }
        beside.set(value, details.filter((key) => key in value));
        return Object.setPrototypeOf(value, prototypes[name]);
      }
      if (value.id === undefined && value[name]?.id !== undefined) {
        const { [name]: record, ...rest } = value;
        beside.set(record, [...(beside.get(record) ?? []), ...Object.keys(rest)]);
        return Object.assign(record, rest);
      }
    }
    return value;
  };

  return strict("d7", {
    ...constants,
    ...Object.fromEntries(Object.entries(collections).map(([name, methods]) => [
      name,
      strict("d7." + name, Object.fromEntries(Object.entries(methods).map(([key, method]) => [
        key,
        (...given) => invoke("d7." + name + "." + key, method, {}, undefined, given),
      ]))),
    ])),
  });
};`;
