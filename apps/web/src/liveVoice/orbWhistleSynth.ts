import { liveVoiceAudioTelemetry, useLiveVoiceStore } from "./liveVoiceStore";

export type OrbWhistlePreset =
  | "hello"
  | "curious"
  | "excited"
  | "eureka"
  | "happy_chirp"
  | "thinking"
  | "celebrate"
  | "sigh"
  | "goodbye"
  | "mystery";

export type OrbSynthPatch = "analog" | "whistle" | "bell" | "pluck" | "pad";

export interface OrbWhistleNoteInput {
  /** Frequency in Hz (130..3400) or musical note like "E5", "G#5", "C6". */
  readonly note?: string | number;
  readonly freq?: number;
  /** Optional simultaneous chord frequencies in Hz for polyphonic chords like ABC `[CEG]`. */
  readonly chordFreqs?: ReadonlyArray<number>;
  /** Note duration in seconds (0.04..2.4). */
  readonly duration?: number;
  /** Smoothly glide pitch from previous note (default false for sheet music, configurable for notes). */
  readonly glide?: boolean;
  /** Optional vibrato depth in cents or legacy Hz (0..24). */
  readonly vibrato?: number;
  /** Optional pause in seconds before this note (0..2.0). */
  readonly pause?: number;
}

export interface OrbWhistleOptions {
  readonly patch?: OrbSynthPatch;
  readonly preset?: OrbWhistlePreset;
  readonly notes?: ReadonlyArray<OrbWhistleNoteInput>;
  /**
   * Sheet music string in standard ABC notation (supports X:, T:, M:, L:, Q:, K: headers,
   * accidentals ^ _ =, octaves , ', durations 2 /2 3/2, broken rhythms > <, ties -, slurs (),
   * rests z, repeats |: :|, polyphonic chords [CEG]) OR compact inline score notation like
   * "C5:8 D5:8 E5:4 R:8 G5:4. C6:2".
   */
  readonly sheet?: string;
  /** Tempo in BPM for sheet music (40..240, overrides default 120 when Q: header is absent). */
  readonly bpm?: number;
  /** Semitone shift (-12..12). */
  readonly pitchShift?: number;
  /** Speed multiplier (0.5..2.0). */
  readonly tempo?: number;
  /** Stereo reverb / shimmer wetness (0..1, default 0.45). */
  readonly shimmer?: number;
}

interface ResolvedNote {
  readonly freq: number;
  readonly chordFreqs: ReadonlyArray<number>;
  readonly duration: number;
  readonly glide: boolean;
  readonly vibrato: number;
  readonly pause: number;
}

const MAX_WHISTLE_NOTES = 128;

const NOTE_SEMITONES: Readonly<Record<string, number>> = {
  C: 0,
  "C#": 1,
  DB: 1,
  D: 2,
  "D#": 3,
  EB: 3,
  E: 4,
  F: 5,
  "F#": 6,
  GB: 6,
  G: 7,
  "G#": 8,
  AB: 8,
  A: 9,
  "A#": 10,
  BB: 10,
  B: 11,
};

const BASE_LETTER_SEMITONE: Readonly<Record<string, number>> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

const SHARP_ORDER = ["F", "C", "G", "D", "A", "E", "B"] as const;
const FLAT_ORDER = ["B", "E", "A", "D", "G", "C", "F"] as const;

const KEY_SIGNATURE_ACCIDENTALS: Readonly<Record<string, number>> = {
  C: 0,
  G: 1,
  D: 2,
  A: 3,
  E: 4,
  B: 5,
  "F#": 6,
  "C#": 7,
  F: -1,
  BB: -2,
  EB: -3,
  AB: -4,
  DB: -5,
  GB: -6,
  CB: -7,
  AM: 0,
  EM: 1,
  BM: 2,
  "F#M": 3,
  "C#M": 4,
  "G#M": 5,
  "D#M": 6,
  "A#M": 7,
  DM: -1,
  GM: -2,
  CM: -3,
  FM: -4,
  BBM: -5,
  EBM: -6,
  ABM: -7,
};

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function parseNoteToHz(value: string | number | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(3400, Math.max(130, value));
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toUpperCase();
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric >= 80) {
    return Math.min(3400, Math.max(130, numeric));
  }
  const match = /^([A-G][#B]?)(-?\d)$/.exec(trimmed);
  if (!match) return null;
  const semitone = NOTE_SEMITONES[match[1]!];
  const octave = Number(match[2]);
  if (semitone === undefined || !Number.isFinite(octave)) return null;
  const midi = (octave + 1) * 12 + semitone;
  return Math.min(3400, Math.max(130, midiToHz(midi)));
}

function resolveKeySignatureMap(rawKey: string): Record<string, number> {
  const cleaned = rawKey
    .trim()
    .replace(/\s+(major|maj|ionian)$/i, "")
    .replace(/\s+(minor|min|aeolian)$/i, "m")
    .replace(/\s+.*$/, "");
  const normalized = cleaned.toUpperCase();
  const count = KEY_SIGNATURE_ACCIDENTALS[normalized] ?? 0;
  const map: Record<string, number> = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
  if (count > 0) {
    for (let i = 0; i < Math.min(count, SHARP_ORDER.length); i++) {
      map[SHARP_ORDER[i]!] = 1;
    }
  } else if (count < 0) {
    for (let i = 0; i < Math.min(-count, FLAT_ORDER.length); i++) {
      map[FLAT_ORDER[i]!] = -1;
    }
  }
  return map;
}

function parseFraction(text: string, fallback: number): number {
  const trimmed = text.trim();
  if (!trimmed) return fallback;
  if (trimmed.includes("/")) {
    const [numRaw = "", denRaw = ""] = trimmed.split("/");
    const num = numRaw.trim() === "" ? 1 : Number(numRaw.trim());
    const den = denRaw.trim() === "" ? 2 : Number(denRaw.trim());
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0) {
      return num / den;
    }
    return fallback;
  }
  const val = Number(trimmed);
  return Number.isFinite(val) && val > 0 ? val : fallback;
}

function parseAbcDurationMultiplier(src: string, start: number): { mult: number; next: number } {
  let i = start;
  let numStr = "";
  while (i < src.length && src[i]! >= "0" && src[i]! <= "9") {
    numStr += src[i]!;
    i += 1;
  }
  let slashCount = 0;
  let denStr = "";
  while (i < src.length && src[i] === "/") {
    slashCount += 1;
    i += 1;
  }
  if (slashCount > 0) {
    while (i < src.length && src[i]! >= "0" && src[i]! <= "9") {
      denStr += src[i]!;
      i += 1;
    }
  }
  if (numStr === "" && slashCount === 0) {
    return { mult: 1, next: start };
  }
  const num = numStr === "" ? 1 : Number(numStr);
  const den = slashCount === 0 ? 1 : denStr === "" ? Math.pow(2, slashCount) : Number(denStr);
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) {
    return { mult: 1, next: i };
  }
  return { mult: num / den, next: i };
}

