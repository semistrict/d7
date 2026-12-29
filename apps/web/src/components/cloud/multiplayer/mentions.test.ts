import { describe, expect, it } from "vite-plus/test";
import type { DockyardContext } from "~/lib/dockyardApi";
import {
  detectActiveMentionTrigger,
  extractMentionHandles,
  matchMentionCandidates,
  splitTextWithMentions,
} from "./mentions";

function makeContext(): DockyardContext {
  return {
    forge: {
      kind: "github",
      displayName: "GitHub",
      host: "github.com",
      orgUrl: "https://github.com/acme",
      membersUrl: "https://github.com/orgs/acme/people",
      teamsUrl: "https://github.com/orgs/acme/teams",
    },
    user: {
      userId: "usr_alice",
      login: "alice",
      username: "alice",
      githubLogin: "alice",
      displayName: "Alice Chen",
      avatarUrl: "https://example.com/alice.png",
      profileUrl: "https://github.com/alice",
      githubConnected: true,
      myTeamIds: ["team_core"],
      myTeamSlugs: ["core-eng"],
    },
    activeOrg: {
      orgId: "org_acme",
      slug: "acme",
      login: "acme",
      name: "Acme",
      avatarUrl: null,
      htmlUrl: "https://github.com/acme",
      isPersonal: false,
      role: "owner",
      roles: ["owner"],
      permissions: [],
      isAdmin: true,
    },
    orgs: [],
    members: [
      {
        userId: "usr_alice",
        login: "alice",
        githubLogin: "alice",
        displayName: "Alice Chen",
        avatarUrl: "https://example.com/alice.png",
        profileUrl: "https://github.com/alice",
        role: "owner",
        roles: ["owner"],
        permissions: [],
        status: "active",
        teamIds: ["team_core"],
        teamSlugs: ["core-eng"],
      },
      {
        userId: "usr_bob",
        login: "bob",
        githubLogin: "bob-gh",
        displayName: "Bob Rivera",
        avatarUrl: null,
        profileUrl: "https://github.com/bob",
        role: "member",
        roles: ["member"],
        permissions: [],
        status: "active",
        teamIds: ["team_core"],
        teamSlugs: ["core-eng"],
      },
      {
        userId: "usr_removed",
        login: "ghost",
        githubLogin: "ghost",
        displayName: "Former Member",
        avatarUrl: null,
        profileUrl: "https://github.com/ghost",
        role: "member",
        roles: ["member"],
        permissions: [],
        status: "removed",
        teamIds: [],
        teamSlugs: [],
      },
    ],
    teams: [
      {
        teamId: "team_core",
        orgId: "org_acme",
        slug: "core-eng",
        name: "Core Engineering",
        description: null,
        privacy: "closed",
        permission: null,
        htmlUrl: "https://github.com/orgs/acme/teams/core-eng",
        memberCount: 5,
        repoCount: 3,
        isMember: true,
        memberUserIds: ["usr_alice", "usr_bob"],
        memberLogins: ["alice", "bob"],
      },
      {
        teamId: "team_design",
        orgId: "org_acme",
        slug: "design",
        name: "Design",
        description: null,
        privacy: "closed",
        permission: null,
        htmlUrl: "https://github.com/orgs/acme/teams/design",
        memberCount: 2,
        repoCount: 1,
        isMember: false,
        memberUserIds: [],
        memberLogins: [],
      },
    ],
  };
}

