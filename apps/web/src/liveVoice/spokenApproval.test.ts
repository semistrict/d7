import { expect, it } from "vite-plus/test";

import type { LiveVoiceTranscriptEntry } from "./liveVoiceStore";
import { SpokenApprovalGate } from "./spokenApproval";

const said = (kind: "user" | "assistant", id: string, text: string): LiveVoiceTranscriptEntry => ({
  id,
  kind,
  text,
  createdAt: 0,
});

it("approves only after Orb reads the request back and the user replies", () => {
  const gate = new SpokenApprovalGate();
  const request = said("user", "u1", "Approve the deploy");
  const readBack = said("assistant", "a1", "It will run the deploy script. Yes or no?");
  const yes = said("user", "u2", "Yes");

  expect(gate.confirm("t:r", [request])).toBe(false);
  // The model calling again by itself, or after only its own words, is not a yes.
  expect(gate.confirm("t:r", [request])).toBe(false);
  expect(gate.confirm("t:r", [request, readBack])).toBe(false);
  // A yes to one request does not carry over to another.
  expect(gate.confirm("t:other", [request, readBack, yes])).toBe(false);

  expect(gate.confirm("t:r", [request])).toBe(false);
  expect(gate.confirm("t:r", [request, readBack, yes])).toBe(true);
  expect(gate.confirm("t:r", [request, readBack, yes])).toBe(false);
});

it("counts a read-back that continues the turn Orb was already speaking", () => {
  const gate = new SpokenApprovalGate();
  const request = said("user", "u1", "Approve it");
  expect(gate.confirm("t:r", [request, said("assistant", "a1", "Sure,")])).toBe(false);
  expect(
    gate.confirm("t:r", [
      request,
      said("assistant", "a1", "Sure, it deploys hotbed. Yes?"),
      said("user", "u2", "Yes"),
    ]),
  ).toBe(true);
});