function expandAbcRepeats(body: string): string {
  // Expand simple `|: ... :|` blocks once; cap expansions to avoid runaway strings.
  let out = body;
  for (let guard = 0; guard < 8; guard++) {
    const match = /\|:([\s\S]*?):\|/.exec(out);
    if (!match) break;
    const section = match[1] ?? "";
    out =
      out.slice(0, match.index) +
      `| ${section} | ${section} |` +
      out.slice(match.index + match[0].length);
  }
  return out;
}

function isCompactScoreFormat(sheet: string): boolean {
  const trimmed = sheet.trim();
  if (!trimmed) return false;
  // Explicit ABC headers always route to the ABC parser.
  if (/^(?:[A-Za-z]):/m.test(trimmed)) return false;
  // Compact token notation uses scientific pitch with explicit octave digits like C5, F#5, Bb4, or R:4.
  const tokens = trimmed.replace(/[|,;]/g, " ").split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  let compactHits = 0;
  for (const tok of tokens) {
    if (
      /^(?:[A-Ga-g][#b]?-?\d(?:[:/]\d*\.?\d*s?\.?)?|[Rr](?:est)?(?:[:/]\d*\.?\d*s?\.?)?|-|~)$/.test(
        tok,
      )
    ) {
      compactHits += 1;
    }
  }
  return compactHits >= Math.max(1, Math.ceil(tokens.length * 0.6));
}

function parseCompactDurationBeats(spec: string | undefined): { beats?: number; seconds?: number } {
  if (!spec) return { beats: 0.5 };
  const s = spec.trim().toLowerCase();
  if (!s) return { beats: 0.5 };
  if (s.endsWith("s")) {
    const sec = Number(s.slice(0, -1));
    if (Number.isFinite(sec) && sec > 0) return { seconds: sec };
  }
  const dotted = s.endsWith(".");
  const baseStr = dotted ? s.slice(0, -1) : s;
  const denom = Number(baseStr);
  if (Number.isFinite(denom) && denom > 0) {
    // 4 = quarter (1 beat), 8 = eighth (0.5 beat), 2 = half (2 beats), 1 = whole (4 beats), 16 = 0.25 beat.
    const beats = (4 / denom) * (dotted ? 1.5 : 1);
    return { beats };
  }
  return { beats: 0.5 };
}

function parseCompactScore(sheet: string, bpm: number): Array<OrbWhistleNoteInput> {
  const secPerBeat = 60 / bpm;
  const tokens = sheet
    .replace(/[|,;()]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  const notes: Array<{
    freq: number;
    chordFreqs?: Array<number>;
    duration: number;
    glide: boolean;
    vibrato: number;
    pause: number;
  }> = [];
  let pendingPause = 0;
  let tieNext = false;
  let slurNext = false;

  for (const rawTok of tokens) {
    if (notes.length >= MAX_WHISTLE_NOTES) break;
    if (rawTok === "~") {
      slurNext = true;
      continue;
    }
    if (rawTok === "-") {
      if (notes.length > 0) {
        notes[notes.length - 1]!.duration = Math.min(
          2.4,
          notes[notes.length - 1]!.duration + secPerBeat * 0.5,
        );
      }
      continue;
    }
    const restMatch = /^(?:[Rr](?:est)?|_)(?:[:/](.+))?$/.exec(rawTok);
    if (restMatch) {
      const dur = parseCompactDurationBeats(restMatch[1]);
      pendingPause += dur.seconds ?? (dur.beats ?? 0.5) * secPerBeat;
      tieNext = false;
      slurNext = false;
      continue;
    }
    const noteMatch = /^([A-Ga-g][#b]?-?\d)(?:[:/]([^~-]+))?(~|-)?$/.exec(rawTok);
    if (!noteMatch) continue;
    const hz = parseNoteToHz(noteMatch[1]!);
    if (hz === null) continue;
    const durInfo = parseCompactDurationBeats(noteMatch[2]);
    const durSec = durInfo.seconds ?? (durInfo.beats ?? 0.5) * secPerBeat;
    const trailing = noteMatch[3];

    if (tieNext && notes.length > 0 && Math.abs(notes[notes.length - 1]!.freq - hz) < 1) {
      notes[notes.length - 1]!.duration = Math.min(2.4, notes[notes.length - 1]!.duration + durSec);
    } else {
      notes.push({
        freq: hz,
        duration: Math.min(2.4, Math.max(0.04, durSec)),
        glide: slurNext,
        vibrato: durSec >= 0.35 ? 10 : 6,
        pause: Math.min(2.0, pendingPause),
      });
      pendingPause = 0;
    }
    tieNext = trailing === "-";
    slurNext = trailing === "~";
  }

  return notes;
}

export function parseSheetMusicToWhistleNotes(
  sheet: string,
  options?: { readonly bpm?: number },
): {
  readonly notes: Array<OrbWhistleNoteInput>;
  readonly format: "abc" | "compact";
  readonly bpm: number;
  readonly key: string | null;
} {
  const defaultBpm = Math.min(240, Math.max(40, options?.bpm ?? 120));
  if (isCompactScoreFormat(sheet)) {
    return {
      notes: parseCompactScore(sheet, defaultBpm),
      format: "compact",
      bpm: defaultBpm,
      key: null,
    };
  }

  let unitLength = 1 / 8; // whole-note fraction (1/8 = eighth note)
  let explicitUnitLength = false;
  let bpm = defaultBpm;
  let tempoBeatUnit = 1 / 4; // Q:1/4=120 means quarter note = 120 BPM
  let keyName: string | null = null;
  let keySig = resolveKeySignatureMap("C");

  const bodyLines: Array<string> = [];
  for (const rawLine of sheet.split(/\r?\n/)) {
    const line = rawLine.replace(/%.*$/, "").trim();
    if (!line) continue;
    const headerMatch = /^([A-Za-z]):\s*(.*)$/.exec(line);
    if (headerMatch) {
      const tag = headerMatch[1]!;
      const value = headerMatch[2]!.trim();
      if (tag === "L") {
        unitLength = parseFraction(value, 1 / 8);
        explicitUnitLength = true;
      } else if (tag === "M" && !explicitUnitLength) {
        const meter = parseFraction(value === "C" ? "4/4" : value === "C|" ? "2/2" : value, 1);
        unitLength = meter < 0.75 ? 1 / 16 : 1 / 8;
      } else if (tag === "Q") {
        const eqMatch = /^(\d+\/\d+)\s*=\s*(\d+(?:\.\d+)?)/.exec(value);
        if (eqMatch) {
          tempoBeatUnit = parseFraction(eqMatch[1]!, 1 / 4);
          const parsedBpm = Number(eqMatch[2]);
          if (Number.isFinite(parsedBpm) && parsedBpm >= 30 && parsedBpm <= 300) {
            bpm = parsedBpm;
          }
        } else {
          const numMatch = /(\d+(?:\.\d+)?)/.exec(value);
          if (numMatch) {
            const parsedBpm = Number(numMatch[1]);
            if (Number.isFinite(parsedBpm) && parsedBpm >= 30 && parsedBpm <= 300) {
              bpm = parsedBpm;
            }
          }
        }
      } else if (tag === "K") {
        keyName = value;
        keySig = resolveKeySignatureMap(value);
      }
      continue;
    }
    bodyLines.push(line);
  }

  if (options?.bpm !== undefined && Number.isFinite(options.bpm)) {
    bpm = Math.min(240, Math.max(40, options.bpm));
  }

  // Whole-note duration in seconds: tempoBeatUnit takes (60 / bpm) seconds.
  const wholeNoteSec = 60 / bpm / tempoBeatUnit;
  const unitSec = wholeNoteSec * unitLength;

  const body = expandAbcRepeats(bodyLines.join(" "));
  const notes: Array<{
    freq: number;
    chordFreqs?: Array<number>;
    duration: number;
    glide: boolean;
    vibrato: number;
    pause: number;
  }> = [];

  let measureAccidentals: Record<string, number> = {};
  let pendingPause = 0;
  let slurDepth = 0;
  let tiePending = false;
  let nextNoteScale = 1;
  let i = 0;

  const parseSinglePitchAt = (
    idx: number,
  ): { readonly midi: number; readonly next: number } | null => {
    let p = idx;
    let accidental: number | null = null;
    if (body.startsWith("^^", p)) {
      accidental = 2;
      p += 2;
    } else if (body[p] === "^") {
      accidental = 1;
      p += 1;
    } else if (body.startsWith("__", p)) {
      accidental = -2;
      p += 2;
    } else if (body[p] === "_") {
      accidental = -1;
      p += 1;
    } else if (body[p] === "=") {
      accidental = 0;
      p += 1;
    }

    const ch = body[p];
    if (!ch || !/[A-Ga-g]/.test(ch)) return null;
    p += 1;

    const upper = ch.toUpperCase();
    let octave = ch === upper ? 4 : 5;
    while (p < body.length && (body[p] === "," || body[p] === "'")) {
      octave += body[p] === "'" ? 1 : -1;
      p += 1;
    }

    const accKey = `${upper}${octave}`;
    if (accidental !== null) {
      measureAccidentals[accKey] = accidental;
    }
    const effectiveAcc = measureAccidentals[accKey] ?? keySig[upper] ?? 0;
    const baseSemitone = BASE_LETTER_SEMITONE[upper] ?? 0;
    const midi = (octave + 1) * 12 + baseSemitone + effectiveAcc;
    return { midi, next: p };
  };

  while (i < body.length && notes.length < MAX_WHISTLE_NOTES) {
    const ch = body[i]!;

    // Skip whitespace & inline chords like "Am" or "G7"
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      const endQuote = body.indexOf('"', i + 1);
      i = endQuote === -1 ? body.length : endQuote + 1;
      continue;
    }
    // Skip decorations like !fermata! or +trill+
    if (ch === "!" || ch === "+") {
      const endDec = body.indexOf(ch, i + 1);
      i = endDec === -1 ? i + 1 : endDec + 1;
      continue;
    }
    // Inline header field like [K:G] or [L:1/16] or [Q:1/4=140]
    if (ch === "[" && i + 2 < body.length && /[A-Za-z]/.test(body[i + 1]!) && body[i + 2] === ":") {
      const endBracket = body.indexOf("]", i + 3);
      if (endBracket !== -1) {
        const tag = body[i + 1]!;
        const val = body.slice(i + 3, endBracket).trim();
        if (tag === "K") {
          keyName = val;
          keySig = resolveKeySignatureMap(val);
        } else if (tag === "L") {
          unitLength = parseFraction(val, unitLength);
        }
        i = endBracket + 1;
        continue;
      }
    }
    // Barline resets measure accidentals
    if (ch === "|") {
      measureAccidentals = {};
      i += 1;
      while (i < body.length && (body[i] === "|" || body[i] === ":" || body[i] === "]")) {
        i += 1;
      }
      continue;
    }
    if (ch === "(") {
      // Tuplet like (3ABC vs slur (ABC)
      if (i + 1 < body.length && body[i + 1]! >= "2" && body[i + 1]! <= "9") {
        i += 2;
      } else {
        slurDepth += 1;
        i += 1;
      }
      continue;
    }
    if (ch === ")") {
      slurDepth = Math.max(0, slurDepth - 1);
      i += 1;
      continue;
    }
    if (ch === "-") {
      tiePending = true;
      i += 1;
      continue;
    }
    if (ch === ">" || ch === "<") {
      if (notes.length > 0) {
        const last = notes[notes.length - 1]!;
        last.duration = Math.min(2.4, Math.max(0.04, last.duration * (ch === ">" ? 1.5 : 0.5)));
      }
      nextNoteScale = ch === ">" ? 0.5 : 1.5;
      i += 1;
      continue;
    }
    // Rests: z, Z, x
    if (ch === "z" || ch === "Z" || ch === "x") {
      const dur = parseAbcDurationMultiplier(body, i + 1);
      const restSec = (ch === "Z" ? wholeNoteSec : unitSec) * dur.mult * nextNoteScale;
      nextNoteScale = 1;
      pendingPause += restSec;
      tiePending = false;
      i = dur.next;
      continue;
    }
    // Polyphonic chord [CEG]2 -> sound all chord pitches together (highest kept as primary `freq`)
    if (ch === "[") {
      let p = i + 1;
      const chordMidis: Array<number> = [];
      while (p < body.length && body[p] !== "]") {
        const parsed = parseSinglePitchAt(p);
        if (parsed) {
          chordMidis.push(parsed.midi);
          const innerDur = parseAbcDurationMultiplier(body, parsed.next);
          p = innerDur.next;
        } else {
          p += 1;
        }
      }
      if (p < body.length && body[p] === "]") p += 1;
      const chordDur = parseAbcDurationMultiplier(body, p);
      i = chordDur.next;
      if (chordMidis.length > 0) {
        const uniqueFreqs = Array.from(
          new Set(chordMidis.map((m) => Math.min(3400, Math.max(130, midiToHz(m))))),
        ).sort((a, b) => a - b);
        const hz = uniqueFreqs[uniqueFreqs.length - 1]!;
        const durSec = unitSec * chordDur.mult * nextNoteScale;
        nextNoteScale = 1;
        if (tiePending && notes.length > 0 && Math.abs(notes[notes.length - 1]!.freq - hz) < 1) {
          notes[notes.length - 1]!.duration = Math.min(
            2.4,
            notes[notes.length - 1]!.duration + durSec,
          );
        } else {
          notes.push({
            freq: hz,
            ...(uniqueFreqs.length > 1 ? { chordFreqs: uniqueFreqs } : {}),
            duration: Math.min(2.4, Math.max(0.04, durSec)),
            glide: slurDepth > 0,
            vibrato: durSec >= 0.35 ? 10 : 6,
            pause: Math.min(2.0, pendingPause),
          });
          pendingPause = 0;
        }
        tiePending = false;
      }
      continue;
    }

    // Standard single ABC note
    const parsed = parseSinglePitchAt(i);
    if (parsed) {
      const dur = parseAbcDurationMultiplier(body, parsed.next);
      i = dur.next;
      const hz = Math.min(3400, Math.max(130, midiToHz(parsed.midi)));
      const durSec = unitSec * dur.mult * nextNoteScale;
      nextNoteScale = 1;
      if (tiePending && notes.length > 0 && Math.abs(notes[notes.length - 1]!.freq - hz) < 1) {
        notes[notes.length - 1]!.duration = Math.min(
          2.4,
          notes[notes.length - 1]!.duration + durSec,
        );
      } else {
        notes.push({
          freq: hz,
          duration: Math.min(2.4, Math.max(0.04, durSec)),
          glide: slurDepth > 0,
          vibrato: durSec >= 0.35 ? 10 : 6,
          pause: Math.min(2.0, pendingPause),
        });
        pendingPause = 0;
      }
      tiePending = false;
      continue;
    }

    // Ignore any other ABC symbol (grace notes {}, bar numbers, etc.)
    i += 1;
  }

  return { notes, format: "abc", bpm, key: keyName };
}

const WHISTLE_PRESETS: Readonly<Record<OrbWhistlePreset, ReadonlyArray<OrbWhistleNoteInput>>> = {
  hello: [
    { note: "E5", duration: 0.13, glide: false },
    { note: "B5", duration: 0.16, glide: true, vibrato: 8 },
    { note: "E6", duration: 0.24, glide: true, vibrato: 12 },
  ],
  curious: [
    { note: "G5", duration: 0.12, glide: false },
    { note: "A5", duration: 0.1, glide: true },
    { note: "D6", duration: 0.26, glide: true, vibrato: 11 },
  ],
  excited: [
    { note: "C5", duration: 0.08, glide: false },
    { note: "E5", duration: 0.08, glide: true },
    { note: "G5", duration: 0.08, glide: true },
    { note: "C6", duration: 0.14, glide: true, vibrato: 12 },
    { note: "E6", duration: 0.2, glide: true, vibrato: 14 },
  ],
  eureka: [
    { note: "F#5", duration: 0.1, glide: false },
    { note: "B5", duration: 0.12, glide: true },
    { note: "D#6", duration: 0.14, glide: true },
    { note: "F#6", duration: 0.32, glide: true, vibrato: 15 },
  ],
  happy_chirp: [
    { note: "A5", duration: 0.09, glide: false },
    { note: "E6", duration: 0.12, glide: true },
    { note: "C#6", duration: 0.09, glide: true, pause: 0.04 },
    { note: "E6", duration: 0.18, glide: true, vibrato: 10 },
  ],
  thinking: [
    { note: "D5", duration: 0.2, glide: false, vibrato: 6 },
    { note: "A5", duration: 0.22, glide: true, vibrato: 8 },
    { note: "F#5", duration: 0.18, glide: true, pause: 0.08 },
    { note: "G5", duration: 0.28, glide: true, vibrato: 9 },
  ],
  celebrate: [
    { note: "C5", duration: 0.09, glide: false },
    { note: "G5", duration: 0.09, glide: true },
    { note: "B5", duration: 0.09, glide: true },
    { note: "D6", duration: 0.12, glide: true },
    { note: "G6", duration: 0.34, glide: true, vibrato: 16 },
  ],
  sigh: [
    { note: "B5", duration: 0.2, glide: false, vibrato: 7 },
    { note: "G5", duration: 0.22, glide: true, vibrato: 6 },
    { note: "D5", duration: 0.34, glide: true, vibrato: 5 },
  ],
  goodbye: [
    { note: "E6", duration: 0.14, glide: false, vibrato: 8 },
    { note: "B5", duration: 0.16, glide: true, vibrato: 8 },
    { note: "G#5", duration: 0.18, glide: true },
    { note: "E5", duration: 0.32, glide: true, vibrato: 10 },
  ],
  mystery: [
    { note: "E5", duration: 0.18, glide: false, vibrato: 9 },
    { note: "G5", duration: 0.18, glide: true, vibrato: 10 },
    { note: "C#6", duration: 0.24, glide: true, vibrato: 12 },
    { note: "B5", duration: 0.3, glide: true, vibrato: 14 },
  ],
};

let sharedWhistleCtx: AudioContext | null = null;
let cachedNoiseBuffer: AudioBuffer | null = null;
let cachedReverbBuffer: AudioBuffer | null = null;
let cachedSatCurve: Float32Array<ArrayBuffer> | null = null;
let pulseTimer: number | null = null;
let activeCleanup: (() => void) | null = null;

function getWhistleContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedWhistleCtx || sharedWhistleCtx.state === "closed") {
    sharedWhistleCtx = new Ctor();
    cachedNoiseBuffer = null;
    cachedReverbBuffer = null;
  }
  if (sharedWhistleCtx.state === "suspended") {
    void sharedWhistleCtx.resume().catch(() => undefined);
  }
  return sharedWhistleCtx;
}

function getPinkNoiseBuffer(ctx: AudioContext): AudioBuffer {
  if (cachedNoiseBuffer && cachedNoiseBuffer.sampleRate === ctx.sampleRate) {
    return cachedNoiseBuffer;
  }
  const length = Math.round(ctx.sampleRate * 2.0);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const out = buffer.getChannelData(0);
  // Paul Kellet pink-noise approximation for warm, breathy air turbulence.
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  for (let i = 0; i < length; i++) {
    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.969 * b2 + white * 0.153852;
    b3 = 0.8665 * b3 + white * 0.3104856;
    b4 = 0.55 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.016898;
    out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.085;
    b6 = white * 0.115926;
  }
  cachedNoiseBuffer = buffer;
  return buffer;
}

function getReverbImpulseBuffer(ctx: AudioContext): AudioBuffer {
  if (cachedReverbBuffer && cachedReverbBuffer.sampleRate === ctx.sampleRate) {
    return cachedReverbBuffer;
  }
  const durationSec = 1.65;
  const length = Math.round(ctx.sampleRate * durationSec);
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < length; i++) {
      const t = i / length;
      const env = Math.pow(1 - t, 2.75) * (1 - Math.exp(-i / (ctx.sampleRate * 0.012)));
      const white = Math.random() * 2 - 1;
      // Progressive high-frequency air absorption along the reverb tail.
      const damp = 0.28 + 0.52 * (1 - t);
      lp += (white - lp) * damp;
      data[i] = lp * env * 0.42;
    }
  }
  cachedReverbBuffer = buffer;
  return buffer;
}

