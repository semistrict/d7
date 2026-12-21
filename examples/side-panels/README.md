# Example side panels

Each folder is a [Flamingo](https://flamingo.semistrict.com) page to show beside a thread. See [Side panels](../../docs/user/side-panels.md) for what they can do.

To use one, ask the agent in a thread that has the Flamingo MCP server:

> Publish examples/side-panels/launch-checklist with Flamingo and open it as a side panel.

- **[launch-checklist](launch-checklist/index.html)**: a list you and the agent work through together. It shows live data, three tools for the agent, and a prompt the page suggests.

By default only the owners of a page's database can change its data, and the rest of the organization can look. To let teammates check items off, add this to the database's rules:

```
function isMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}
match /items/{itemId} {
  allow create, update: if isMember();
}
match /people/{uid} {
  allow create, update: if isMember() && request.auth.uid == uid;
}
```

Each item then shows who changed it last. Flamingo stamps every record with the id of its writer (`updatedBy`), and the second rule lets people set only their own name. In a fork's copy, everything starts under the name of whoever forked.
