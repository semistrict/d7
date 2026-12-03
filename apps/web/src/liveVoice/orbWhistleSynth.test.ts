import { describe, expect, it } from "vite-plus/test";

import { parseSheetMusicToWhistleNotes } from "./orbWhistleSynth";

describe("parseSheetMusicToWhistleNotes", () => {
  it("parses standard ABC notation with headers, key signatures, accidentals, ties, slurs, and rests", () => {
    const abc = [
      "X:1",
      "T:Ode Snippet",
      "M:4/4",
      "L:1/8",
      "Q:1/4=120",
      "K:G",
      "B2 B2 c2 d2 | d2 c2 B2 A2 | G2 G2 A2 B2 | (B3 A) z2 ^F2-F2 | =F2 G4 |",
    ].join("\n");

    const parsed = parseSheetMusicToWhistleNotes(abc);
    expect(parsed.format).toBe("abc");
    expect(parsed.bpm).toBe(120);
    expect(parsed.key).toBe("G");
    // B,B,c,d, d,c,B,A, G,G,A,B, B,A, ^F(tied), =F, G = 17 notes
    expect(parsed.notes).toHaveLength(17);

    // Quarter note at 120 BPM = 0.5s
    expect(parsed.notes[0]!.duration).toBeCloseTo(0.5, 2);
    // Inside slur (B3 A): A has glide = true
    expect(parsed.notes[13]!.glide).toBe(true);
    // Rest z2 (quarter rest = 0.5s) precedes ^F2-F2 (tied half = 1.0s)
    const fSharp = parsed.notes[14]!;
    expect(fSharp.pause).toBeCloseTo(0.5, 2);
    expect(fSharp.duration).toBeCloseTo(1.0, 2);
    // F#4 ~= 369.99 Hz, F4 natural after barline =F2 ~= 349.23 Hz
    expect(fSharp.freq).toBeCloseTo(369.99, 0);
    expect(parsed.notes[15]!.freq).toBeCloseTo(349.23, 0);
  });

  it("expands ABC repeat sections and preserves polyphonic chord voices", () => {
    const abc = "L:1/8\nK:C\n|: C2 [CEG]2 :|";
    const parsed = parseSheetMusicToWhistleNotes(abc, { bpm: 120 });
    expect(parsed.notes).toHaveLength(4);
    // Top note of [CEG] is G4 (~392 Hz), and all 3 triad pitches are preserved in chordFreqs
    expect(parsed.notes[1]!.freq).toBeCloseTo(392, 0);
    expect(parsed.notes[1]!.chordFreqs).toHaveLength(3);
    expect(parsed.notes[1]!.chordFreqs![0]).toBeCloseTo(261.63, 0);
    expect(parsed.notes[3]!.freq).toBeCloseTo(392, 0);
  });

  it("parses compact inline score tokens with durations, dotted notes, rests, and ties", () => {
    const parsed = parseSheetMusicToWhistleNotes("E5:8 G5:8 B5:4 R:8 E6:4. E6:8", { bpm: 120 });
    expect(parsed.format).toBe("compact");
    expect(parsed.bpm).toBe(120);
    expect(parsed.notes).toHaveLength(5);
    // At 120 BPM: eighth = 0.25s, quarter = 0.5s, dotted quarter = 0.75s
    expect(parsed.notes[0]!.duration).toBeCloseTo(0.25, 2);
    expect(parsed.notes[2]!.duration).toBeCloseTo(0.5, 2);
    expect(parsed.notes[3]!.pause).toBeCloseTo(0.25, 2);
    expect(parsed.notes[3]!.duration).toBeCloseTo(0.75, 2);
    // E6 ~= 1318.5 Hz
    expect(parsed.notes[3]!.freq).toBeCloseTo(1318.5, 0);
  });
});