function getWarmSaturationCurve(): Float32Array<ArrayBuffer> {
  if (cachedSatCurve) return cachedSatCurve;
  const n = 256;
  const curve = new Float32Array(new ArrayBuffer(n * 4));
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    curve[i] = Math.tanh(x * 1.45) / Math.tanh(1.45);
  }
  cachedSatCurve = curve;
  return curve;
}

let activeWhistleEndsAtMs = 0;
let activeWhistleEndTimer: number | null = null;
const whistleStateListeners = new Set<(playing: boolean) => void>();

function notifyWhistleState(playing: boolean): void {
  for (const listener of whistleStateListeners) {
    try {
      listener(playing);
    } catch {
      // Ignore subscriber errors.
    }
  }
}

function getOrbWhistleRemainingMs(): number {
  if (activeWhistleEndsAtMs <= 0) return 0;
  return Math.max(0, activeWhistleEndsAtMs - performance.now());
}

export function isOrbWhistlePlaying(): boolean {
  return getOrbWhistleRemainingMs() > 0;
}

export function subscribeOrbWhistleState(listener: (playing: boolean) => void): () => void {
  whistleStateListeners.add(listener);
  return () => {
    whistleStateListeners.delete(listener);
  };
}

export function stopOrbWhistle(): void {
  const wasPlaying = activeWhistleEndsAtMs > 0 || activeWhistleEndTimer !== null;
  if (activeCleanup) {
    activeCleanup();
    activeCleanup = null;
  }
  if (pulseTimer !== null) {
    window.clearInterval(pulseTimer);
    pulseTimer = null;
  }
  if (activeWhistleEndTimer !== null) {
    window.clearTimeout(activeWhistleEndTimer);
    activeWhistleEndTimer = null;
  }
  activeWhistleEndsAtMs = 0;
  if (wasPlaying) {
    notifyWhistleState(false);
  }
}