describe("detectActiveMentionTrigger", () => {
  it("detects @ trigger at start of string, after whitespace, and after opening punctuation", () => {
    expect(detectActiveMentionTrigger("@bo", 3)).toEqual({
      query: "bo",
      rangeStart: 0,
      rangeEnd: 3,
    });
    expect(detectActiveMentionTrigger("Hey @", 5)).toEqual({
      query: "",
      rangeStart: 4,
      rangeEnd: 5,
    });
    expect(detectActiveMentionTrigger("cc (@core-e", 11)).toEqual({
      query: "core-e",
      rangeStart: 4,
      rangeEnd: 11,
    });
  });

  it("ignores emails and inline code spans", () => {
    expect(detectActiveMentionTrigger("alice@example", 13)).toBeNull();
    expect(detectActiveMentionTrigger("email bob.r@acme", 16)).toBeNull();
    expect(detectActiveMentionTrigger("run `@bob", 9)).toBeNull();
    expect(detectActiveMentionTrigger("```\n@bob", 8)).toBeNull();
  });
});

describe("matchMentionCandidates", () => {
  it("matches active members and teams, ranks prefix first, and includes self", () => {
    const context = makeContext();
    const all = matchMentionCandidates(context, "");
    expect(all.map((candidate) => candidate.handle)).toEqual([
      "alice",
      "bob",
      "core-eng",
      "design",
    ]);
    expect(all.find((candidate) => candidate.handle === "alice")).toMatchObject({
      kind: "user",
      isSelf: true,
    });

    const prefixMatches = matchMentionCandidates(context, "cor");
    expect(prefixMatches.map((candidate) => candidate.handle)).toEqual(["core-eng"]);

    const nameMatches = matchMentionCandidates(context, "Rivera");
    expect(nameMatches.map((candidate) => candidate.handle)).toEqual(["bob"]);
  });
});

describe("extractMentionHandles", () => {
  it("extracts handles while skipping emails, inline code, fenced code, and trailing dots", () => {
    const text = [
      "Hey @alice and @bob. Please check with @core-eng!",
      "Ignore alice@example.com and `@ghost`.",
      "```ts",
      "// @design inside code block",
      "```",
      "Also ping @ALICE again.",
    ].join("\n");

    expect(extractMentionHandles(text)).toEqual(["alice", "bob", "core-eng"]);
  });
});

describe("splitTextWithMentions", () => {
  it("splits text into plain text, user mentions, and team mentions", () => {
    const context = makeContext();
    const segments = splitTextWithMentions(
      "Hey @bob and @alice, cc @core-eng. Email bob@acme.com or `@bob` or @unknown.",
      context,
    );

    expect(segments).toEqual([
      { kind: "text", text: "Hey " },
      {
        kind: "user",
        raw: "@bob",
        handle: "bob",
        userId: "usr_bob",
        displayName: "Bob Rivera",
        avatarUrl: null,
        isSelf: false,
      },
      { kind: "text", text: " and " },
      {
        kind: "user",
        raw: "@alice",
        handle: "alice",
        userId: "usr_alice",
        displayName: "Alice Chen",
        avatarUrl: "https://example.com/alice.png",
        isSelf: true,
      },
      { kind: "text", text: ", cc " },
      {
        kind: "team",
        raw: "@core-eng",
        handle: "core-eng",
        teamId: "team_core",
        name: "Core Engineering",
        memberCount: 5,
      },
      { kind: "text", text: ". Email bob@acme.com or `@bob` or @unknown." },
    ]);
  });

  it("returns plain text when context is null", () => {
    expect(splitTextWithMentions("Hello @bob", null)).toEqual([
      { kind: "text", text: "Hello @bob" },
    ]);
  });

  it("ignores scoped package, path fragments, and double-@ tokens", () => {
    const context = makeContext();
    expect(
      splitTextWithMentions(
        "See @alice/repo, src/@alice, C:\\@bob\\lib, @@alice, and @core-eng\\pkg; ping @bob.",
        context,
      ),
    ).toEqual([
      {
        kind: "text",
        text: "See @alice/repo, src/@alice, C:\\@bob\\lib, @@alice, and @core-eng\\pkg; ping ",
      },
      {
        kind: "user",
        raw: "@bob",
        handle: "bob",
        userId: "usr_bob",
        displayName: "Bob Rivera",
        avatarUrl: null,
        isSelf: false,
      },
      { kind: "text", text: "." },
    ]);
  });
});