export function playOrbWhistle(options: OrbWhistleOptions = {}): {
  readonly played: boolean;
  readonly patch: OrbSynthPatch;
  readonly preset: string | null;
  readonly sheetFormat?: "abc" | "compact";
  readonly bpm?: number;
  readonly key?: string | null;
  readonly noteCount: number;
  readonly durationMs: number;
} {
  let parsedSheet: ReturnType<typeof parseSheetMusicToWhistleNotes> | null = null;
  if (typeof options.sheet === "string" && options.sheet.trim().length > 0) {
    parsedSheet = parseSheetMusicToWhistleNotes(
      options.sheet,
      options.bpm !== undefined ? { bpm: options.bpm } : undefined,
    );
  }

  const presetName: OrbWhistlePreset | null =
    parsedSheet && parsedSheet.notes.length > 0
      ? null
      : options.preset && options.preset in WHISTLE_PRESETS
        ? options.preset
        : !options.notes || options.notes.length === 0
          ? "happy_chirp"
          : null;

  const isMusicalInput =
    Boolean(parsedSheet && parsedSheet.notes.length > 0) ||
    Boolean(options.notes && options.notes.length > 0);
  const patch: OrbSynthPatch = options.patch ?? (isMusicalInput ? "analog" : "whistle");

  if (useLiveVoiceStore.getState().speakerMuted) {
    return { played: false, patch, preset: presetName, noteCount: 0, durationMs: 0 };
  }

  const sourceNotes =
    parsedSheet && parsedSheet.notes.length > 0
      ? parsedSheet.notes.slice(0, MAX_WHISTLE_NOTES)
      : options.notes && options.notes.length > 0
        ? options.notes.slice(0, MAX_WHISTLE_NOTES)
        : WHISTLE_PRESETS[presetName ?? "happy_chirp"];

  const pitchShift = Math.min(12, Math.max(-12, options.pitchShift ?? 0));
  const pitchMult = Math.pow(2, pitchShift / 12);
  const tempo = Math.min(2.0, Math.max(0.5, options.tempo ?? 1));
  const shimmer = Math.min(1, Math.max(0, options.shimmer ?? (patch === "pad" ? 0.68 : 0.42)));

  const resolved: Array<ResolvedNote> = [];
  for (const raw of sourceNotes) {
    const baseHz = parseNoteToHz(raw.freq ?? raw.note);
    if (baseHz === null) continue;
    const freq = Math.min(3400, Math.max(130, baseHz * pitchMult));
    const chordFreqs =
      raw.chordFreqs && raw.chordFreqs.length > 1
        ? raw.chordFreqs.map((f) => Math.min(3400, Math.max(130, f * pitchMult)))
        : [freq];
    resolved.push({
      freq,
      chordFreqs,
      duration: Math.min(2.4, Math.max(0.04, (raw.duration ?? 0.16) / tempo)),
      glide: raw.glide === true,
      vibrato: Math.min(24, Math.max(0, raw.vibrato ?? 8)),
      pause: Math.min(2.0, Math.max(0, (raw.pause ?? 0) / tempo)),
    });
  }

  if (resolved.length === 0) {
    return { played: false, patch, preset: presetName, noteCount: 0, durationMs: 0 };
  }

  const ctx = getWhistleContext();
  if (!ctx) {
    return { played: false, patch, preset: presetName, noteCount: 0, durationMs: 0 };
  }

  stopOrbWhistle();

  const now = ctx.currentTime + 0.02;

  // Warm analog master bus: saturator -> dynamics compressor -> dry + stereo hall reverb.
  const voiceBus = ctx.createGain();
  voiceBus.gain.setValueAtTime(1.0, now);

  const saturator = ctx.createWaveShaper();
  saturator.curve = getWarmSaturationCurve();
  saturator.oversample = "2x";

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.setValueAtTime(-14, now);
  compressor.knee.setValueAtTime(16, now);
  compressor.ratio.setValueAtTime(3.2, now);
  compressor.attack.setValueAtTime(0.006, now);
  compressor.release.setValueAtTime(0.14, now);

  const masterGain = ctx.createGain();
  masterGain.gain.setValueAtTime(0.26, now);

  const dryGain = ctx.createGain();
  dryGain.gain.setValueAtTime(0.86, now);

  const wetGain = ctx.createGain();
  wetGain.gain.setValueAtTime(0.14 + shimmer * 0.42, now);

  const reverb = ctx.createConvolver();
  reverb.buffer = getReverbImpulseBuffer(ctx);
  const reverbHighpass = ctx.createBiquadFilter();
  reverbHighpass.type = "highpass";
  reverbHighpass.frequency.setValueAtTime(220, now);

  voiceBus.connect(saturator);
  saturator.connect(compressor);
  compressor.connect(dryGain);
  compressor.connect(reverbHighpass);
  reverbHighpass.connect(reverb);
  reverb.connect(wetGain);
  dryGain.connect(masterGain);
  wetGain.connect(masterGain);
  masterGain.connect(ctx.destination);

  const noiseBuffer = getPinkNoiseBuffer(ctx);
  const stoppableNodes: Array<AudioScheduledSourceNode> = [];

  const scheduleVoiceNote = (
    hz: number,
    prevHz: number | null,
    startAt: number,
    duration: number,
    glide: boolean,
    vibratoAmount: number,
    polyScale: number,
  ): number => {
    const glideTime = glide && prevHz !== null ? Math.min(0.045, duration * 0.28) : 0;
    const initHz = glideTime > 0 && prevHz !== null ? prevHz : hz;

    // Gentle musical vibrato in cents, delayed so note onset is rock-solid (never theremin wobble).
    const attachDelayedVibrato = (
      targets: ReadonlyArray<AudioParam>,
      maxCents: number,
      stopTime: number,
    ) => {
      if (duration < 0.22 || maxCents <= 0.5) return;
      const lfo = ctx.createOscillator();
      lfo.type = "sine";
      lfo.frequency.setValueAtTime(5.1, startAt);
      const lfoDepth = ctx.createGain();
      const delayEnd = startAt + Math.min(0.16, duration * 0.35);
      lfoDepth.gain.setValueAtTime(0.001, startAt);
      lfoDepth.gain.linearRampToValueAtTime(0.001, delayEnd);
      lfoDepth.gain.linearRampToValueAtTime(
        maxCents,
        Math.min(startAt + duration * 0.85, delayEnd + 0.18),
      );
      lfo.connect(lfoDepth);
      for (const param of targets) {
        lfoDepth.connect(param);
      }
      lfo.start(startAt);
      lfo.stop(stopTime);
      stoppableNodes.push(lfo);
    };

    if (patch === "analog") {
      // Juno/Prophet-style polyphonic analog synth: dual detuned saw/triangle + sub + resonant LP ADSR.
      const release = Math.min(0.32, Math.max(0.14, duration * 0.45));
      const endAt = startAt + duration;
      const stopTime = endAt + release + 0.04;

      const oscA = ctx.createOscillator();
      oscA.type = "sawtooth";
      oscA.detune.setValueAtTime(-6.5, startAt);

      const oscB = ctx.createOscillator();
      oscB.type = "triangle";
      oscB.detune.setValueAtTime(6.5, startAt);

      const oscSub = ctx.createOscillator();
      oscSub.type = "sine";

      const setPitch = (osc: OscillatorNode, mult: number) => {
        osc.frequency.setValueAtTime(initHz * mult, startAt);
        if (glideTime > 0) {
          osc.frequency.exponentialRampToValueAtTime(hz * mult, startAt + glideTime);
        }
      };
      setPitch(oscA, 1);
      setPitch(oscB, 1);
      setPitch(oscSub, 0.5);

      const mixA = ctx.createGain();
      mixA.gain.setValueAtTime(0.34 * polyScale, startAt);
      const mixB = ctx.createGain();
      mixB.gain.setValueAtTime(0.46 * polyScale, startAt);
      const mixSub = ctx.createGain();
      mixSub.gain.setValueAtTime(0.2 * polyScale, startAt);

      const filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.Q.setValueAtTime(2.4, startAt);
      const peakCutoff = Math.min(9500, Math.max(1400, hz * 6.2));
      const sustainCutoff = Math.min(4800, Math.max(650, hz * 2.35));
      filter.frequency.setValueAtTime(Math.max(400, hz * 1.4), startAt);
      filter.frequency.exponentialRampToValueAtTime(peakCutoff, startAt + 0.016);
      filter.frequency.exponentialRampToValueAtTime(
        sustainCutoff,
        startAt + Math.min(0.24, Math.max(0.08, duration * 0.65)),
      );
      filter.frequency.exponentialRampToValueAtTime(Math.max(320, hz * 1.15), endAt + release);

      const env = ctx.createGain();
      const attack = Math.min(0.018, duration * 0.15);
      const decayTarget = startAt + Math.min(0.14, duration * 0.5);
      env.gain.setValueAtTime(0.0001, startAt);
      env.gain.linearRampToValueAtTime(0.92, startAt + attack);
      env.gain.exponentialRampToValueAtTime(0.68, Math.max(startAt + attack + 0.01, decayTarget));
      env.gain.setValueAtTime(0.66, Math.max(startAt + attack + 0.01, endAt - 0.015));
      env.gain.exponentialRampToValueAtTime(0.0001, endAt + release);

      oscA.connect(mixA);
      oscB.connect(mixB);
      oscSub.connect(mixSub);
      mixA.connect(filter);
      mixB.connect(filter);
      mixSub.connect(filter);
      filter.connect(env);
      env.connect(voiceBus);

      attachDelayedVibrato(
        [oscA.detune, oscB.detune],
        Math.min(11, vibratoAmount * 0.75),
        stopTime,
      );

      oscA.start(startAt);
      oscB.start(startAt);
      oscSub.start(startAt);
      oscA.stop(stopTime);
      oscB.stop(stopTime);
      oscSub.stop(stopTime);
      stoppableNodes.push(oscA, oscB, oscSub);
      return stopTime;
    }

    if (patch === "bell") {
      // Crystalline 2-operator FM electric bell / celesta with decaying metallic modulation index.
      const release = Math.min(0.85, Math.max(0.32, duration * 0.9));
      const endAt = startAt + duration;
      const stopTime = endAt + release + 0.05;

      const carrier = ctx.createOscillator();
      carrier.type = "sine";
      carrier.frequency.setValueAtTime(hz, startAt);

      const mod = ctx.createOscillator();
      mod.type = "sine";
      mod.frequency.setValueAtTime(hz * 3.0, startAt);

      const modGain = ctx.createGain();
      const peakIndex = Math.min(1800, hz * 2.1);
      modGain.gain.setValueAtTime(peakIndex, startAt);
      modGain.gain.exponentialRampToValueAtTime(
        Math.max(4, hz * 0.08),
        startAt + Math.min(0.42, duration + release * 0.45),
      );

      const overtone = ctx.createOscillator();
      overtone.type = "sine";
      overtone.frequency.setValueAtTime(Math.min(9000, hz * 2.0), startAt);
      const overtoneGain = ctx.createGain();
      overtoneGain.gain.setValueAtTime(0.16 * polyScale, startAt);
      overtoneGain.gain.exponentialRampToValueAtTime(
        0.0001,
        startAt + Math.min(0.28, duration + 0.15),
      );

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, startAt);
      env.gain.linearRampToValueAtTime(0.82 * polyScale, startAt + 0.004);
      env.gain.exponentialRampToValueAtTime(
        0.34 * polyScale,
        startAt + Math.min(0.22, duration * 0.7),
      );
      env.gain.exponentialRampToValueAtTime(0.0001, endAt + release);

      mod.connect(modGain);
      modGain.connect(carrier.frequency);
      carrier.connect(env);
      overtone.connect(overtoneGain);
      overtoneGain.connect(voiceBus);
      env.connect(voiceBus);

      carrier.start(startAt);
      mod.start(startAt);
      overtone.start(startAt);
      carrier.stop(stopTime);
      mod.stop(stopTime);
      overtone.stop(stopTime);
      stoppableNodes.push(carrier, mod, overtone);
      return stopTime;
    }

    if (patch === "pluck") {
      // Warm percussive kalimba/marimba pluck with snappy filter sweep & mallet click.
      const release = Math.min(0.42, Math.max(0.18, duration * 0.65));
      const endAt = startAt + duration;
      const stopTime = endAt + release + 0.04;

      const osc = ctx.createOscillator();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(hz, startAt);
      const oscHarm = ctx.createOscillator();
      oscHarm.type = "sawtooth";
      oscHarm.frequency.setValueAtTime(hz * 2, startAt);
      oscHarm.detune.setValueAtTime(4, startAt);

      const harmGain = ctx.createGain();
      harmGain.gain.setValueAtTime(0.26 * polyScale, startAt);
      harmGain.gain.exponentialRampToValueAtTime(0.0001, startAt + 0.09);

      const filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.Q.setValueAtTime(1.6, startAt);
      filter.frequency.setValueAtTime(Math.min(10000, hz * 7), startAt);
      filter.frequency.exponentialRampToValueAtTime(Math.max(420, hz * 1.45), startAt + 0.11);

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, startAt);
      env.gain.linearRampToValueAtTime(0.95 * polyScale, startAt + 0.003);
      env.gain.exponentialRampToValueAtTime(0.0001, endAt + release);

      // Tiny 9ms mallet strike transient
      const click = ctx.createBufferSource();
      click.buffer = noiseBuffer;
      const clickBp = ctx.createBiquadFilter();
      clickBp.type = "bandpass";
      clickBp.frequency.setValueAtTime(Math.min(4800, hz * 3.2), startAt);
      clickBp.Q.setValueAtTime(2.5, startAt);
      const clickEnv = ctx.createGain();
      clickEnv.gain.setValueAtTime(0.22 * polyScale, startAt);
      clickEnv.gain.exponentialRampToValueAtTime(0.0001, startAt + 0.011);

      osc.connect(filter);
      oscHarm.connect(harmGain);
      harmGain.connect(filter);
      filter.connect(env);
      env.connect(voiceBus);

      click.connect(clickBp);
      clickBp.connect(clickEnv);
      clickEnv.connect(voiceBus);

      osc.start(startAt);
      oscHarm.start(startAt);
      click.start(startAt, Math.random() * 0.8);
      osc.stop(stopTime);
      oscHarm.stop(stopTime);
      click.stop(startAt + 0.02);
      stoppableNodes.push(osc, oscHarm, click);
      return stopTime;
    }

    if (patch === "pad") {
      // Lush stereo-detuned 3-voice ethereal pad with slow swell and silky release.
      const attack = Math.min(0.18, Math.max(0.05, duration * 0.35));
      const release = Math.min(0.75, Math.max(0.32, duration * 0.85));
      const endAt = startAt + duration;
      const stopTime = endAt + release + 0.06;

      const filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.Q.setValueAtTime(1.2, startAt);
      filter.frequency.setValueAtTime(Math.max(450, hz * 1.6), startAt);
      filter.frequency.exponentialRampToValueAtTime(
        Math.min(5400, hz * 3.6),
        startAt + attack * 1.4,
      );
      filter.frequency.exponentialRampToValueAtTime(Math.max(420, hz * 1.4), endAt + release);

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, startAt);
      env.gain.linearRampToValueAtTime(0.62 * polyScale, startAt + attack);
      env.gain.setValueAtTime(0.58 * polyScale, Math.max(startAt + attack + 0.01, endAt));
      env.gain.exponentialRampToValueAtTime(0.0001, endAt + release);

      const detunes = [-9.5, 0, 9.5];
      const types: ReadonlyArray<OscillatorType> = ["sawtooth", "triangle", "sawtooth"];
      const detuneParams: Array<AudioParam> = [];
      for (let v = 0; v < detunes.length; v++) {
        const osc = ctx.createOscillator();
        osc.type = types[v]!;
        osc.frequency.setValueAtTime(initHz, startAt);
        if (glideTime > 0) {
          osc.frequency.exponentialRampToValueAtTime(hz, startAt + glideTime);
        }
        osc.detune.setValueAtTime(detunes[v]!, startAt);
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(v === 1 ? 0.44 : 0.24, startAt);
        osc.connect(gain);
        gain.connect(filter);
        osc.start(startAt);
        osc.stop(stopTime);
        stoppableNodes.push(osc);
        detuneParams.push(osc.detune);
      }

      filter.connect(env);
      env.connect(voiceBus);
      attachDelayedVibrato(detuneParams, Math.min(9, vibratoAmount * 0.6), stopTime);
      return stopTime;
    }

    // Default "whistle" patch: organic breathy flute/whistle with realistic air-jet chiff & narrow breath noise.
    const release = Math.min(0.14, Math.max(0.055, duration * 0.28));
    const endAt = startAt + duration;
    const stopTime = endAt + release + 0.04;

    const oscFund = ctx.createOscillator();
    oscFund.type = "sine";
    const oscSecond = ctx.createOscillator();
    oscSecond.type = "sine";

    // Subtle organic 14ms lip-attack settle on articulated notes (zero theremin slide).
    if (glideTime > 0 && prevHz !== null) {
      oscFund.frequency.setValueAtTime(prevHz, startAt);
      oscFund.frequency.exponentialRampToValueAtTime(hz, startAt + glideTime);
      oscSecond.frequency.setValueAtTime(prevHz * 2, startAt);
      oscSecond.frequency.exponentialRampToValueAtTime(hz * 2, startAt + glideTime);
    } else {
      oscFund.frequency.setValueAtTime(hz * 0.992, startAt);
      oscFund.frequency.exponentialRampToValueAtTime(hz, startAt + 0.015);
      oscSecond.frequency.setValueAtTime(hz * 1.984, startAt);
      oscSecond.frequency.exponentialRampToValueAtTime(hz * 2, startAt + 0.015);
    }

    const fundGain = ctx.createGain();
    fundGain.gain.setValueAtTime(0.76 * polyScale, startAt);
    const secondGain = ctx.createGain();
    secondGain.gain.setValueAtTime(0.075 * polyScale, startAt);

    // Pitch-tracked airy lip-turbulence breath layer + crisp attack chiff
    const breathSrc = ctx.createBufferSource();
    breathSrc.buffer = noiseBuffer;
    breathSrc.loop = true;
    const breathBp = ctx.createBiquadFilter();
    breathBp.type = "bandpass";
    breathBp.frequency.setValueAtTime(Math.min(5800, hz * 1.04), startAt);
    breathBp.Q.setValueAtTime(5.5, startAt);
    const breathGain = ctx.createGain();
    breathGain.gain.setValueAtTime(0.0001, startAt);
    breathGain.gain.linearRampToValueAtTime(0.24 * polyScale, startAt + 0.008);
    breathGain.gain.exponentialRampToValueAtTime(0.055 * polyScale, startAt + 0.032);
    breathGain.gain.setValueAtTime(0.05 * polyScale, Math.max(startAt + 0.035, endAt - 0.015));
    breathGain.gain.exponentialRampToValueAtTime(0.0001, endAt + release * 0.7);

    const toneFilter = ctx.createBiquadFilter();
    toneFilter.type = "lowpass";
    toneFilter.frequency.setValueAtTime(Math.min(6400, hz * 3.8), startAt);

    const env = ctx.createGain();
    const attack = Math.min(0.024, duration * 0.22);
    env.gain.setValueAtTime(0.0001, startAt);
    env.gain.linearRampToValueAtTime(0.9, startAt + attack);
    env.gain.setValueAtTime(0.84, Math.max(startAt + attack + 0.008, endAt - 0.014));
    env.gain.exponentialRampToValueAtTime(0.0001, endAt + release);

    oscFund.connect(fundGain);
    oscSecond.connect(secondGain);
    fundGain.connect(toneFilter);
    secondGain.connect(toneFilter);
    toneFilter.connect(env);
    env.connect(voiceBus);

    breathSrc.connect(breathBp);
    breathBp.connect(breathGain);
    breathGain.connect(voiceBus);

    attachDelayedVibrato(
      [oscFund.detune, oscSecond.detune],
      Math.min(13, vibratoAmount * 0.85),
      stopTime,
    );

    oscFund.start(startAt);
    oscSecond.start(startAt);
    breathSrc.start(startAt, Math.random() * 1.1);
    oscFund.stop(stopTime);
    oscSecond.stop(stopTime);
    breathSrc.stop(stopTime);
    stoppableNodes.push(oscFund, oscSecond, breathSrc);
    return stopTime;
  };

  let cursor = now;
  let prevPrimaryHz: number | null = null;
  let latestStopAt = now + 0.5;

  for (let i = 0; i < resolved.length; i++) {
    const note = resolved[i]!;
    if (note.pause > 0.005) {
      cursor += note.pause;
      prevPrimaryHz = null;
    }
    const startAt = cursor;
    // Slight staccato breathing gap between non-glided repeated/articulated notes for crisp phrasing.
    const nextNote = resolved[i + 1];
    const articulatedGap =
      nextNote && !nextNote.glide && nextNote.pause <= 0.005 && patch !== "pad"
        ? Math.min(0.018, note.duration * 0.1)
        : 0;
    const soundingDuration = Math.max(0.035, note.duration - articulatedGap);
    const polyScale = 1 / Math.sqrt(note.chordFreqs.length);

    for (const chordHz of note.chordFreqs) {
      const voiceStop = scheduleVoiceNote(
        chordHz,
        note.chordFreqs.length === 1 ? prevPrimaryHz : null,
        startAt,
        soundingDuration,
        note.glide && i > 0,
        note.vibrato,
        polyScale,
      );
      if (voiceStop > latestStopAt) latestStopAt = voiceStop;
    }

    prevPrimaryHz = note.freq;
    cursor = startAt + note.duration;
  }

  const phraseSeconds = Math.max(0.15, cursor - now);

  activeCleanup = () => {
    const t = ctx.currentTime;
    try {
      masterGain.gain.cancelScheduledValues(t);
      masterGain.gain.setTargetAtTime(0.0001, t, 0.015);
      for (const node of stoppableNodes) {
        try {
          node.stop(t + 0.06);
        } catch {
          // Already stopped.
        }
      }
    } catch {
      // Context already closed.
    }
  };

  // Sync subtle visual shimmer pulse on Orb while the synth plays.
  if (pulseTimer !== null) {
    window.clearInterval(pulseTimer);
  }
  const startedMs = performance.now();
  const phraseMs = Math.round(phraseSeconds * 1000);
  const holdMs = phraseMs + 320;
  activeWhistleEndsAtMs = startedMs + holdMs;
  notifyWhistleState(true);
  if (activeWhistleEndTimer !== null) {
    window.clearTimeout(activeWhistleEndTimer);
  }
  activeWhistleEndTimer = window.setTimeout(() => {
    activeWhistleEndTimer = null;
    activeWhistleEndsAtMs = 0;
    notifyWhistleState(false);
  }, holdMs);

  pulseTimer = window.setInterval(() => {
    const elapsed = performance.now() - startedMs;
    if (elapsed >= phraseMs) {
      if (pulseTimer !== null) {
        window.clearInterval(pulseTimer);
        pulseTimer = null;
      }
      return;
    }
    const u = elapsed / phraseMs;
    const wave = Math.sin(u * Math.PI) * (0.45 + 0.35 * Math.sin(elapsed * 0.025));
    liveVoiceAudioTelemetry.treble = Math.max(liveVoiceAudioTelemetry.treble, wave);
    liveVoiceAudioTelemetry.outputLevel = Math.max(
      liveVoiceAudioTelemetry.outputLevel,
      wave * 0.72,
    );
  }, 32);

  return {
    played: true,
    patch,
    preset: presetName,
    ...(parsedSheet
      ? { sheetFormat: parsedSheet.format, bpm: parsedSheet.bpm, key: parsedSheet.key }
      : {}),
    noteCount: resolved.length,
    durationMs: phraseMs,
  };
}
