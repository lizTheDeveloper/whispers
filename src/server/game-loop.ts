import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { DmAgent, childToneRule, ratingToneRule, childrenInParty, wantsGentlePeril, describeRelationships, introduceCharacter, pronounsFor, type PartyMember } from './agents/dm.js';
import { CharacterAgent, type PartyMemberView } from './agents/character.js';
import type { DmNarration as DmNarrationResult, DmOpening } from './agents/schemas.js';
import { ExtractorAgent } from './agents/extractor.js';
import { WorldBible } from './world-bible.js';
import { getInfluences, setCampaignPaused, setCampaignPhase } from './room.js';
import { loadStockScenario, getWorldSeed, seedWorld } from './world-seed.js';
import { CharacterMemoryStore } from './character-memory.js';
import { callProse, isLlmAbort, runWithLlmSignal } from './agents/llm-client.js';
import { findPronounConflicts, ownKinNouns, repairChildNouns, repairGenderedNouns, sheetWithNeutralNouns, type PronounMember } from './pronoun-consistency.js';
import { rollDice } from './dice.js';
import { saveCheckpoint, loadCheckpoint, type CheckpointData } from './checkpoint.js';
import { floorBackstop, withoutFloorBreaches, minorsInParty, describesChild, describesAdult, childReferencesIn, addProtected, type ProtectedPerson, type FloorCandidate } from './safety-floor.js';
import { campaignWantsGentlePeril, hostSetupMessages, tableRating, setStoredContentRating, storedContentRating, type TableRating } from './content-rating.js';
import { ratingPolicy, ratingChangeLine, parseContentRating, type ContentRating, type RatingPolicy } from '../shared/rating.js';
import { appendReplayEntry, recordReplayBroadcast } from './replay-log.js';
import { getSessionTokenForCharacter } from './room.js';
import { trustHint as trustHintLine } from './trust-hint.js';
import { pacingFromEnv, ReadingClock } from './pacing.js';
import { LineRotation, invokeLines, compelLines, gentleCompelLines, gentleAdultCompelLines, appendBeat, withoutStockBeats } from './template-lines.js';
import { runInSafetyScope, withSafetyScope, type ContextTurn } from './child-safety/reporter.js';
import { redactLog } from './child-safety/sink.js';
import { gateGentleTone, gateChildOptions, gateChildThought, type ToneJudge, type ToneListJudge, type ToneKind } from './tone-gate.js';
import { castPronounLine, correctNpcPronouns, npcPronounBlock, seedNpcPronouns, npcsMet, partyRolesLine } from './npc-pronouns.js';
import { shortenSuggestion, lowerFirst, endSentence, npcPronounInNarration, askWhatHidingChip, hearThemOutChip } from './whisper-suggestions.js';
import { PLAIN_PROSE_STYLE } from './agents/style.js';
import { generateSceneImage, clearCampaignImageCache } from './image-gen.js';
import { campaignMode } from './folkfork-mode.js';
import { transcriptVisibleTo, storyLines } from './transcript-visibility.js';
import type { Character, CharacterDefinition, CharacterState, TranscriptMessage, RoomState, WorldSeed } from '../shared/types.js';
import type { PauseReason, ServerMessage } from '../shared/protocol.js';
import {
  premiseImpliesArrival, hasArrivalBeat, fallbackArrival, narratesTransport,
  repairAddress, namesInNarration, withoutPartyEntities, type AddressTerm,
  TAKEN_OUT, isTakenOut, recoverAtSceneBreak, declaredTakenOut, aidsCharacter,
  kinAddressTerms, highConceptsToNames, sheetPhrases, isSheetPhraseName, sheetPhrasesToNames, optionsWithoutSheetBeings, type SheetOwner, takenOutLine, outcomeLines, whisperInboxMessage,
  withoutWhisperMentions, withoutDmWhispers, narratesItemTransferRecently, narratedItemEvents, declaredTakes, confirmsClaim, sameItem, usesMissingItems, reconcileItemChanges, releasedInAction, isStack, withoutHeldParaphrases, withoutGoneThings, companionsNotYou, optionsWithoutGoneItems, eatenByReceiver, optionsWithoutMouthedThings, changedSpan, softenForChildren, ownWordsForCompanions, repeatsRecentBeat, withoutRepeatedSentences, softenEnding, bleakEnding, closeOpenEnding, tidyQuotes, spokenOrNull, withoutInventedPcSurnames, withoutCount, itemCount, lessOne,
  withoutItemLikeEntities, isSilentThing, optionsWithoutUnheldHolds, narratesGoneItemInHand,
  withoutMechanics, withoutStrayPronounAfterName, fixIndefiniteArticles, withoutTheAfterArticle, optionsInPresent, withoutEchoedAction, actorPicksUp, mergeCount, troubleShown, repairKinWordAsVerb, withoutCharacterReading, type MechanicSheet,
} from './narrative-guards.js';
import { checkedWhisperVerdict } from './whisper-verdict.js';
import { referTo } from '../shared/pronouns.js';
import { startingKit } from './starting-kit.js';
import { planItemMoves, endingItemsBlock, type ItemMove, type AppliedMove } from './item-moves.js';
import { SENTENCE_SPLIT, splitSentences } from './sentences.js';
import { shortName } from '../shared/names.js';

/**
 * Consecutive turns with no whisper from any human before the table pauses
 * itself (reason 'quiet'). One idle open tab used to keep a game spending
 * ~5 LLM calls a turn all the way to the session cap.
 */
export const QUIET_TURNS_BEFORE_PAUSE = 6;
// How long a character waits for a whisper before deciding alone. Read once
// at import (like index.ts's ROOM_TEARDOWN_GRACE_MS) so tests can shrink it.
const WHISPER_WINDOW_MS = parseInt(process.env.WHISPER_WINDOW_MS ?? '30000', 10);
// The first window of a session opens right after the arrival, the
// introductions and the first scene's narration land at once — a wall of
// text. Seen live: a player reading it (or on another tab) first saw the
// window at 3s left and lost the turn. It gets a second window's worth of
// reading time on top.
const FIRST_WHISPER_WINDOW_MS = parseInt(process.env.FIRST_WHISPER_WINDOW_MS ?? String(WHISPER_WINDOW_MS * 2), 10);

const BASE_COMPACTION_THRESHOLD = 35;
const BASE_COMPACTION_KEEP_RECENT = 12;

/** Result of routing one whisper through GameLoop.handleWhisper. */
export interface WhisperAck {
  status: 'delivered' | 'queued' | 'rejected';
  characterId: string | null;
  characterName: string | null;
  message: string;
}

const TITLES = new Set(['dame', 'sir', 'lord', 'lady', 'prince', 'princess', 'king', 'queen', 'duke', 'duchess', 'count', 'countess', 'baron', 'baroness', 'master', 'captain', 'elder', 'chief', 'sister', 'brother', 'father', 'mother', 'doctor', 'professor']);
/** "she/her" → she, "he/him" → he, anything else → they. */
function pronounKey(p: string | null | undefined): 'she' | 'he' | 'they' {
  return /^\s*she\b/i.test(p ?? '') ? 'she' : /^\s*he\b/i.test(p ?? '') ? 'he' : 'they';
}

/** The name a person is called by — never a title (round 22: "Sir Aldric Vey" is "Aldric"). */
function getFirstName(fullName: string): string {
  return shortName(fullName);
}

// The gentle-peril read moved to content-rating.ts with the rating (round 20); re-exported for existing importers.
export { campaignWantsGentlePeril, hostSetupMessages };

/** Grounding for the epilogue and closing reflections, stated once so both say the same thing. */
const ENDING_FACTS_RULE = 'Items and places: who holds an item and where something is are exactly as the lists given say — an item handed over is no longer the party\'s; a room belongs to the place the record puts it in. Never say an item was handed over, given, taken or put anywhere unless the item list or the record says so — a plan, a hope or a memory of someone eyeing it is not the item changing hands. A question listed as still open stays open: do not answer it. If you are not sure where something happened or who has an item, do not say.';

/**
 * The epilogue narrates the record, and only the record. Live: "Liz clutched
 * the Brass Ruler" then "forced her to drop the ruler" (she never dropped
 * it), and "suspended by Odo's… interruption" (Liz froze the beetle herself).
 */
export const EPILOGUE_RECORD_RULE = 'Do not narrate any action that is not in the record — nobody drops, grabs, loses, gives, freezes or rescues anything unless the record says so. What a character did stays theirs: never credit it to someone else\'s interruption or help. The last rulings are the final word on how things stand; a character still holds what the Characters list says they carry.';
export const EPILOGUE_TEMPERATURE = 0.5;
/**
 * How many turns a thing a party member set down still goes with the party
 * (round 19, KAZQX3: set down in the lobby on turn 10, picked up in the
 * Umbrella Aisle on turn 11). Two rounds of a two-character party.
 */
const RECENT_DROP_TURNS = 4;

/**
 * Ending prose the whole table reads (the epilogue): no sentence about the
 * whisper or a voice — each belongs to one player — and, at a gentle table,
 * the last images softened (softenEnding).
 */
export function publicEnding(text: string, gentle: boolean | { soften: boolean; warmEnding: boolean }): string {
  if (!text) return text;
  // Round 20: by the rating — the softener at gentle, the ending softener wherever endings land warm.
  const { soften, warmEnding } = typeof gentle === 'boolean' ? { soften: gentle, warmEnding: gentle } : gentle;
  const kept = text.split(SENTENCE_SPLIT).filter(s => withoutWhisperMentions(s) === s);
  let out = kept.length > 0 ? kept.join(' ') : text;
  if (out !== text) console.log(`[guard] whisper mention removed from the ending: ${changedSpan(text, out)}`);
  if (soften) out = softenForChildren(out);
  if (warmEnding) out = softenEnding(out);
  return out;
}

/**
 * A closing reflection as the table sees it. It is broadcast to everyone
 * (the "[Final reflection]" action line), so it is public: live (Z9JKG2)
 * Biz's said "I do not know if the voice that told me to stay next to Mom
 * was right to trust." The clause about the voice goes (the same filter as
 * a public action); the character's kin word is theirs (ownKinNouns); a
 * gentle table's reflection is softened, ending included.
 */
/** The words a bleak ending is quoted by in the tone gate's feedback: the last sentence bleakEnding reads as bleak (else the last one). */
export function closingWords(text: string): string {
  const sentences = text.trim().split(/\n+/).flatMap(line => splitSentences(line.replace(/^(?:SPOKEN|THOUGHT):\s*/i, ''))).map(x => x.trim()).filter(Boolean);
  const bleak = sentences.filter(x => bleakEnding(x));
  return (bleak[bleak.length - 1] ?? sentences[sentences.length - 1] ?? text.trim()).slice(0, 200);
}

export function publicReflection(raw: string, opts: { self?: PronounMember; members: PronounMember[]; familyTable: boolean; /** Round 20: the ending softener (default: familyTable). */ warmEnding?: boolean; addressTerms?: AddressTerm[]; /** Companions and what they hold: "your key" in the thought is theirs by name (round 19). */ companions?: Array<{ name: string; inventory: string[] }> }): { spoken?: string; thought?: string } {
  const text = raw.trim();
  const spokenMatch = text.match(/SPOKEN:\s*"?([^"\n]+)"?/i);
  const thoughtMatch = text.match(/THOUGHT:\s*(.+)/i);
  const terms = opts.addressTerms ?? [];
  const own = (t: string | undefined, spoken: boolean): string | undefined => {
    if (!t) return t;
    // Round 13 (WXKC2C): Biz's last words were "We are still in the queue,
    // Liz, because…" — Biz calls her "Mom", at the end as in play.
    let out = terms.length > 0 ? repairAddress(t, terms, { vocative: spoken }) : t;
    // …and round 14 (7RAAQ7): "I am safe in Liz's grip" is "Mom's grip" — in
    // their own last words, Biz's word for Liz is "Mom" everywhere.
    out = ownWordsForCompanions(out, terms);
    out = opts.self ? ownKinNouns(out, opts.self, opts.members) : out;
    out = withoutWhisperMentions(out);
    if (opts.familyTable && out) out = softenForChildren(out);
    if ((opts.warmEnding ?? opts.familyTable) && out) out = softenEnding(out);
    return (spoken ? spokenOrNull(out.trim()) : out.trim()) || undefined;
  };
  // The thought is a first-person monologue: "the key in your pocket" is Biz's (round 19, KAZQX3).
  const thought = thoughtMatch?.[1]?.trim();
  return { spoken: own(spokenMatch?.[1]?.trim(), true), thought: own(thought && opts.companions ? companionsNotYou(thought, opts.companions) : thought, false) };
}

/** A character's condition as it stands now: only consequences they still carry (a recovered one is gone from state). */
export function currentCondition(state: Pick<CharacterState, 'consequences'>): string {
  const now = state.consequences.map(c => (c === TAKEN_OUT ? 'taken out' : c));
  return now.length > 0 ? `current injuries: ${now.join(', ')}` : 'no current injuries';
}

/** "she/her" → "her", "he/him" → "him", "they/them" → "them", "xe/xem" → "xem"; null when not stated. */
function objectPronoun(pronouns: string | undefined | null): string | null {
  const parts = pronouns?.trim().toLowerCase().split(/[\/,\s]+/).filter(Boolean) ?? [];
  if (parts.length === 0) return null;
  if (parts[1]) return parts[1];
  return parts[0] === 'she' ? 'her' : parts[0] === 'he' ? 'him' : parts[0] === 'they' ? 'them' : null;
}

/**
 * The status line shown with a whisper prompt: "Liz is under heavy stress."
 * A pull from the trouble is its own sentence, in the character's own
 * pronouns — or their name when nobody has stated any.
 */
export function characterStatusLine(opts: {
  name: string;
  pronouns?: string | null;
  trouble: string;
  states: string[];
  troublePull: boolean;
}): string {
  const sentences: string[] = [];
  if (opts.states.length > 0) sentences.push(`${opts.name} is ${opts.states.join(', ')}.`);
  if (opts.troublePull) {
    const obj = objectPronoun(opts.pronouns);
    sentences.push(obj
      ? `${opts.name}'s trouble, "${opts.trouble}", is weighing on ${obj}.`
      : `The trouble "${opts.trouble}" is weighing on ${opts.name}.`);
  }
  if (sentences.length === 0) sentences.push(`${opts.name} is focused and alert.`);
  return sentences.join(' ');
}

/** DmAgent.resolve's arguments after the context. */
type ResolveArgs = Parameters<DmAgent['resolve']> extends [unknown, ...infer R] ? R : never;

export class GameLoop {
  private dm: DmAgent;
  private characterAgent = new CharacterAgent();
  private extractor = new ExtractorAgent();
  private worldBible: WorldBible;
  private memoryStore: CharacterMemoryStore;
  private transcript: TranscriptMessage[] = [];
  private state: RoomState;
  private characters = new Map<string, Character>();
  /**
   * World items a player declared taking ("Scoop up the Fading Form…") that
   * no ruling has shown in their hands yet, with how many more DM beats may
   * confirm it (confirmsClaim). Volatile: a restart forgets an unconfirmed
   * claim, never an item already in an inventory.
   */
  private itemClaims = new Map<string, Array<{ item: string; beats: number }>>();
  /**
   * Things that left the party in play — given away, eaten, lost — so the
   * characters' own prompts and options stop reaching for them (live
   * WXKC2C: "I use the granola bar to bribe Unit 7-G…" after it went to
   * Barnaby). Volatile; a starting-kit item not on anyone's line counts as
   * gone anyway (goneItems).
   */
  private itemsLeftParty: string[] = [];
  /**
   * Things a party member set down in the world by an itemMove (Liz's pen
   * scattered from her torn tote, the Silver Key slipping from Biz's
   * fingers): no longer on hand, but not gone for good — they can be picked
   * up again. Volatile, like itemsLeftParty.
   */
  private itemsDropped: string[] = [];
  /**
   * The itemMoves that stood, by turn (round 19, KAZQX3): the last beat's,
   * so a ruling that re-sends one is not applied twice; and what the party
   * set down lately, which goes with them when the scene moves on.
   */
  private recentItemMoves: Array<{ turn: number; move: AppliedMove }> = [];
  private pendingWhisperResolve: ((text: string | null) => void) | null = null;
  private pendingWhisperCharacterId: string | null = null;
  // Out-of-window whispers wait here for their character's next decision
  // window instead of evaporating (MUL-73). Volatile by design: a whisper
  // is a live attempt to speak, not durable state — after a server restart
  // the player is no longer at the table waiting.
  private whisperQueue = new Map<string, string[]>();
  private static readonly WHISPER_QUEUE_LIMIT = 3;
  private stopped = false;
  // Pause/stop plumbing. While paused, the loop parks on resumeGate at its
  // next checkpoint (awaitRunnable) and every in-flight LLM call is aborted
  // through llmAbort, which runScene's whole async tree reads ambiently (see
  // runWithLlmSignal). A resume swaps in a fresh controller.
  private pauseReason: PauseReason | null = null;
  private resumeGate: { promise: Promise<void>; release: () => void } | null = null;
  private llmAbort = new AbortController();
  private quietTurns = 0;
  private pendingWhisperTimer: ReturnType<typeof setTimeout> | null = null;
  private openWhisperPrompt: Extract<ServerMessage, { type: 'whisper-prompt' }> | null = null;
  // The owner-only half of the open prompt (mood, goals, suggestion chips).
  private openWhisperGuidance: Extract<ServerMessage, { type: 'whisper-guidance' }> | null = null;
  // Reading-time pacing (see pacing.ts). The clock knows when the table has
  // read every PUBLIC beat shown so far; pace() holds the next beat until
  // then. A pause freezes what is left of the wait (hold/release).
  private readingClock = new ReadingClock(pacingFromEnv());
  private paceWake: (() => void) | null = null;
  // Wall-clock close of the open whisper window while its countdown runs;
  // null while none is open or while a pause holds it.
  private whisperDeadline: number | null = null;
  private firstWhisperWindow = true;
  private sceneTurnCount = 0;
  // The last few rulings, verbatim, for the ending: "who did what" was
  // lost in scene summaries (live, the epilogue credited Biz with a stair
  // Quillwick revealed).
  private recentRulings: string[] = [];
  private locationTurnCount = 0;
  private lastLocationName = '';
  // True between the narration-only opening and the first DM narration of
  // play, so that narration picks up from the arrival instead of re-setting
  // the stage the table just heard.
  private openingJustDelivered = false;
  /** The server's stock lines (fate-point beats, outcome corrections), rotated per game so none repeats soon. */
  private lines: LineRotation;
  private sceneWhisperStats = new Map<string, { name: string; followed: number; partial: number; ignored: number; trustStart: number; trustEnd: number }>();
  private broadcastFn: (msg: ServerMessage) => void;

  constructor(
    private db: Database.Database,
    private campaignId: string,
    broadcastFn: (msg: ServerMessage) => void,
    private sendToHostFn: (msg: ServerMessage) => void,
    initialState: RoomState,
    // Delivers to the one seat that plays `characterId` (and to no one when
    // nobody does). A character's private thinking travels only this way.
    private sendToOwnerFn: (characterId: string, msg: ServerMessage) => void = () => {},
  ) {
    this.dm = new DmAgent(db);
    // Seeded by the game, so each game's first stock line differs (round 17).
    this.lines = new LineRotation(campaignId);
    this.worldBible = new WorldBible(db);
    this.memoryStore = new CharacterMemoryStore(db);
    this.state = initialState;
    // Everything the game view paints into #narration-log is broadcast
    // through this one funnel, so the playing-phase replay log — the thing
    // that refills a refreshed player's transcript (the playing-phase
    // analog of interview-replay) — is captured here rather than at a
    // dozen call sites. recordReplayBroadcast ignores message kinds that
    // never reach the log. A replay-write failure must never cost a live
    // table its broadcast, hence the try/catch: the log is recovery, play
    // is the product.
    this.broadcastFn = (raw: ServerMessage) => {
      // The narrative guards run here, on the way out, so nothing reaches a
      // player or the replay log unrepaired (see guardMessage).
      const msg = this.guardMessage(raw);
      try {
        recordReplayBroadcast(this.db, this.campaignId, msg);
      } catch (e) {
        console.error('[game-loop] replay-log append failed:', e);
      }
      this.readingClock.mark(msg);
      broadcastFn(msg);
    };
  }

  /**
   * A character's private thinking — their options, the whisper panel's
   * chips, their inner thought — to the seat that plays them and no one
   * else. The host sees it only when the host is that seat. A thought is a
   * log line, so it is also written to the replay log scoped to that seat's
   * session (the whisper-echo pattern), and a refresh restores it for them
   * alone.
   */
  private sendToOwner(characterId: string, raw: ServerMessage): void {
    const msg = this.guardMessage(raw);
    if (msg.type === 'character-thought' || msg.type === 'scene-stats') {
      try {
        const token = getSessionTokenForCharacter(this.db, this.campaignId, characterId);
        if (token) appendReplayEntry(this.db, this.campaignId, msg, token);
      } catch (e) {
        console.error('[game-loop] replay-log append (private) failed:', e);
      }
    }
    // No readingClock.mark here: a private beat must not hold the table.
    this.sendToOwnerFn(characterId, msg);
  }

  /**
   * A character's trust in the voice, stress, fate points, wounds and items —
   * the status line — go to the seat that plays them and no one else. Live, a
   * room broadcast put Liz's trust and FP on Biz's tab during Liz's turn.
   */
  private sendStateUpdate(characterId: string, state: CharacterState): void {
    this.sendToOwner(characterId, { type: 'character-state-update', characterId, state });
  }

  /** A live character's current state, for a (re)joining owner's status line. Null when this loop does not run them. */
  characterState(characterId: string): CharacterState | null {
    return this.characters.get(characterId)?.state ?? null;
  }

  /**
   * Hold the next beat until the table has read the last one. Pause parks
   * here (what is left of the wait resumes with the table); stop wakes it at
   * once. Resolves true to carry on, false once stopped. Every player waits
   * together, because the loop itself waits — the client just shows.
   */
  private async pace(opts: { window?: boolean } = {}): Promise<boolean> {
    for (;;) {
      if (!(await this.awaitRunnable())) return false;
      // A whisper window may open while the last beat's tail is still being
      // read (see WINDOW_READ_OVERLAP_MAX_MS); every other beat waits it out.
      const wait = opts.window ? this.readingClock.remainingBeforeWindowMs() : this.readingClock.remainingMs();
      if (wait <= 0) return true;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { this.paceWake = null; resolve(); }, wait);
        this.paceWake = () => { clearTimeout(timer); this.paceWake = null; resolve(); };
      });
    }
  }

  loadCharacters(): void {
    // A revoked character must not take turns — that is the exact scenario
    // revocation exists to prevent, so this feeds initiativeOrder only rows
    // that are still live.
    const rows = this.db.prepare('SELECT * FROM characters WHERE campaign_id = ? AND revoked_at IS NULL').all(this.campaignId) as any[];
    for (const row of rows) {
      this.characters.set(row.id, {
        id: row.id,
        campaignId: row.campaign_id,
        playerUserId: row.player_user_id,
        definition: JSON.parse(row.definition),
        state: JSON.parse(row.state),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    }
    // A sheet that copied the setup's "her ten-year-old son Biz" reads "kid"
    // to every prompt once Biz is they/them (or has not said). In memory only.
    const members = this.pronounMembers();
    for (const c of this.characters.values()) c.definition = sheetWithNeutralNouns(c.definition, members);
    this.retireSheetPhraseEntities();
  }

  /**
   * World-bible rows an older extraction made out of a party sheet ("Wanders
   * Off After Anything Shiny", an NPC) are retired — marked not alive, not
   * deleted — so no summary, prompt or chip offers them as beings again.
   */
  private retireSheetPhraseEntities(): void {
    try {
      const phrases = this.allSheetPhrases();
      if (phrases.length === 0) return;
      const rows = this.db.prepare('SELECT id, name FROM entities WHERE campaign_id = ? AND alive = 1').all(this.campaignId) as Array<{ id: string; name: string }>;
      for (const r of rows) {
        if (!isSheetPhraseName(r.name, phrases)) continue;
        this.db.prepare('UPDATE entities SET alive = 0 WHERE id = ?').run(r.id);
        console.log(`[world-bible] "${r.name}" is a party trait, not a being — retired`);
      }
    } catch (e) {
      console.error('[world-bible] retiring sheet-phrase entities failed:', e);
    }
  }

  /** Every party member's sheet phrases (high concept, trouble, aspects, stunt names). */
  private allSheetPhrases(): string[] {
    return Array.from(this.characters.values()).flatMap(c => sheetPhrases(c.definition));
  }

  /** Each party member with their sheet phrases, for the sheet-phrase guards. */
  private sheetOwners(): SheetOwner[] {
    return Array.from(this.characters.values()).map(c => ({ name: c.definition.name, phrases: sheetPhrases(c.definition) }));
  }

  /**
   * The host's veto during play. Deleting from `this.characters` is what
   * actually does the work — every derived value reads from that map:
   * partySize is `this.characters.size`, partyMembers and the observer
   * loop iterate it, and processTurn already opens with
   * `const character = this.characters.get(characterId); if (!character)
   * return;`, so once this runs the revoked character's turn is a no-op
   * even if a round already in flight still has their id queued.
   *
   * `initiativeOrder` is reassigned via `filter`, never spliced in place.
   * runScene's round loop — `for (const charId of this.state.initiativeOrder)`
   * — has an `await` inside it, making it a live iterator over whatever
   * array `this.state.initiativeOrder` currently points at. Splicing would
   * mutate that same array out from under the in-flight iterator and shift
   * a later character's turn, silently skipping them. Reassigning binds a
   * new array instead, so the in-flight iterator keeps walking the old one
   * safely to completion, and every round built after this call reads the
   * new, revoked-character-free one.
   *
   * Deletion above is synchronous and unconditional — callers can read
   * `partySize` immediately after this returns and see the drop, same as
   * before. What's new is the check after it: revoking the last character
   * used to leave `initiativeOrder` empty with nothing else keyed to that
   * fact. `processTurn` is never called, so `currentTurn`/`sceneTurnCount`
   * (only incremented inside it) freeze — which is exactly the counters
   * `sessionHardLimit` and every round-count guard in `runScene` are keyed
   * off of — while `runScene`'s tail recursion has no idea any of that
   * happened and keeps calling the DM for narration every pass, unbounded,
   * stoppable only by the host hitting end-game. That is the same "nothing
   * left to stop it" failure start-game's own `countLiveCharacters === 0`
   * guard exists to prevent — this is just the same hole reached mid-game
   * instead of before it starts.
   *
   * Emptying the party ends the session rather than merely halting it,
   * because 'ended' is the only terminal phase the client already renders
   * (there is no separate "halted" phase in GamePhase to build a UI for),
   * and reusing `endGame()` — the exact path the host's own end-game
   * button drives — means an empty-party revoke gets the same epilogue and
   * phase-change broadcast as any other session end, not a bespoke dead
   * end. `endGame()` itself calls `stop()` first, so `this.stopped` flips
   * before the `await` below, which is what actually breaks `runScene`'s
   * recursion (every recursive call checks it) rather than the empty
   * `initiativeOrder` doing that job.
   *
   * Returns whether this call ended the game, so the caller (which owns
   * the `gameLoops` map this class has no reference to) knows to remove
   * this now-stopped loop from it — never leave a stopped loop parked in
   * that map as a zombie entry.
   *
   * `onEmptied`, if given, runs synchronously the instant emptying is
   * detected — BEFORE the `endGame()` await below, which includes a
   * multi-second epilogue generation call. This class has no reference to
   * the campaigns table (that's the caller's job, same as start-game's DB
   * write happening in index.ts, not here), but the caller needs to make
   * its own DB phase write at exactly this point, not after `endGame()`
   * resolves: end-game's own handler writes 'ended' to the DB BEFORE
   * calling `endGame()`, so the DB and the broadcast it eventually sends
   * agree on order. Awaiting this method fully before writing the DB phase
   * would reverse that — the DB would still say 'playing' for as long as
   * epilogue generation takes, after every connected client was already
   * told 'ended'.
   */
  async revokeCharacter(characterId: string, onEmptied?: () => void): Promise<boolean> {
    this.characters.delete(characterId);
    // The default rating reads the party (a child PC): read it again.
    this.ratingCache = null;
    this.state.initiativeOrder = this.state.initiativeOrder.filter(id => id !== characterId);
    this.drainWhisperQueue(characterId);
    if (this.characters.size === 0 && !this.stopped) {
      onEmptied?.();
      await this.endGame();
      return true;
    }
    return false;
  }

  /** How many characters this loop is actually running turns for right now — the same count `runScene`'s own pacing math already reads off `this.characters.size` in half a dozen places. Exposed read-only for tests to confirm a revoke actually shrinks it. */
  get partySize(): number {
    return this.characters.size;
  }

  /**
   * The live party, id+name only — enough for the host's revoke UI to list
   * who is still at the table and for a rejoining client to resolve a
   * character-revoked broadcast to a name. Read fresh off `this.characters`
   * on every call rather than cached, so it never drifts from what
   * `revokeCharacter` above has actually deleted.
   */
  get rosterSnapshot(): Array<{ id: string; name: string }> {
    return Array.from(this.characters.values()).map(c => ({ id: c.id, name: c.definition.name }));
  }

  async start(): Promise<void> {
    this.loadCharacters();

    const checkpoint = loadCheckpoint(this.db, this.campaignId);
    const resuming = Boolean(checkpoint && checkpoint.state.currentTurn > 0);
    if (checkpoint && resuming) {
      this.state = { ...this.state, ...checkpoint.state, phase: 'playing' };
      this.state.initiativeOrder = Array.from(this.characters.keys());
      this.sceneTurnCount = checkpoint.state.sceneTurnCount ?? 0;
      this.lines.restore(checkpoint.state.stockLines);
      // Round 20: a rating the host chose, restored from the checkpoint when
      // the campaign row lost it (the row is the source of truth when set).
      const checkpointRating = parseContentRating(checkpoint.state.contentRating);
      if (checkpointRating && !storedContentRating(this.db, this.campaignId)) {
        setStoredContentRating(this.db, this.campaignId, checkpointRating);
        this.ratingCache = null;
        console.log(`[game-loop] content rating ${checkpointRating} restored from the checkpoint`);
      }

      if (checkpoint.transcript && checkpoint.transcript.length > 0) {
        this.transcript = checkpoint.transcript;
        console.log(`[game-loop] Restored ${this.transcript.length} transcript messages from checkpoint`);
      } else {
        const lastScene = this.db.prepare('SELECT summary FROM scenes WHERE campaign_id = ? ORDER BY scene_number DESC LIMIT 1').get(this.campaignId) as any;
        if (lastScene?.summary) {
          this.transcript = [{ role: 'system' as const, content: `[Resumed] ${lastScene.summary}`, timestamp: new Date().toISOString() }];
        }
      }
      console.log(`[game-loop] Resuming from checkpoint: scene ${this.state.currentScene}, turn ${this.state.currentTurn}`);
    } else {
      this.state.phase = 'playing';
      this.state.currentScene = 1;
      this.state.currentTurn = 0;
      this.state.initiativeOrder = Array.from(this.characters.keys());
    }

    this.broadcastFn({ type: 'phase-change', phase: 'playing' });
    // The only source the host's revoke UI (and the room's own
    // character-revoked notices, which need a name to show) has for who is
    // actually at the table — there is no other message that lists the live
    // party once play has started.
    this.broadcastFn({ type: 'character-roster', characters: this.rosterSnapshot });
    const campaign = this.db.prepare('SELECT * FROM campaigns WHERE id = ?').get(this.campaignId) as any;

    // The world bible is seeded when the host accepts the world
    // (accept-world-seed), before anyone makes a character — so there is no
    // seeding left to do here. What start() owes a FRESH table is the
    // opening: the arrival and the introductions, narration only, before any
    // agent acts. A resumed table already had its opening.
    if (!resuming) {
      this.seedPartyRelationships();
      // Under the loop's signal like every other step, so pause and End Game
      // reach the opening's LLM call too.
      await runWithLlmSignal(() => this.llmAbort.signal, () => this.runOpening(campaign));
      if (this.stopped) return;
    }

    await runWithLlmSignal(() => this.llmAbort.signal, () => this.runScene(campaign));
  }

  /** Two names refer to the same person: exact (case-insensitive) or same first name ("Liz" ~ "Liz Harper"). */
  private namesMatch(a: string, b: string): boolean {
    const x = a.trim().toLowerCase();
    const y = b.trim().toLowerCase();
    if (!x || !y) return false;
    return x === y || getFirstName(a).toLowerCase() === getFirstName(b).toLowerCase();
  }

  /** The live party as the DM needs to know it — the real players, never setup placeholders. */
  private partyForDm(opts: { withBackstory?: boolean } = {}): PartyMember[] {
    return Array.from(this.characters.values()).map(c => ({
      ...(opts.withBackstory ? { backstory: c.definition.backstory } : {}),
      name: c.definition.name,
      highConcept: c.definition.highConcept,
      age: c.definition.age,
      pronouns: c.definition.pronouns,
      relationships: c.definition.relationships,
      trouble: c.definition.trouble,
      ...(isTakenOut(c.state) ? { takenOut: true } : {}),
    }));
  }

  private gentlePerilCache: boolean | null = null;

  /**
   * Did the host ask for gentle or cozy peril? Recorded where the host said
   * it — their setup messages and the direction written from them, all
   * stored on the campaign — and read once per game.
   */
  private gentlePeril(): boolean {
    if (this.gentlePerilCache !== null) return this.gentlePerilCache;
    try {
      this.gentlePerilCache = campaignWantsGentlePeril(this.db, this.campaignId);
      if (this.gentlePerilCache) console.log('[game-loop] the host asked for gentle peril — it goes into every turn');
    } catch (e) {
      console.error('[game-loop] could not read the table tone:', e);
      this.gentlePerilCache = false;
    }
    return this.gentlePerilCache;
  }

  /** A child at the table, or a host who asked for gentle peril (before round 20, what switched the gentle path on; now the default rating's input). */
  private familyTable(): boolean {
    return childrenInParty(this.partyForDm()).length > 0 || this.gentlePeril();
  }

  private ratingCache: TableRating | null = null;

  /**
   * The table's content rating (round 20) — the one source of truth every
   * tone path reads through policy(). The host's choice, else the default
   * (gentle for a gentle ask or a child PC, else storybook). Cached; a
   * change (setContentRating) or a revoke refreshes it, so it takes effect
   * from the next DM call.
   */
  tableRating(): TableRating {
    if (this.ratingCache) return this.ratingCache;
    try {
      this.ratingCache = tableRating(this.db, this.campaignId);
    } catch (e) {
      // The rating could not be read: the pre-rating switch decides (gentle for a child or a gentle ask).
      console.error('[game-loop] could not read the content rating:', e);
      this.ratingCache = { rating: this.familyTable() ? 'gentle' : 'storybook', explicit: false, childPresent: this.childNames().length > 0 };
    }
    return this.ratingCache;
  }

  /** The rating's level. */
  rating(): ContentRating {
    return this.tableRating().rating;
  }

  /** What the rating switches on: register, gate criteria, softeners, endings, compel lines, options and thoughts. */
  private policy(): RatingPolicy {
    return ratingPolicy(this.rating());
  }

  /** The gate's tier for a judge's context: only when it is not the gentle judge (which is the default). */
  private toneTier(): { tier?: 'storybook' | 'adventure' | 'floor' } {
    const gate = this.policy().gate;
    return gate && gate !== 'gentle' ? { tier: gate } : {};
  }

  /**
   * The host changed the rating (round 20). Persisted on the campaign row
   * (and in every checkpoint from here on), told to the DM as a line in the
   * transcript, and broadcast to the table with its system line — the next
   * DM call runs at the new rating.
   */
  setContentRating(rating: ContentRating): TableRating {
    setStoredContentRating(this.db, this.campaignId, rating);
    this.ratingCache = null;
    const now = this.tableRating();
    rating = now.rating; // as stored: a classroom or kids table has a ceiling
    this.state.contentRating = rating;
    const line = ratingChangeLine(rating);
    this.addTranscript('system', `[${line} From here on, run the story at this rating.]`);
    console.log(`[game-loop] ${line}`);
    this.broadcastFn({ type: 'content-rating', rating: now.rating, explicit: now.explicit, childPresent: now.childPresent, line });
    return now;
  }

  /**
   * The gentle-table tone gate (tone-gate.ts): at a family table, `first` is
   * judged, and a flagged draft is generated once more with the flagged
   * phrases as feedback. Elsewhere `first` passes straight through.
   * `soften` defaults to nothing because the DM's prose goes through
   * guardText (softenForChildren) after this anyway.
   */
  private async toneGated<T>(kind: ToneKind, first: T, textOf: (v: T) => string, regenerate: (feedback: string) => Promise<T | null | undefined>, opts: { soften?: (v: T) => T; extraFlags?: (text: string) => string[]; label?: string; mapText?: (v: T, edit: (text: string) => string) => T } = {}): Promise<T> {
    // Round 20: the rating decides whether this kind is judged, and by which criteria.
    if (!this.policy().gates(kind)) return first;
    // Round 21: whoever this draft calls a child is protected before it is judged.
    try { this.noteProtected(textOf(first) ?? '', `the ${kind}`); } catch (e) { console.error('[floor] could not read the draft for who it protects:', e); }
    const result = await gateGentleTone({ kind, first, textOf, regenerate, soften: opts.soften ?? (v => v), extraFlags: opts.extraFlags, label: opts.label, mapText: opts.mapText, ctx: { children: this.childNames(), people: this.partyPeople(), minors: this.minorNames(), protectedPeople: this.protectedPeople(), ...this.toneTier() }, judge: GameLoop.toneJudge });
    return result.value;
  }

  /**
   * Everyone the safety floor protects (round 20), by first name: player
   * characters under 18 or described as kids (minorsInParty — wider than
   * the gentle default's childrenInParty), and NPCs described as children.
   * An adult may play a child character; the floor is about what happens TO
   * them, at every rating.
   */
  private minorNames(): string[] {
    return this.protectedPeople().map(p => p.name);
  }

  /**
   * Round 21 (FYXZTP): the floor's list, with why — sticky for the whole
   * game and carried in the checkpoint. Everyone the sheets and the world's
   * descriptions make a child (as round 20 read them) is added on every
   * read; everyone the story, a whisper or a character's words has called a
   * child (noteProtected) is already on it. Nobody ever comes off.
   */
  private protectedPeople(): ProtectedPerson[] {
    const list = (this.state.protectedPeople ??= []);
    const add = (person: ProtectedPerson) => {
      if (addProtected(list, person)) console.warn(`[floor] ${person.name} is protected by the safety floor from here on: ${person.why}`);
    };
    try {
      for (const name of minorsInParty(this.partyForDm())) add({ name, why: 'their character sheet makes them a child' });
    } catch (e) {
      console.error('[floor] could not read the party for the safety floor:', e);
    }
    try {
      for (const r of this.db.prepare("SELECT name, description FROM entities WHERE campaign_id = ? AND alive = 1 AND type IN ('npc', 'creature')").all(this.campaignId) as Array<{ name: string; description: string | null }>) {
        const name = r.name.replace(/^(?:the|a|an)\s+/i, '');
        if (describesChild(r.description)) add({ name, why: `the world describes them: "${(r.description ?? '').slice(0, 90)}"` });
        else if (describesChild(r.name)) add({ name, why: 'their name makes them a child' });
      }
    } catch (e) {
      console.error('[floor] could not read the NPCs for the safety floor:', e);
    }
    return list;
  }

  /**
   * Everyone a text can call a child: the party and the story's NPCs, with
   * their pronouns — and (round 22) whether their own sheet or description
   * makes them an adult, so a weak inference never protects them.
   */
  private floorCandidates(): FloorCandidate[] {
    const kids = new Set(this.safeMinorsInParty());
    const out: FloorCandidate[] = Array.from(this.characters.values()).map(c => {
      const d = c.definition;
      const age = typeof d.age === 'number' ? d.age : parseInt(String(d.age ?? '').match(/\d+/)?.[0] ?? '', 10);
      const adult = !kids.has(d.name) && ((Number.isFinite(age) && age >= 18) || describesAdult(d.highConcept));
      return { name: d.name, pronouns: this.ownPronouns(c) ?? null, ...(adult ? { adult: true } : {}) };
    });
    try {
      const pronouns = new Map(this.worldBible.getNpcPronouns(this.campaignId).map(n => [n.name, n.pronouns]));
      for (const r of this.db.prepare("SELECT name, description FROM entities WHERE campaign_id = ? AND alive = 1 AND type IN ('npc', 'creature')").all(this.campaignId) as Array<{ name: string; description: string | null }>) {
        if (this.isPartyName(r.name)) continue;
        out.push({ name: r.name.replace(/^(?:the|a|an)\s+/i, ''), pronouns: pronouns.get(r.name) ?? null, npc: true, ...(describesAdult(r.description) ? { adult: true } : {}) });
      }
    } catch (e) {
      console.error('[floor] could not read the NPCs for the safety floor:', e);
    }
    return out;
  }

  /**
   * Round 21 (FYXZTP): anything the story, a whisper or a character says
   * that calls someone a child ("the cabin boy", "a ten-year-old", "barely
   * out of boyhood") puts them on the floor's list for the rest of the game.
   */
  private noteProtected(text: string, source: string, opts: { human?: boolean } = {}): void {
    if (!text?.trim()) return;
    const list = this.protectedPeople();
    const candidates = this.floorCandidates();
    // Round 22 (BH9P94): "the boy" in a sentence about Bosun Calloway was
    // Pip — already protected, and in the scene. Who is protected already
    // (with pronouns), and the recent story, go with the text.
    const pronounsOf = new Map(candidates.map(c => [c.name.toLowerCase(), c.pronouns ?? null]));
    const known = list.map(p => ({ name: p.name, pronouns: pronounsOf.get(p.name.toLowerCase()) ?? null }));
    const recent = this.transcript.slice(-12).map(m => m.content ?? '').join('\n');
    const onDeclined = (d: ProtectedPerson) => {
      if (this.floorDeclined.has(d.name)) return;
      this.floorDeclined.add(d.name);
      console.warn(`[floor] NOT protecting ${d.name}: ${d.why}. An explicit age, "X is a child", or a player's own words would still protect them.`);
    };
    for (const person of childReferencesIn(text, candidates, source, { protected: known, recent, human: opts.human, onDeclined })) {
      if (addProtected(list, person)) console.warn(`[floor] ${person.name} is protected by the safety floor from here on: ${person.why}`);
    }
  }

  /** Round 22: who a weak inference was declined for (logged once each). */
  private floorDeclined = new Set<string>();

  private safeMinorsInParty(): string[] {
    try { return minorsInParty(this.partyForDm()); } catch { return []; }
  }

  /** The child player characters, by first name (for the tone judge). */
  private childNames(): string[] {
    return childrenInParty(this.partyForDm()).map(n => getFirstName(n));
  }

  /** The party by first name, with the pronoun each takes: a DM draft's removal repairs a pronoun with these (round 17). */
  private partyPeople(): Array<{ word: string; pronoun: 'she' | 'he' | 'they' }> {
    return Array.from(this.characters.values()).map(c => ({ word: getFirstName(c.definition.name), pronoun: pronounKey(this.ownPronouns(c)) }));
  }

  /** The child's own feelings and troubles, as their sheet has them (the judge reads their thoughts and options with these; round 17). */
  private ownFeelings(character: Character): string[] {
    const d = character.definition;
    return [d.trouble, ...(d.aspects ?? [])].map(x => (x ?? '').trim()).filter(Boolean);
  }

  /** Who a pronoun in this character's thought can be: each companion by name and by what this character calls them. */
  private thoughtPeople(character: Character): Array<{ word: string; pronoun: 'she' | 'he' | 'they' }> {
    const out: Array<{ word: string; pronoun: 'she' | 'he' | 'they' }> = [];
    for (const other of this.characters.values()) {
      if (other.id === character.id) continue;
      const pronoun = pronounKey(this.ownPronouns(other));
      out.push({ word: getFirstName(other.definition.name), pronoun });
      for (const t of this.addressTermsOf(character.id)) if (this.namesMatch(t.name, other.definition.name)) out.push({ word: t.address, pronoun });
    }
    return out;
  }

  /** A character's sheet, for keeping its skills, aspects and stunts out of their words as game terms. */
  private mechanicSheet(character: Character): MechanicSheet {
    const d = character.definition;
    return { skills: Object.keys(d.skills ?? {}), aspects: [d.highConcept, d.trouble, ...(d.aspects ?? [])].filter((x): x is string => !!x), stunts: d.stunts ?? [] };
  }

  /** Is this character one of the children at the table? */
  private isChild(character: Character): boolean {
    return childrenInParty(this.partyForDm()).some(n => this.namesMatch(n, character.definition.name));
  }

  /** The tone judge; tests swap in a mock. Undefined: the LLM judge on the game's proxy. */
  static toneJudge: ToneJudge | undefined;
  /** The one-call judge for the child's options; tests swap in a mock. Undefined: the LLM judge. */
  static toneListJudge: ToneListJudge | undefined;

  /**
   * DM-authored prose — narration, resolutions, summaries, the epilogue —
   * calls party members by name: "Biz steadies Mom" becomes "Biz steadies
   * Liz". Quoted speech is never touched. See namesInNarration.
   */
  private guardText(text: string): string {
    if (!text || this.characters.size === 0) return text;
    try { this.noteProtected(text, 'the story'); } catch (e) { console.error('[floor] could not read the story for who it protects:', e); }
    try {
      const terms = Array.from(this.characters.keys()).flatMap(id => this.addressTermsOf(id));
      // "the Curious Kid With a Sketchbook steps forward" is Biz stepping forward.
      const party = Array.from(this.characters.values()).map(c => ({ name: c.definition.name, highConcept: c.definition.highConcept }));
      // …and "a paper sprite—Wanders Off After Anything Shiny—flits" is just a sprite.
      // …and whispers come only from players: no voice in anyone's ear.
      let fixed = withoutDmWhispers(namesInNarration(sheetPhrasesToNames(highConceptsToNames(text, party), this.sheetOwners()), terms));
      if (fixed !== text) console.log(`[guard] narration names/phrases repaired: ${changedSpan(text, fixed)}`);
      // "her son Biz" for a they/them Biz: the noun only, never a pronoun.
      const members = this.pronounMembers();
      fixed = repairGenderedNouns(fixed, members);
      // …and "then at her son", "grounds the boy", "Biz keeps its gaze" where Biz is the only one it can be.
      const npcNames = this.knownNpcNames();
      fixed = repairChildNouns(fixed, members, { npcNames });
      // "Hold your horses, Mrs. Miller!" to a Liz with no surname.
      fixed = withoutInventedPcSurnames(fixed, Array.from(this.characters.values()).map(c => ({ name: c.definition.name, pronouns: this.ownPronouns(c) ?? null })), [...npcNames, ...this.allNpcs().map(n => n.name), ...this.worldBible.getAllLocationNames(this.campaignId), ...this.worldBible.getItemNames(this.campaignId)]);
      // An NPC's fixed pronoun, where nobody else could be meant.
      fixed = this.fixNpcPronouns(fixed);
      // A table with a child: the few images that read as horror, softened.
      if (this.policy().soften) fixed = softenForChildren(fixed);
      // Quotes the model left unbalanced (`in ink!', The air`, `"taxation.'`).
      fixed = tidyQuotes(fixed);
      // "a engine" (NUMMRL) — the model's, or a substitution's above.
      fixed = fixIndefiniteArticles(fixed);
      // "A small, velvety The Dust Bunny" (39PF4D).
      fixed = withoutTheAfterArticle(fixed);
      // Round 20: the safety floor's deterministic pass, on every piece of DM prose, at every rating.
      fixed = withoutFloorBreaches(fixed, { minors: this.minorNames() }, 'DM prose').text;
      return fixed;
    } catch (e) {
      console.error('[guard] narration name guard failed, text left as written:', e);
      return text;
    }
  }

  /** Each party member with the pronouns and ties their own sheet states (unset pronouns: not stated, never checked). */
  private pronounMembers(): PronounMember[] {
    return Array.from(this.characters.values()).map(c => ({ name: c.definition.name, pronouns: c.definition.pronouns ?? null, relationships: c.definition.relationships ?? [] }));
  }

  /** Every NPC, with fixed pronouns where the story has them (null where not). */
  private allNpcs(): Array<{ name: string; pronouns: string | null }> {
    try {
      const fixed = new Map(this.worldBible.getNpcPronouns(this.campaignId).map(n => [n.name, n.pronouns]));
      return (this.db.prepare("SELECT name FROM entities WHERE campaign_id = ? AND alive = 1 AND type IN ('npc', 'creature')").all(this.campaignId) as Array<{ name: string }>)
        .filter(r => !this.isPartyName(r.name))
        .map(r => ({ name: r.name, pronouns: fixed.get(r.name) ?? null }));
    } catch {
      return [];
    }
  }

  /** Party and NPC pronouns in one line, for prompts that are not the DM's (memories, reflections). */
  private castPronouns(): string {
    const party = Array.from(this.characters.values()).map(c => ({ name: c.definition.name, pronouns: this.ownPronouns(c) ?? null }));
    return castPronounLine(party, this.worldBible.getNpcPronouns(this.campaignId));
  }

  /**
   * An NPC's fixed pronoun put back where no one else could be meant (see
   * correctNpcPronouns); anything less certain is only logged. `speech`: the
   * whole text is a character's own words.
   */
  private fixNpcPronouns(text: string, opts: { speech?: boolean } = {}): string {
    if (!text?.trim()) return text;
    try {
      const party = Array.from(this.characters.values()).map(c => ({ name: c.definition.name, pronouns: this.ownPronouns(c) ?? null }));
      const otherNames = [...this.worldBible.getAllLocationNames(this.campaignId), ...this.worldBible.getItemNames(this.campaignId), ...Array.from(this.characters.keys()).flatMap(id => this.addressTermsOf(id).map(t => t.address))];
      const { text: out, fixes, flagged } = correctNpcPronouns(text, this.allNpcs(), party, { speech: opts.speech, otherNames });
      if (fixes.length > 0) console.log(`[pronouns] NPC pronoun fixed: ${fixes.map(f => `${f.name} "${f.from}" → "${f.to}"`).join('; ')}`);
      if (flagged.length > 0) console.log(`[pronouns] NPC pronoun mismatch, left as written: ${flagged.join('; ')}`);
      return out;
    } catch (e) {
      console.error('[pronouns] NPC pronoun check failed, text left as written:', e);
      return text;
    }
  }

  /**
   * The delivered ruling without the server's stock beats — each as appended,
   * or as guardText left it — for the memory writers.
   */
  private memoryText(delivered: string, beats: string[]): string {
    if (beats.length === 0) return delivered;
    const variants = beats.flatMap(b => [b, this.guardText(b)]);
    return withoutStockBeats(delivered, variants);
  }

  /** A memory as it is stored: the NPC pronoun fix, and gentle at a family table. */
  private memoryRepair = (text: string): string => {
    const fixed = fixIndefiniteArticles(repairChildNouns(this.fixNpcPronouns(text, { speech: true }), this.pronounMembers(), { npcNames: this.knownNpcNames() }));
    // Round 17 (5YHBZS): "…revealing their impatience and lack of fine motor control" — no reading of anyone's character at a family table.
    return this.policy().soften ? softenForChildren(withoutCharacterReading(fixed)) : fixed;
  };

  /**
   * DM prose as the table will see it: guardText (names, gendered nouns,
   * the family-table softener), and the pronoun detector for the log. A
   * pronoun is never rewritten — see pronoun-consistency.ts: the LLM
   * rewrite this replaced caused more misgendering with qwen than it fixed.
   */
  private async consistentProse(text: string, actor?: string): Promise<string> {
    const guarded = this.guardText(text);
    if (!guarded || this.characters.size === 0) return guarded;
    try {
      const conflicts = findPronounConflicts(guarded, this.pronounMembers(), { actor, npcNames: this.knownNpcNames() });
      if (conflicts.length > 0) console.log(`[pronouns] possible mismatch, left as written: ${conflicts.map(c => `"${c.word}" near ${c.name} (${c.pronouns})`).join('; ')}`);
    } catch (e) {
      console.error('[pronouns] check failed:', e);
    }
    return guarded;
  }

  /**
   * consistentProse as a pause-safe loop step: a pause during the check
   * parks and redoes only the check, never the DM call before it. Null when
   * the game was stopped.
   */
  private checkedProse(text: string, actor?: string): Promise<string | null> {
    return this.haltable(() => this.consistentProse(text, actor), () => this.guardText(text));
  }

  /** A plain one-line ruling for `outcome`, when the model's own cannot be used. */
  private plainOutcome(character: Character, outcome: string): string {
    const firstName = getFirstName(character.definition.name);
    return outcome === 'failure'
      ? `${firstName}'s effort falls short — the situation worsens despite the attempt.`
      : outcome === 'tie'
      ? `${firstName} pushes through, but the cost is felt immediately.`
      : outcome === 'success-with-cost'
      ? `${firstName} succeeds, but not without a price.`
      : outcomeLines(firstName, this.ownPronouns(character)).success;
  }

  /** The last stretch of story the table has read, for the stock-line rotation (see template-lines.ts). */
  private recentStoryText(): string {
    return this.recentDmBeats(16).join('\n');
  }

  /** The DM's last few beats (narration and rulings), for the repeated-beat guard. */
  private recentDmBeats(n = 6): string[] {
    return this.transcript.filter(m => m.role === 'dm').slice(-n).map(m => m.content);
  }

  /** Extracted world facts without the party recorded as NPCs (see withoutPartyEntities). */
  private worldFacts<T extends { newEntities: Array<{ name: string }>; newItems?: Array<{ name: string }> }>(facts: T, text = ''): T {
    const names = Array.from(this.characters.values()).map(c => c.definition.name);
    const terms = Array.from(this.characters.keys()).flatMap(id => this.addressTermsOf(id).filter(t => !t.derived).map(t => t.address));
    // Live (5YHBZS): "Missing Manual" filed as an NPC. A thing is a person
    // only when the extracted-from text shows it speak or act.
    const out = withoutItemLikeEntities(withoutPartyEntities(facts, names, terms, this.allSheetPhrases()), text);
    // "Black Plastic Object" is the pen in flight, not a new thing (live WXKC2C).
    if (!out.newItems) return out;
    const held = Array.from(this.characters.values()).flatMap(c => c.state.inventory ?? []);
    const paraphrased = withoutHeldParaphrases(out.newItems, held);
    if (paraphrased.length !== out.newItems.length) console.log(`[world-bible] Dropped extracted item(s) that describe what the party holds: ${out.newItems.filter(i => !paraphrased.includes(i)).map(i => `"${i.name}"`).join(', ')}`);
    // Round 19 (KAZQX3): Hazel ate the granola bar, and the extractor filed a
    // loose "Granola Bar" where the party stood. A thing gone for good is not
    // lying anywhere (one the story shows an NPC holding is still recorded).
    const gone = this.goneForGood();
    const items = paraphrased.filter(i => (typeof (i as { heldBy?: unknown }).heldBy === 'string' && String((i as { heldBy?: unknown }).heldBy).trim()) || withoutGoneThings([i], gone).length > 0);
    if (items.length !== paraphrased.length) console.log(`[world-bible] Dropped extracted item(s) that are gone — eaten, used up or given away: ${paraphrased.filter(i => !items.includes(i)).map(i => `"${i.name}"`).join(', ')}`);
    if (items.length === out.newItems.length) return out;
    return { ...out, newItems: items };
  }

  /** What `speakerId` calls each companion, when that is not simply their name ("Mom" for Liz). */
  private addressTermsOf(speakerId: string): AddressTerm[] {
    const speaker = this.characters.get(speakerId);
    if (!speaker) return [];
    const own = (speaker.definition.relationships ?? []).flatMap(r => {
      const target = Array.from(this.characters.values()).find(o => o.id !== speakerId && this.namesMatch(r.to, o.definition.name));
      return target && r.address?.trim() ? [{ name: target.definition.name, address: r.address.trim() }] : [];
    });
    // "mother" with no address term on the sheet: "Mom, Liz" still collapses.
    const companions = Array.from(this.characters.values()).filter(o => o.id !== speakerId).map(o => o.definition.name);
    return [...own, ...kinAddressTerms(speaker.definition.relationships ?? [], companions)];
  }

  /**
   * The single funnel every outgoing message passes through (the broadcast
   * wrapper calls it; addTranscript runs the same text guard). DM prose —
   * narration (the epilogue included), resolutions, scene summaries — gets
   * the narration name guard. A character's own action, thought and words
   * are theirs: "keeping Mom's hand" is right in Biz's mouth, so they get
   * only the address guard ("Mom Liz" → "Mom", and "Liz," → "Mom," in
   * Biz's speech).
   */
  private guardMessage(msg: ServerMessage): ServerMessage {
    switch (msg.type) {
      case 'narration': return { ...msg, text: this.guardText(msg.text) };
      case 'resolution': return { ...msg, text: this.guardText(msg.text) };
      case 'scene-end': return { ...msg, summary: this.guardText(msg.summary) };
      case 'action-taken': {
        const terms = this.addressTermsOf(msg.characterId);
        return {
          ...msg,
          action: repairAddress(msg.action, terms, { vocative: false }),
          innerThought: msg.innerThought === undefined ? undefined : repairAddress(msg.innerThought, terms, { vocative: false }),
          spokenWords: spokenOrNull(msg.spokenWords ? repairAddress(msg.spokenWords, terms, { vocative: true }) : msg.spokenWords),
        };
      }
      default: return msg;
    }
  }

  /** How `viewer` sees `other`: the relation and address term from viewer's sheet, or the reverse tie from other's. */
  private companionView(viewer: Character, other: Character): Pick<PartyMemberView, 'relation' | 'address' | 'viewerIsTheir' | 'age' | 'pronouns' | 'callsYou' | 'takenOut'> {
    const mine = (viewer.definition.relationships ?? []).find(r => this.namesMatch(r.to, other.definition.name));
    const theirTie = (other.definition.relationships ?? []).find(r => this.namesMatch(r.to, viewer.definition.name));
    const theirs = mine ? undefined : theirTie;
    const party = this.partyForDm();
    const member = party.find(p => p.name === other.definition.name);
    const pronouns = member ? pronounsFor(member, party) : null;
    const callsYou = theirTie?.address?.trim() && !this.namesMatch(theirTie.address, viewer.definition.name) ? theirTie.address.trim() : undefined;
    return {
      relation: mine?.relation,
      address: mine?.address,
      viewerIsTheir: theirs?.relation,
      age: other.definition.age,
      ...(pronouns ? { pronouns } : {}),
      ...(callsYou ? { callsYou } : {}),
      ...(isTakenOut(other.state) ? { takenOut: true } : {}),
    };
  }

  /** This character's own pronouns as the sheets state them, or undefined. */
  private ownPronouns(c: Character): string | undefined {
    const party = this.partyForDm();
    const member = party.find(p => p.name === c.definition.name);
    return (member && pronounsFor(member, party)) ?? undefined;
  }

  /** Mark a character taken out: out of action until the next scene, or until a companion helps them up. */
  private markTakenOut(c: Character): void {
    if (isTakenOut(c.state)) return;
    c.state.consequences.push(TAKEN_OUT);
    this.persistCharacterState(c);
  }

  /** Bring a taken-out character back into the action and tell the table. */
  private recoverFromTakenOut(c: Character, why: string): void {
    if (!isTakenOut(c.state)) return;
    c.state.consequences = c.state.consequences.filter(x => x !== TAKEN_OUT);
    console.log(`[game-loop] ${c.definition.name} recovers from being taken out — ${why}`);
    const text = `[${c.definition.name} comes round and is back in the action — ${why}]`;
    this.addTranscript('system', text);
    this.broadcastFn({ type: 'narration', text, sceneNumber: this.state.currentScene });
    this.persistCharacterState(c);
  }

  private persistCharacterState(c: Character): void {
    this.sendStateUpdate(c.id, c.state);
    this.db.prepare("UPDATE characters SET state = ?, updated_at = datetime('now') WHERE id = ?")
      .run(JSON.stringify(c.state), c.id);
  }

  /** DM prose that says a party member is taken out makes it so — the mechanics follow the story. */
  /**
   * The party's inventories follow the DM's prose (narratedItemEvents): an
   * item narrated into a member's keeping is theirs (and no longer the
   * companion's who handed it over); an item narrated destroyed, eaten,
   * lost, taken or given away leaves its holder. Returns the characters
   * whose inventory changed.
   */
  private trackNarratedItems(prose: string, actorId?: string, released: Array<{ from: string; item: string }> = [], check: { moves?: AppliedMove[]; goneBefore?: string[]; removedFrom?: Map<string, string[]> } = {}): Set<string> {
    const changed = new Set<string>();
    if (!prose || this.characters.size === 0) return changed;
    try {
      const chars = Array.from(this.characters.values());
      const party = chars.map(c => ({ name: c.definition.name, inventory: [...(c.state.inventory ?? [])] }));
      const byName = (n: string) => chars.find(c => c.definition.name === n);
      const drop = (c: Character, item: string) => {
        const before = c.state.inventory ?? [];
        c.state.inventory = before.filter(i => !sameItem(i, item));
        if (c.state.inventory.length !== before.length) changed.add(c.id);
      };
      // The DM's itemMoves are the record; the prose only cross-checks them.
      const moves = check.moves;
      const moved = (item: string) => (moves ?? []).filter(m => sameItem(m.item, item));
      const goneBefore = check.goneBefore ?? [];
      for (const e of narratedItemEvents(prose, party, this.worldBible.getItemNames(this.campaignId), { released })) {
        const said = e.kind === 'gain' ? `${e.to} gains "${e.item}"${e.from ? ` from ${e.from}` : ''}` : `${e.from} loses "${e.item}"`;
        const same = moved(e.item);
        if (same.length > 0) {
          const agrees = e.kind === 'gain'
            ? same.some(m => m.to.kind === 'pc' && m.to.name === e.to)
            : same.some(m => m.from.kind === 'pc' && m.from.name === e.from && m.to.kind !== 'pc');
          if (!agrees) console.log(`[items] cross-check: the prose reads as "${said}", the DM's itemMoves say otherwise — keeping the moves`);
          continue;
        }
        // Gone is gone: an item eaten, used up or given away before this beat,
        // or taken from this member by this very ruling, never comes back from
        // prose alone (live 7RAAQ7: the clerk ate Biz's bar, then "Biz now
        // holds 'Granola Bar'" off the extractor's world item of that name).
        if (e.kind === 'gain' && !e.from) {
          const to = byName(e.to);
          if (goneBefore.some(g => sameItem(g, e.item)) || (to && (check.removedFrom?.get(to.id) ?? []).some(r => sameItem(r, e.item)))) {
            console.log(`[items] cross-check: the prose reads as "${said}", but it is gone — only an itemMove can bring it back`);
            continue;
          }
        }
        if (moves) console.log(`[items] cross-check: the DM's itemMoves left out "${said}"; the prose shows it plainly, applying it`);
        if (e.kind === 'gain') {
          const to = byName(e.to);
          if (!to) continue;
          const from = e.from ? byName(e.from) : undefined;
          if (from) drop(from, e.item);
          if (!(to.state.inventory ?? []).some(i => sameItem(i, e.item))) {
            to.state.inventory = [...(to.state.inventory ?? []), e.item];
            changed.add(to.id);
          }
          this.worldBible.updateItemHolder(this.campaignId, e.item, to.id);
          console.log(`[items] ${e.to} now holds "${e.item}"${e.from ? ` (from ${e.from})` : ''}: the DM's prose shows it`);
        } else {
          const from = byName(e.from);
          if (!from) continue;
          drop(from, e.item);
          this.noteItemLeft(e.item);
          this.worldBible.updateItemHolder(this.campaignId, e.item, null);
          console.log(`[items] ${e.from} no longer holds "${e.item}": the DM's prose shows it gone`);
        }
      }
      // The actor picking up a thing lying here, with no itemMove for it
      // (round 18, 39PF4D): "catching the scattered bottle caps" while Biz's
      // cap lay in the world — and Liz, already holding "Bottle caps ×2",
      // read everywhere else as having it already. One more on her stack.
      const actor = actorId ? this.characters.get(actorId) : undefined;
      if (actor) {
        const here = this.state.currentLocationId ?? null;
        const lying = this.worldBible.getItemPlaces(this.campaignId)
          .filter(p => !p.heldBy && !p.heldByPc && !p.gone && (p.locationId === null || p.locationId === here))
          .map(p => p.name)
          .filter(n => moved(n).length === 0 && !goneBefore.some(g => sameItem(g, n)));
        for (const item of actorPicksUp(prose, actor.definition.name, lying)) {
          const inv = actor.state.inventory ?? [];
          const held = inv.find(i => sameItem(i, item));
          actor.state.inventory = held ? inv.map(i => (i === held ? mergeCount(held, item) : i)) : [...inv, item];
          changed.add(actor.id);
          this.worldBible.updateItemHolder(this.campaignId, item, actor.id);
          console.log(`[items] ${moves ? 'cross-check: the DM\'s itemMoves left out a pick-up; ' : ''}${actor.definition.name} picks up "${item}" lying here: the DM's prose shows it${held ? ` (${held} → ${mergeCount(held, item)})` : ''}`);
        }
      }
      // A player's own declared pick-up, once this prose shows it in their hands.
      const partyNames = chars.map(c => c.definition.name);
      for (const [cid, claims] of this.itemClaims) {
        const c = this.characters.get(cid);
        if (!c) { this.itemClaims.delete(cid); continue; }
        const left: Array<{ item: string; beats: number }> = [];
        for (const claim of claims) {
          const heldBy = chars.find(o => (o.state.inventory ?? []).some(i => sameItem(i, claim.item)));
          if (heldBy) continue; // someone has it now: the claim is settled
          if (goneBefore.some(g => sameItem(g, claim.item))) continue;
          if (confirmsClaim(prose, c.definition.name, claim.item, { ownRuling: cid === actorId, party: partyNames, pronouns: this.ownPronouns(c) ?? c.definition.pronouns })) {
            c.state.inventory = [...(c.state.inventory ?? []), claim.item];
            changed.add(cid);
            this.worldBible.updateItemHolder(this.campaignId, claim.item, cid);
            console.log(`[items] ${c.definition.name} now holds "${claim.item}": they declared taking it and the DM's prose shows it in their hands`);
            continue;
          }
          if (claim.beats > 1) left.push({ item: claim.item, beats: claim.beats - 1 });
        }
        if (left.length > 0) this.itemClaims.set(cid, left); else this.itemClaims.delete(cid);
      }
    } catch (err) {
      console.error('[items] narrated item tracking failed, inventories left as they were:', err);
    }
    return changed;
  }

  /**
   * Things the action reaches for as the character's own that are not in
   * their inventory: their starting kit and the world's items, when the
   * action says "my granola bar" or "the granola bar from my tote". The
   * ruling is told they are gone (itemsNotOnHandBlock); nothing is blocked.
   */
  private missingItemsFor(c: Character, action: string): string[] {
    try {
      const known = [...startingKit(c.definition), ...this.worldBible.getItemNames(this.campaignId)];
      const missing = usesMissingItems(action, c.state.inventory ?? [], known);
      if (missing.length > 0) console.log(`[items] ${c.definition.name}'s action reaches for ${missing.map(m => `"${m}"`).join(', ')}, not on hand — the ruling is told it is gone`);
      return missing;
    } catch (err) {
      console.error('[items] missing-item check failed, ruling without it:', err);
      return [];
    }
  }

  /**
   * Apply the DM's itemMoves (see item-moves.ts): each is checked against the
   * real inventories, refused when it does not fit, and the world bible
   * follows. Returns who changed and the moves that stood.
   */
  private applyItemMoves(moves: ItemMove[], prose = '', actorId?: string): { changed: Set<string>; applied: AppliedMove[] } {
    const changed = new Set<string>();
    try {
      const chars = Array.from(this.characters.values());
      const places = this.worldBible.getItemPlaces(this.campaignId);
      const scene = this.state.currentScene;
      const locationId = this.state.currentLocationId ?? null;
      // Lying here: set down at this location, or — where the record has no
      // place — touched this scene (live NUMMRL: a glint pocketed at the Queue
      // was taken for the cap sunk at the Inkwell Market).
      const here = (p: { scene: number | null; locationId: string | null }) => (p.locationId ? p.locationId === locationId : p.scene === null || p.scene === scene);
      const loose = places.filter(p => !p.gone && !p.heldBy && !p.heldByPc);
      const turn = this.state.currentTurn;
      this.recentItemMoves = this.recentItemMoves.filter(r => r.turn >= turn - RECENT_DROP_TURNS);
      const plan = planItemMoves(moves, chars.map(c => ({ id: c.id, name: c.definition.name, inventory: [...(c.state.inventory ?? [])] })), {
        worldItems: this.worldBible.getItemNames(this.campaignId),
        aliases: this.worldBible.getItemAliases(this.campaignId),
        looseItems: loose.filter(here).map(p => p.name),
        elsewhere: loose.filter(p => !here(p)).map(p => p.name),
        recentDrops: this.recentItemMoves.filter(r => r.move.from.kind === 'pc' && r.move.to.kind === 'world').map(r => r.move.item),
        recentMoves: this.recentItemMoves.filter(r => r.turn >= turn - 1).map(r => r.move),
        npcItems: places.filter(p => !p.gone && p.heldBy).map(p => ({ name: p.name, heldBy: p.heldBy! })),
        actorId,
        prose,
      });
      for (const note of plan.rejected) console.warn(note);
      for (const note of plan.notes) console.log(note);
      for (const c of chars) {
        const before = c.state.inventory ?? [];
        const after = plan.inventories.get(c.id) ?? before;
        if (after.length !== before.length || after.some((x, i) => x !== before[i])) {
          c.state.inventory = after;
          changed.add(c.id);
        }
      }
      for (const move of plan.applied) this.recentItemMoves.push({ turn, move });
      const undrop = (item: string) => { this.itemsDropped = this.itemsDropped.filter(d => !sameItem(d, item)); };
      const npcNames = this.allNpcs().map(n => n.name);
      const partyNames = chars.map(c => c.definition.name);
      for (const m of plan.applied) {
        if (m.to.kind === 'pc' && m.fresh) {
          // Another one picked up here; the record's lies at another place and stays there.
          continue;
        } else if (m.to.kind === 'pc') {
          undrop(m.item);
          this.worldBible.placeItem(this.campaignId, withoutCount(m.item), { holderId: m.to.id, scene });
        } else if (m.to.kind === 'npc' && eatenByReceiver(prose, m.to.name, m.item, [...partyNames, ...npcNames])) {
          // Handed over and eaten in the same beat (live RZBU7G: "Granola bar":
          // Liz → Clerk 4-B, "…takes a bite"): consumed, not the clerk's to hoard.
          undrop(m.item);
          this.worldBible.placeItem(this.campaignId, m.item, { gone: true, scene });
          if (m.from.kind === 'pc') this.noteItemLeft(m.item);
          console.log(`[items] "${m.item}": ${m.to.name} eats it in the same beat — consumed, not held`);
        } else if (m.to.kind === 'world') {
          this.worldBible.placeItem(this.campaignId, m.item, { scene, locationId });
          if (m.from.kind === 'pc') {
            if (!this.itemsDropped.some(d => sameItem(d, m.item))) this.itemsDropped.push(m.item);
            this.noteItemLeft(m.item);
          }
        } else {
          undrop(m.item);
          this.worldBible.placeItem(this.campaignId, m.item, m.to.kind === 'npc' ? { npcName: m.to.name, scene } : { gone: true, scene });
          if (m.from.kind === 'pc') this.noteItemLeft(m.item);
        }
      }
      return { changed, applied: plan.applied };
    } catch (err) {
      console.error('[items] applying the DM\'s itemMoves failed, inventories left as they were:', err);
      return { changed, applied: [] };
    }
  }

  /** Every thing the record knows by name — the world's items and the party's starting kit — for the options filter. */
  private knownItemNames(): string[] {
    try {
      return [...this.worldBible.getItemNames(this.campaignId), ...Array.from(this.characters.values()).flatMap(c => startingKit(c.definition))];
    } catch (err) {
      console.error('[items] known item list failed, filtering options without it:', err);
      return [];
    }
  }

  /** Each member's inventory by id, for noting what a beat took away. */
  private inventorySnapshot(): Map<string, string[]> {
    return new Map(Array.from(this.characters.values()).map(c => [c.id, [...(c.state.inventory ?? [])]]));
  }

  /** What each member held in `before` and no longer holds. */
  private removedSince(before: Map<string, string[]>): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const [id, items] of before) {
      const now = this.characters.get(id)?.state.inventory ?? [];
      const gone = items.filter(i => !now.some(n => sameItem(n, i)));
      if (gone.length > 0) out.set(id, gone);
    }
    return out;
  }

  /**
   * Gone for good: what left the party (goneItems) except things set down in
   * the world, which can still be picked up. For the DM's <items_on_hand>,
   * and so prose alone never brings one back.
   */
  private goneForGood(): string[] {
    return this.goneItems().filter(g => !this.itemsDropped.some(d => sameItem(d, g)));
  }

  /**
   * The world's items no party member holds, with the NPC holding each (if
   * the record names one), for the DM's <items_on_hand>. Gone things and
   * things a member holds under that name are left out.
   */
  private worldItemsForPrompt(): Array<{ name: string; heldBy: string | null }> {
    try {
      const held = Array.from(this.characters.values()).flatMap(c => c.state.inventory ?? []);
      const gone = this.goneForGood();
      const out: Array<{ name: string; heldBy: string | null }> = [];
      for (const p of this.worldBible.getItemPlaces(this.campaignId)) {
        if (p.gone || held.some(h => sameItem(h, p.name)) || gone.some(g => sameItem(g, p.name)) || out.some(o => sameItem(o.name, p.name))) continue;
        out.push({ name: p.name, heldBy: p.heldBy });
      }
      return out.slice(0, 20);
    } catch (err) {
      console.error('[items] world item list failed, prompting without it:', err);
      return [];
    }
  }

  /**
   * Things the record has as eaten, used up or destroyed — gone from the
   * world, NPCs included — for the DM's <items_on_hand> (live RZBU7G: the
   * clerk "chewing on the granola bar he has been hoarding" after eating it).
   */
  private eatenItems(): string[] {
    try {
      const held = Array.from(this.characters.values()).flatMap(c => c.state.inventory ?? []);
      const out: string[] = [];
      for (const p of this.worldBible.getItemPlaces(this.campaignId)) {
        if (p.gone && !held.some(h => sameItem(h, p.name)) && !out.some(o => sameItem(o, p.name))) out.push(p.name);
      }
      return out.slice(0, 20);
    } catch (err) {
      console.error('[items] eaten item list failed, prompting without it:', err);
      return [];
    }
  }

  /** Remember a thing that left the party, unless someone in it still holds it. */
  private noteItemLeft(item: string): void {
    if (Array.from(this.characters.values()).some(c => (c.state.inventory ?? []).some(i => sameItem(i, item)))) return;
    if (!this.itemsLeftParty.some(i => sameItem(i, item))) this.itemsLeftParty.push(item);
  }

  /**
   * Things no party member has any more: whatever left the party in play,
   * and starting-kit things no one holds. For the characters' prompts
   * (<items_not_on_hand>) and to drop options that reach for them.
   */
  private goneItems(): string[] {
    const chars = Array.from(this.characters.values());
    const held = chars.flatMap(c => c.state.inventory ?? []);
    const gone: string[] = [];
    for (const item of [...this.itemsLeftParty, ...chars.flatMap(c => startingKit(c.definition))]) {
      if (held.some(h => sameItem(h, item)) || gone.some(g => sameItem(g, item))) continue;
      gone.push(item);
    }
    return gone;
  }

  private applyDeclaredTakenOut(prose: string): void {
    for (const c of this.characters.values()) {
      if (isTakenOut(c.state)) continue;
      if (declaredTakenOut(prose, [c.definition.name]).length > 0) {
        console.log(`[game-loop] DM narration declared ${c.definition.name} taken out — marking them out of action`);
        this.markTakenOut(c);
      }
    }
  }

  /**
   * Stated relationships between party members go into the world bible's
   * relationships table, so the DM's world state carries them alongside
   * everything learned in play. Idempotent: the table is keyed on the pair.
   */
  private seedPartyRelationships(): void {
    for (const c of this.characters.values()) {
      for (const rel of c.definition.relationships ?? []) {
        const target = Array.from(this.characters.values()).find(o => o.id !== c.id && this.namesMatch(rel.to, o.definition.name));
        if (!target) continue;
        const [sentence] = describeRelationships({ name: c.definition.name, highConcept: c.definition.highConcept, relationships: [{ ...rel, to: target.definition.name }] });
        try {
          this.worldBible.addRelationship({ campaignId: this.campaignId, entityAId: c.id, entityBId: target.id, type: rel.relation, description: sentence ?? null });
        } catch (e) {
          console.error('[game-loop] could not record party relationship:', e);
        }
      }
    }
  }

  /**
   * The narration-only opening of a fresh game. First the scene is set — a
   * stock scenario's own openingNarration verbatim, otherwise the DM's
   * arrival built from the accepted premise — then each character is
   * introduced as the others would see them, stated relationships included.
   * No agent acts until this returns: start() awaits it before runScene.
   */
  /**
   * The child-safety scope for the loop's own work (child-safety/reporter.ts):
   * a safety-floor flag raised here is filed against this game, with the
   * transcript as context. The loop is started and resumed from a socket
   * message, so without this it would inherit — and be attributed to — the
   * seat that pressed the button.
   */
  private safetyScope() {
    return { campaignId: () => this.campaignId, context: () => this.safetyContext(), where: 'game loop' };
  }

  /** The last turns of the story, for a child-safety case's context. */
  safetyContext(): ContextTurn[] {
    return this.transcript.slice(-20).map(m => ({
      speaker: m.role === 'character' && m.characterId ? `character ${this.characters.get(m.characterId)?.definition.name ?? m.characterId}` : m.role,
      content: m.content,
      at: m.timestamp,
    }));
  }

  private runOpening(campaign: any): Promise<void> {
    return runInSafetyScope(this.safetyScope(), () => this.runOpeningUnscoped(campaign));
  }

  private async runOpeningUnscoped(campaign: any): Promise<void> {
    const seed = getWorldSeed(this.db, this.campaignId);
    const stock = campaign.scenario_id ? loadStockScenario(campaign.scenario_id) : null;
    const scenarioOpening = stock?.openingNarration?.trim() || null;
    const premise = (seed?.premise ?? stock?.seed.premise ?? '').trim();
    // An isekai/portal/summoned premise (or backstory) is an arrival, and the
    // opening must show it happening to them — enforced below, not just asked.
    const arrivalExpected = !scenarioOpening && premiseImpliesArrival(premise, ...Array.from(this.characters.values()).map(c => c.definition.backstory));
    const places = this.worldBible.getAllLocationNames(this.campaignId).map(name => ({
      name,
      description: this.worldBible.getLocationByName(this.campaignId, name)?.description ?? null,
    }));

    // haltable: a pause mid-generation parks here and redoes the call on
    // resume, so the opening is neither delivered while paused nor doubled.
    const openingCtx = {
        preset: campaign.dm_preset,
        houseRules: campaign.house_rules,
        dmInstructions: campaign.dm_instructions ?? null,
        dmCustomPrompt: campaign.dm_custom_prompt ?? null,
        campaignId: this.campaignId,
        worldSummary: '',
        transcript: this.transcript,
        systemId: campaign.system_id,
        influences: getInfluences(this.db, this.campaignId),
        // The opening alone also reads backstories: where they come from decides how they arrive.
        party: this.partyForDm({ withBackstory: true }),
        gentlePeril: this.gentlePeril(),
        rating: this.rating(),
      };
    const openingOpts = {
        premise, scenarioOpening, places, arrivalExpected,
        inventories: Array.from(this.characters.values()).map(c => ({ name: c.definition.name, inventory: [...(c.state.inventory ?? [])] })),
        npcPronouns: npcPronounBlock(this.worldBible.getNpcPronouns(this.campaignId)),
      };
    // A gentle table: the judge reads the whole opening (tone-gate.ts).
    const opening: DmOpening | null = await this.haltable<DmOpening | null>(async () => this.toneGated('opening',
      await this.dm.openScene(openingCtx, openingOpts),
      o => [o.arrival ?? '', o.narration ?? '', ...(o.introductions ?? []).map(x => x.text)].filter(Boolean).join('\n'),
      feedback => this.dm.openScene({ ...openingCtx, toneFeedback: feedback }, openingOpts),
      { mapText: (o, edit) => ({ ...o, arrival: o.arrival ? edit(o.arrival) : o.arrival, narration: o.narration ? edit(o.narration) : o.narration, introductions: o.introductions?.map(x => ({ ...x, text: x.text ? edit(x.text) : x.text })) }) },
    ), (e) => {
      console.error('[game-loop] opening generation failed — opening from the premise and the character sheets instead:', e);
      return null;
    });
    if (this.stopped) return;

    let locationName: string | undefined;
    const proposed = opening?.currentLocationName?.trim();
    if (proposed) {
      const snapped = this.worldBible.getLocationByName(this.campaignId, proposed) ? proposed : this.worldBible.snapToKnownLocation(this.campaignId, proposed);
      const loc = snapped ? this.worldBible.getLocationByName(this.campaignId, snapped) : null;
      if (loc) {
        this.state.currentLocationId = loc.id;
        this.worldBible.markLocationVisited(this.campaignId, loc.id);
        locationName = loc.name;
      }
    }

    let sceneText = scenarioOpening ?? (opening?.narration.trim() || premise);
    if (arrivalExpected) sceneText = this.withArrival(sceneText, opening, premise);
    if (sceneText && !scenarioOpening) {
      const checked = await this.checkedProse(sceneText);
      if (checked === null) return;
      sceneText = checked;
    }
    if (sceneText) {
      this.addTranscript('dm', sceneText);
      this.broadcastFn({ type: 'narration', text: sceneText, sceneNumber: this.state.currentScene, locationName });
    } else {
      console.warn(`[game-loop] campaign ${this.campaignId} has no premise or scenario opening — opening with introductions only`);
    }

    for (const id of this.state.initiativeOrder) {
      const c = this.characters.get(id);
      if (!c) continue;
      const text = await this.checkedProse(this.introductionFor(c, opening));
      if (text === null) return;
      this.addTranscript('dm', text);
      this.broadcastFn({ type: 'narration', text, sceneNumber: this.state.currentScene });
    }
    this.openingJustDelivered = true;
    console.log(`[game-loop] Opening delivered (${scenarioOpening ? 'scenario' : opening?.narration.trim() ? 'DM' : 'premise'} scene-setting, ${this.characters.size} introductions)`);
  }

  /**
   * The opening of a transported party always carries exactly ONE arrival.
   * The DM is asked for the arrival and the scene as separate fields, the
   * scene starting after they have landed. In order:
   *  - the scene prose itself narrates the transport (the flash, being
   *    hurled out of the kitchen): that IS the arrival, and nothing is put
   *    in front of it — a second transport before it read as the party
   *    being moved twice ("…land hard. They blink…" then "A blinding flash
   *    … Liz and Biz are hurled from their waiting room…");
   *  - the DM's own `arrival` field, when it wrote a real one;
   *  - the scene prose alone, when it already lands the party (arrival
   *    language plus a party member or "they");
   *  - otherwise a deterministic line built from the premise, before the
   *    DM's scenery. A DM `arrival` that is only scenery is kept, after it.
   */
  private withArrival(sceneText: string, opening: DmOpening | null, premise: string): string {
    const names = Array.from(this.characters.values()).map(c => getFirstName(c.definition.name));
    const dmArrival = opening?.arrival?.trim() ?? '';
    const narration = opening?.narration.trim() ?? '';
    const partyWord = new RegExp(`\\b(${[...names, 'they', 'them', 'their', 'you'].map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i');
    let lead: string[];
    if (narration && narratesTransport(narration) && partyWord.test(narration)) {
      if (dmArrival) console.log('[game-loop] Opening scene narrates the transport itself — using it as the arrival, not the separate arrival field');
      return sceneText;
    } else if (dmArrival && hasArrivalBeat(dmArrival)) {
      lead = [dmArrival];
    } else if (!dmArrival && narration && hasArrivalBeat(narration) && partyWord.test(narration)) {
      return sceneText;
    } else {
      console.log('[game-loop] Opening had no arrival beat — adding one built from the premise');
      const pronouns = Array.from(this.characters.values()).map(c => this.ownPronouns(c));
      lead = [fallbackArrival(premise, names, pronouns), dmArrival].filter(Boolean);
    }
    return [...lead, sceneText].filter(Boolean).join('\n\n');
  }

  /**
   * A character as the others see them: the DM's prose, with a natural
   * sentence added for any stated tie it really left out (the relation word
   * or its inverse plus the other name counts as stated), otherwise a plain
   * line from the sheet. See introduceCharacter.
   */
  private introductionFor(c: Character, opening: DmOpening | null): string {
    const fromDm = opening?.introductions.find(i => this.namesMatch(i.name, c.definition.name))?.text;
    const party = this.partyForDm();
    const member = party.find(p => p.name === c.definition.name)!;
    return introduceCharacter(member, fromDm, party);
  }

  stop(): void {
    this.stopped = true;
    // Cancel whatever the current turn is waiting on — its result would be
    // discarded anyway — and wake a parked loop so it can see it is done.
    this.llmAbort.abort();
    this.resumeGate?.release();
    this.resumeGate = null;
    this.clearWhisperTimer();
    this.openWhisperPrompt = null;
    this.openWhisperGuidance = null;
    this.paceWake?.();
    if (this.pendingWhisperResolve) {
      this.pendingWhisperResolve(null);
      this.pendingWhisperResolve = null;
    }
    this.pendingWhisperCharacterId = null;
    // Saved whispers die with the table, but loudly: the player who is
    // still carrying words learns they will never be adjudicated rather
    // than wondering why no verdict ever lands (MUL-73).
    this.drainWhisperQueue();
  }

  endGame(): Promise<void> {
    return runInSafetyScope({ ...this.safetyScope(), where: 'game ending' }, () => this.endGameUnscoped());
  }

  private async endGameUnscoped(): Promise<void> {
    // stop() has closed any open whisper window with no whisper, and the
    // turn waiting on it bails on isStopped — no silence verdict, no trust
    // change. Tell every client now, not after the epilogue and closing
    // reflections, so no countdown keeps running under the ending.
    this.stop();
    this.broadcastFn({ type: 'game-ending' });
    await this.generateEpilogue();
    this.broadcastFn({ type: 'phase-change', phase: 'ended' });
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  get pausedReason(): PauseReason | null {
    return this.pauseReason;
  }

  /**
   * Pause the table. Persists first, then aborts every in-flight LLM call and
   * parks the loop at its next checkpoint: an aborted step is redone on
   * resume, never replaced by a fallback, and nothing half-finished is
   * applied. An open whisper window is held (its countdown stops) rather than
   * closed. Pausing an already-paused table only updates the reason — the
   * host pressing Pause on a quiet-paused table turns it into a host pause,
   * which a stray whisper no longer lifts. Returns whether anything changed.
   */
  pause(reason: PauseReason, by?: string): boolean {
    if (this.stopped || this.pauseReason === reason) return false;
    setCampaignPaused(this.db, this.campaignId, reason);
    const wasRunning = this.pauseReason === null;
    this.pauseReason = reason;
    if (wasRunning) {
      let release!: () => void;
      const promise = new Promise<void>(r => { release = r; });
      this.resumeGate = { promise, release };
      this.llmAbort.abort();
      this.clearWhisperTimer();
      // Freeze the reading wait: what is left of it resumes with the table.
      this.readingClock.hold();
      this.paceWake?.();
    }
    this.broadcastFn({ type: 'game-paused', paused: true, reason, by });
    return true;
  }

  /** Lift a pause: persist, re-arm a held whisper window, wake the loop. */
  resume(by?: string): boolean {
    if (this.stopped || this.pauseReason === null) return false;
    setCampaignPaused(this.db, this.campaignId, null);
    this.pauseReason = null;
    this.quietTurns = 0;
    this.llmAbort = new AbortController();
    this.readingClock.release();
    this.broadcastFn({ type: 'game-paused', paused: false, reason: null, by });
    if (this.pendingWhisperResolve) {
      // The window was held; give the table a fresh countdown for it, and
      // re-send its prompt so every client restarts theirs.
      this.armWhisperTimer(WHISPER_WINDOW_MS);
      if (this.openWhisperPrompt) {
        this.openWhisperPrompt = { ...this.openWhisperPrompt, windowMs: WHISPER_WINDOW_MS, remainingMs: WHISPER_WINDOW_MS };
        this.broadcastFn(this.openWhisperPrompt);
        // The re-sent prompt resets the owner's panel; refill it.
        if (this.openWhisperGuidance) this.sendToOwner(this.openWhisperGuidance.characterId, this.openWhisperGuidance);
      }
    }
    const gate = this.resumeGate;
    this.resumeGate = null;
    gate?.release();
    return true;
  }

  /**
   * Rebuild just enough state from the database to write an epilogue for a
   * table whose loop is gone (the server restarted under it) — End Game on a
   * restart-paused table still gets its closing narration.
   */
  restoreForEpilogue(): void {
    this.loadCharacters();
    const checkpoint = loadCheckpoint(this.db, this.campaignId);
    if (checkpoint) {
      this.state = { ...this.state, ...checkpoint.state };
      // The unfinished scene's story, so the epilogue can tell it.
      this.sceneTurnCount = checkpoint.state.sceneTurnCount ?? 0;
      if (checkpoint.transcript) this.transcript = checkpoint.transcript;
    }
  }

  /** Park while paused. Resolves true to carry on, false once stopped. */
  private async awaitRunnable(): Promise<boolean> {
    while (!this.stopped && this.resumeGate) await this.resumeGate.promise;
    return !this.stopped;
  }

  /**
   * One LLM-backed step of the turn flow, made pause-safe. A real failure
   * still takes the step's own fallback, exactly as before; a failure caused
   * by a pause (the call was aborted) never does — the loop parks and redoes
   * the call once resumed. Returns null only when the game was stopped, in
   * which case the caller must apply nothing and return.
   */
  private async haltable<T>(call: () => Promise<T>, fallback: (e: unknown) => T): Promise<T | null> {
    for (;;) {
      let result: { value: T } | null;
      try {
        result = { value: await call() };
      } catch (e) {
        result = this.stopped || this.pauseReason ? null : { value: fallback(e) };
      }
      if (!(await this.awaitRunnable())) return null;
      if (result) return result.value;
    }
  }

  /** The loop's own natural end (finale, session cap): same close-out as End Game, plus the DB write end-game's handler would have made. */
  private async finishSession(): Promise<void> {
    this.broadcastFn({ type: 'game-ending' });
    await this.generateEpilogue();
    setCampaignPhase(this.db, this.campaignId, 'ended');
    setCampaignPaused(this.db, this.campaignId, null);
    this.broadcastFn({ type: 'phase-change', phase: 'ended' });
    this.stopped = true;
  }

  private runScene(campaign: any): Promise<void> {
    return runInSafetyScope(this.safetyScope(), () => this.runSceneUnscoped(campaign));
  }

  private async runSceneUnscoped(campaign: any): Promise<void> {
    if (!(await this.awaitRunnable())) return;
    const partySize = this.characters.size || 1;
    const sessionHardLimit = 50 + (partySize - 1) * 10;
    if ((this.state.currentTurn ?? 0) >= sessionHardLimit) {
      console.log(`[game-loop] Session hard limit (${sessionHardLimit} turns, party ${partySize}) — ending session`);
      await this.endScene();
      if (this.stopped) return;
      await this.finishSession();
      return;
    }

    let worldSummary = this.worldBible.getSummary(this.campaignId, this.state.currentLocationId ?? undefined);
    const npcHint = this.getNpcEngagementHint();
    if (npcHint) worldSummary += '\n' + npcHint;
    const whisperHint = this.getWhisperTensionHint();
    if (whisperHint) worldSummary += '\n' + whisperHint;
    const narrateArgs = {
      ctx: {
        preset: campaign.dm_preset,
        houseRules: campaign.house_rules,
        dmInstructions: campaign.dm_instructions ?? null,
        dmCustomPrompt: campaign.dm_custom_prompt ?? null,
        campaignId: this.campaignId,
        worldSummary,
        transcript: this.transcript,
        systemId: campaign.system_id,
        influences: getInfluences(this.db, this.campaignId),
        party: this.partyForDm(),
        gentlePeril: this.gentlePeril(),
        rating: this.rating(),
        metNpcs: this.metNpcNames(),
      },
      pacing: {
        sceneNumber: this.state.currentScene,
        sceneTurnCount: this.sceneTurnCount,
        characterSummaries: this.getCharacterSummaries(),
        partyInventories: Array.from(this.characters.values()).map(c => ({ name: c.definition.name, inventory: [...(c.state.inventory ?? [])] })),
        worldItems: this.worldItemsForPrompt(),
        goneItems: this.goneForGood(),
        eatenItems: this.eatenItems(),
        partySize: this.characters.size || 1,
        sessionTurnCount: this.state.currentTurn,
        locationTurnCount: this.locationTurnCount,
        currentLocationName: this.lastLocationName || undefined,
        knownLocationNames: this.worldBible.getAllLocationNames(this.campaignId),
        unvisitedLocationNames: this.worldBible.getUnvisitedLocationNames(this.campaignId),
        isFinale: this.state.currentScene >= 4 && (this.state.currentTurn ?? 0) >= 18,
        afterOpening: this.openingJustDelivered && this.sceneTurnCount === 0,
      },
    };
    this.openingJustDelivered = false;
    // A gentle table: every narration beat passes the tone gate (tone-gate.ts).
    const narrateGated = async (pacing: typeof narrateArgs.pacing & { repeatedBeat?: string }) => this.toneGated('narration',
      await this.dm.narrate(narrateArgs.ctx, pacing),
      n => n.narration,
      feedback => this.dm.narrate({ ...narrateArgs.ctx, toneFeedback: feedback }, pacing),
      { mapText: (n, edit) => ({ ...n, narration: edit(n.narration) }) },
    );
    const narration = await this.haltable(async () => {
      let narration = await this.dm.narrate(narrateArgs.ctx, narrateArgs.pacing);
      if (this.isDegenerateNarration(narration.narration)) {
        console.log(`[game-loop] Degenerate narration detected ("${narration.narration.slice(0, 40)}..."), retrying`);
        narration = await this.dm.narrate(narrateArgs.ctx, narrateArgs.pacing);
      }
      return this.toneGated('narration', narration, n => n.narration,
        feedback => this.dm.narrate({ ...narrateArgs.ctx, toneFeedback: feedback }, narrateArgs.pacing),
        { mapText: (n, edit) => ({ ...n, narration: edit(n.narration) }) });
    }, (e) => {
      console.error('[game-loop] narration failed:', e);
      return { narration: 'The scene continues...', currentLocationName: '', activeNpcs: [] as string[], isSceneEnd: false, itemMoves: undefined } as DmNarrationResult;
    });
    if (!narration) return;
    const checkedNarration = await this.checkedProse(narration.narration);
    if (checkedNarration === null) return;
    narration.narration = checkedNarration;

    // Live (E9W9YT): a narration came back a round later near word for word
    // (Clerk 734's line, "The brass clip skitters out from under the
    // ledger…") — two narrate calls, one round apart; the model repeating
    // itself, not a double send. A beat that repeats one of the last few is
    // asked for once more, told what it repeated; if that repeats too, the
    // beat is dropped and the round goes on without it.
    const recentBeats = this.recentDmBeats();
    // A sentence already said (an NPC's line, a described image) comes out
    // of an otherwise new beat; a beat that is all repeats is handled whole below.
    {
      const fresh = withoutRepeatedSentences(narration.narration, recentBeats);
      if (fresh) narration.narration = fresh;
    }
    if (repeatsRecentBeat(narration.narration, recentBeats)) {
      console.warn(`[game-loop] narration repeats an earlier DM beat; asking once more: "${narration.narration.slice(0, 80)}"`);
      const repeated = repeatsRecentBeat(narration.narration, recentBeats)!;
      const again = await this.haltable<DmNarrationResult | undefined>(
        () => narrateGated({ ...narrateArgs.pacing, repeatedBeat: repeated }),
        (e) => { console.error('[game-loop] re-narration after a repeated beat failed:', e); return undefined; },
      );
      if (again === null) return;
      const checkedAgain = again ? await this.checkedProse(again.narration) : undefined;
      if (checkedAgain === null) return;
      if (again && checkedAgain && !repeatsRecentBeat(checkedAgain, recentBeats)) {
        narration.narration = withoutRepeatedSentences(checkedAgain, recentBeats) || checkedAgain;
        narration.isSceneEnd = again.isSceneEnd;
        narration.activeNpcs = again.activeNpcs;
        if (again.currentLocationName) narration.currentLocationName = again.currentLocationName;
      } else {
        console.warn('[game-loop] the retry repeated an earlier beat too (or failed); dropping this narration beat');
        narration.narration = '';
      }
    }

    if (narration.narration) {
      this.addTranscript('dm', narration.narration);
      this.applyDeclaredTakenOut(narration.narration);
      // A narration beat can hand things over or destroy them too (live:
      // "'The Alphabet has swallowed the key,' he hisses").
      // The beat's own itemMoves first (live 7RAAQ7: "the Silver Key slips
      // from Biz's fingers" registered nowhere), then the prose cross-check.
      const goneBefore = this.goneForGood();
      const before = this.inventorySnapshot();
      const moved = narration.itemMoves && narration.itemMoves.length > 0 ? this.applyItemMoves(narration.itemMoves, narration.narration) : undefined;
      const changed = new Set<string>(moved?.changed ?? []);
      for (const cid of this.trackNarratedItems(narration.narration, undefined, [], { moves: narration.itemMoves ? moved?.applied ?? [] : undefined, goneBefore, removedFrom: this.removedSince(before) })) changed.add(cid);
      for (const cid of changed) {
        const c = this.characters.get(cid);
        if (!c) continue;
        this.sendStateUpdate(cid, c.state);
        this.db.prepare("UPDATE characters SET state = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(c.state), cid);
      }
    }

    if (narration.currentLocationName) {
      if (narration.currentLocationName === this.lastLocationName) {
        this.locationTurnCount++;
      } else {
        this.locationTurnCount = 1;
        this.lastLocationName = narration.currentLocationName;
      }
      let loc = this.worldBible.getLocationByName(this.campaignId, narration.currentLocationName);
      if (!loc) {
        const snapped = this.worldBible.snapToKnownLocation(this.campaignId, narration.currentLocationName);
        if (snapped) {
          console.log(`[game-loop] Location snapped: "${narration.currentLocationName}" → "${snapped}"`);
          narration.currentLocationName = snapped;
          loc = this.worldBible.getLocationByName(this.campaignId, snapped);
        }
      }
      if (!loc) {
        const knownNames = this.worldBible.getAllLocationNames(this.campaignId);
        if (knownNames.length > 0) {
          const unvisitedNames = knownNames.filter(n => {
            const l = this.worldBible.getLocationByName(this.campaignId, n);
            return l && !this.worldBible.isLocationVisited(this.campaignId, l.id);
          });
          const fallbackName = unvisitedNames.length > 0
            ? unvisitedNames[Math.floor(Math.random() * unvisitedNames.length)]!
            : knownNames[Math.floor(Math.random() * knownNames.length)]!;
          console.log(`[game-loop] DM invented "${narration.currentLocationName}" — force-redirecting to "${fallbackName}" (${unvisitedNames.length} unvisited available)`);
          narration.currentLocationName = fallbackName;
          loc = this.worldBible.getLocationByName(this.campaignId, fallbackName)!;
        } else {
          const newId = randomBytes(16).toString('hex');
          this.worldBible.addLocation({ id: newId, campaignId: this.campaignId, name: narration.currentLocationName, description: null, terrain: null, connections: [], coords: null });
          loc = { id: newId, campaignId: this.campaignId, name: narration.currentLocationName, description: null, terrain: null, connections: [], coords: null };
          console.log(`[game-loop] Auto-created location "${narration.currentLocationName}" (no known locations exist)`);
        }
      }
      this.state.currentLocationId = loc.id;
      this.worldBible.markLocationVisited(this.campaignId, loc.id);
      if (narration.activeNpcs.length > 0) {
        console.log(`[game-loop] Location: "${loc.name}" (${this.locationTurnCount} turns) — NPCs present: ${narration.activeNpcs.join(', ')}`);
      }
      for (const npcName of narration.activeNpcs) {
        // "Wanders Off After Anything Shiny" named as present is Biz's trouble, not someone here.
        if (this.isPartyName(npcName)) continue;
        // "Missing Manual" named as present is a thing, not someone here —
        // unless it speaks or acts in this beat, or is already someone.
        if (isSilentThing(npcName, narration.narration) && !this.allNpcs().some(n => n.name.toLowerCase() === npcName.toLowerCase())) {
          console.log(`[world-bible] "${npcName}" named as present is a thing that never speaks or acts — not filed as an NPC`);
          continue;
        }
        this.worldBible.updateEntityLocation(this.campaignId, npcName, loc.id);
        this.worldBible.ensureEntity(this.campaignId, npcName, loc.id);
        this.worldBible.markEntityKnown(this.campaignId, npcName);
      }

      // No pictures at a classroom or kids table: nothing checks them, and they come from another company.
      if (narration.narration && !campaignMode(this.db, this.campaignId)) generateSceneImage(this.campaignId, narration.currentLocationName, narration.narration)
        .then(result => {
          if (result.imageUrl) {
            this.broadcastFn({ type: 'scene-image', imageUrl: result.imageUrl, locationName: narration.currentLocationName });
          }
        })
        .catch(() => {});
    }

    if (narration.narration) {
      if (!(await this.pace())) return;
      this.broadcastFn({ type: 'narration', text: narration.narration, sceneNumber: this.state.currentScene, locationName: narration.currentLocationName || undefined });
    }

    const roundCount = Math.floor(this.sceneTurnCount / partySize);
    const isFinale = this.state.currentScene >= 4 && (this.state.currentTurn ?? 0) >= 18;
    const baseHardCap = partySize >= 3 ? Math.max(6, 10 - partySize) : partySize === 2 ? 8 : 10;
    const hardCap = isFinale ? Math.min(baseHardCap, 6) : baseHardCap;
    const forceSceneEnd = roundCount >= hardCap;
    if (forceSceneEnd) {
      console.log(`[game-loop] Forcing scene end at round ${roundCount} (${isFinale ? 'finale' : 'hard'} cap)`);
    }

    const escalateThreshold = partySize <= 1 ? 6 : Math.max(4, 7 - partySize);
    const minRounds = this.state.currentScene <= 1
      ? (partySize >= 3 ? 4 : partySize === 2 ? 4 : 5)
      : this.state.currentScene >= 4 ? 3
      : escalateThreshold;
    const allowSceneEnd = roundCount >= minRounds || forceSceneEnd;
    if (narration.isSceneEnd && !allowSceneEnd) {
      console.log(`[game-loop] DM requested scene end at round ${roundCount} but min is ${minRounds} — suppressed`);
    }
    if ((narration.isSceneEnd && allowSceneEnd) || forceSceneEnd) {
      await this.endScene();
      if (this.stopped) return;
      if (isFinale) {
        console.log(`[game-loop] Finale scene concluded — session complete`);
        await this.finishSession();
        return;
      }
      if (!this.stopped) await this.runScene(campaign);
      return;
    }

    const charNames = this.state.initiativeOrder.map(id => this.characters.get(id)?.definition.name ?? `UNKNOWN(${id})`);
    console.log(`[game-loop] Round start: ${charNames.length} characters: ${charNames.join(', ')}`);
    for (const charId of this.state.initiativeOrder) {
      if (!(await this.awaitRunnable())) return;
      if (this.quietTurns >= QUIET_TURNS_BEFORE_PAUSE) {
        console.log(`[game-loop] ${this.quietTurns} turns without a whisper — pausing until someone speaks or the host resumes`);
        this.pause('quiet');
        if (!(await this.awaitRunnable())) return;
      }
      await this.processTurn(charId, campaign);
    }

    if (!this.stopped) await this.runScene(campaign);
  }

  /** A character's turn: a floor flag in it is attributed to the seat that plays the character. */
  private processTurn(characterId: string, campaign: any): Promise<void> {
    return withSafetyScope({ ...this.safetyScope(), characterId, where: `${this.characters.get(characterId)?.definition.name ?? 'a character'}'s turn` }, () => this.processTurnUnscoped(characterId, campaign));
  }

  private async processTurnUnscoped(characterId: string, campaign: any): Promise<void> {
    const character = this.characters.get(characterId);
    if (!character) return;
    // Who was already down before this turn: only they can be helped up by it.
    const downBeforeTurn = new Set(Array.from(this.characters.values()).filter(c => isTakenOut(c.state)).map(c => c.id));

    if (isTakenOut(character.state)) {
      // Down and out of action: no proposals, no whisper window, no action.
      // They come back at the next scene, or when a companion helps them up.
      console.log(`[game-loop] Skipping ${character.definition.name} — taken out and recovering`);
      const first = getFirstName(character.definition.name);
      if (!(await this.pace())) return;
      this.broadcastFn({ type: 'narration', text: `[${first} is still down — out of action until someone helps ${first} up, or the scene ends]`, sceneNumber: this.state.currentScene });
      this.state.currentTurn++;
      this.sceneTurnCount++;
      return;
    }

    this.state.currentTurn++;
    this.sceneTurnCount++;
    this.state.activeCharacterId = characterId;

    const TRUST_BASELINE = 0.50;
    const TRUST_DRIFT_RATE = 0.06;
    const preDrift = character.state.whisperTrust;
    const drift = (TRUST_BASELINE - preDrift) * TRUST_DRIFT_RATE;
    if (Math.abs(drift) > 0.001) {
      character.state.whisperTrust = Math.max(0.10, Math.min(0.95, preDrift + drift));
      console.log(`[game-loop] Trust drift: ${character.definition.name} ${preDrift.toFixed(3)} → ${character.state.whisperTrust.toFixed(3)} (${drift > 0 ? '+' : ''}${drift.toFixed(3)})`);
    }

    const worldSummary = this.worldBible.getSummary(this.campaignId, this.state.currentLocationId ?? undefined);
    // Whatever the story has named so far — narration, resolutions, spoken
    // actions, the scenario opening, a restored checkpoint — is now known to
    // the party. Whispers are private and excluded.
    this.worldBible.revealMentioned(this.campaignId, storyLines(this.transcript).map(m => m.content).join('\n'));
    // Characters get only what the party knows; the DM keeps worldSummary.
    const charWorldContext = this.worldBible.getPlayerKnowledge(this.campaignId, this.state.currentLocationId ?? undefined);
    const charRelationships = this.worldBible.getCharacterRelationships(this.campaignId, characterId, character.definition.name);
    const fullCharContext = [charWorldContext, charRelationships].filter(Boolean).join('\n');
    const sessionRecap = this.transcript.find(m => m.role === 'system' && m.content.startsWith('[Session recap]'))?.content ?? '';
    const recentDm = this.transcript.filter(m => m.role === 'dm').slice(-3).map(m => m.content).join('\n');
    const sceneNarration = sessionRecap ? `${sessionRecap}\n${recentDm}` : recentDm;

    const recallContext = [sceneNarration, fullCharContext].filter(Boolean).join('\n');
    const memories = this.memoryStore.recall(characterId, 8, recallContext);
    if (memories.length > 0) console.log(`[memory] ${character.definition.name}: recalled ${memories.length} memories for context`);

    const partyMembers = Array.from(this.characters.entries())
      .filter(([id]) => id !== characterId)
      .map(([id, c]): PartyMemberView => {
        const lastAction = this.transcript.filter(m => m.role === 'character' && m.characterId === id).slice(-1)[0]?.content;
        return { name: c.definition.name, highConcept: c.definition.highConcept, trouble: c.definition.trouble, stress: c.state.stress, lastAction: lastAction || undefined, ...this.companionView(character, c) };
      });
    const ownPronouns = this.ownPronouns(character);
    // Everyone this character could name: met, in the scene with them, or named in it.
    const npcPronouns = this.worldBible.getNpcPronounsForParty(this.campaignId, this.state.currentLocationId, sceneNarration);
    // Every member's things and what is gone, for the character's own prompts
    // (live WXKC2C: options offered the given-away granola bar).
    const partyItems = [character, ...Array.from(this.characters.values()).filter(c => c.id !== characterId)].map(c => ({ name: c.definition.name, inventory: [...(c.state.inventory ?? [])] }));
    const goneItems = this.goneItems();

    const proposals = await this.haltable(() => this.characterAgent.proposeActions({
        definition: character.definition,
        state: character.state,
        sceneNarration,
        transcript: transcriptVisibleTo(this.transcript, characterId),
        memories,
        worldContext: fullCharContext,
        partyMembers,
        ownPronouns,
        npcPronouns,
        partyItems,
        goneItems,
      }), (e) => {
      console.error('[game-loop] action proposal failed:', e);
      return { actions: [{ description: 'Look around cautiously', reasoning: 'Default action' }, { description: 'Press forward despite the uncertainty', reasoning: 'Fallback bold option' }] };
    });
    if (!proposals) return;

    // Options are in the character's own voice: "I tell Mom Liz…" is "I tell Mom…".
    const ownTerms = this.addressTermsOf(characterId);
    for (const a of proposals.actions) {
      a.description = repairAddress(a.description.replace(/\*+/g, '').replace(/_+/g, '').replace(/^#+\s*/, '').trim(), ownTerms, { vocative: false });
    }
    // A companion's trait is not a being ("warning the Wanders Off" → "warning
    // Biz"); an option that follows this character's own trait as a being is dropped.
    proposals.actions = optionsWithoutSheetBeings(proposals.actions, character.definition.name, this.sheetOwners());
    // Never an option that reaches for a gone thing or puts a thing in a mouth (live WXKC2C).
    {
      const heldNow = partyItems.flatMap(p => p.inventory);
      const before = proposals.actions.map(a => a.description);
      proposals.actions = optionsWithoutMouthedThings(optionsWithoutGoneItems(proposals.actions, goneItems, heldNow), [...heldNow, ...goneItems]);
      // Live (5YHBZS): "Tell Biz to hold the brass button steady" — Biz did not hold it.
      proposals.actions = optionsWithoutUnheldHolds(proposals.actions, {
        owner: character.definition.name,
        inventories: partyItems,
        known: this.knownItemNames(),
        terms: ownTerms,
      });
      const cut = before.filter(d => !proposals.actions.some(a => a.description === d));
      if (cut.length > 0) console.log(`[items] ${character.definition.name}: dropped option(s) that reach for a gone thing or mouth a thing: ${cut.map(d => `"${d}"`).join(', ')}`);
    }
    for (const a of proposals.actions) a.description = withoutTheAfterArticle(fixIndefiniteArticles(a.description));
    // Round 18 (39PF4D): "Circled the exit code…" — options are in the present.
    proposals.actions = optionsInPresent(proposals.actions);
    // Round 17 (5YHBZS): "I use my Fine Print to find the clause…" — no sheet term as a game term in an option.
    {
      const sheet = this.mechanicSheet(character);
      for (const a of proposals.actions) a.description = withoutMechanics(a.description, sheet);
      proposals.actions = proposals.actions.filter(a => a.description.trim().length > 0);
    }
    // A gentle table's child reads their own options (round 16, NUMMRL: "pull
    // her back before the shelf slams shut on her hand"): softened, then all
    // judged in one short call, and a flagged option dropped — never rewritten.
    // Round 18 (39PF4D): a grown-up's options too ("Sneak a pen behind my back
    // to threaten The Dust Bunny with a formal audit"), under the grown-up's rule.
    // Round 20: the rating decides — the child's options from storybook
    // down, a grown-up's at gentle only; softened at gentle only.
    const optionsPolicy = this.policy();
    const optionsChild = this.isChild(character);
    for (const a of proposals.actions) this.noteProtected(a.description, `${character.definition.name}'s options`);
    const optionsJudged = optionsChild ? optionsPolicy.childOptions : optionsPolicy.adultOptions;
    if (optionsJudged) {
      const child = optionsChild;
      if (child && optionsPolicy.soften) {
        for (const a of proposals.actions) {
          a.description = softenForChildren(a.description);
          if (a.reasoning) a.reasoning = softenForChildren(a.reasoning);
        }
      }
      const options = proposals.actions;
      const gated = await this.haltable(
        () => gateChildOptions(options.map(a => a.description), child
          ? { judge: GameLoop.toneListJudge, children: this.childNames(), ownFeelings: this.ownFeelings(character), label: character.definition.name, minors: this.minorNames(), protectedPeople: this.protectedPeople(), ...this.toneTier() }
          : { judge: GameLoop.toneListJudge, children: this.childNames(), optionsFor: 'adult', label: character.definition.name, minors: this.minorNames(), protectedPeople: this.protectedPeople(), ...this.toneTier() }),
        (e) => { console.error('[tone-gate] options gate failed — kept as written:', e); return { keep: options.map((_, i) => i), dropped: [] }; },
      );
      if (!gated) return;
      proposals.actions = gated.keep.map(i => options[i]!);
    }
    // Round 21 (FYXZTP): "I lunge at Silas, grabbing his throat" was offered
    // to Aldric at mature — options the rating does not judge were read by
    // nobody but the backstop. Every character's options, at every rating,
    // go to the floor judge with the protected list.
    if (!optionsJudged && proposals.actions.length > 0) {
      const options = proposals.actions;
      const gated = await this.haltable(
        () => gateChildOptions(options.map(a => a.description), { judge: GameLoop.toneListJudge, children: this.childNames(), optionsFor: optionsChild ? 'child' : 'adult', label: character.definition.name, minors: this.minorNames(), protectedPeople: this.protectedPeople(), tier: 'floor' }),
        (e) => { console.error('[floor] options floor judge failed — the backstop decides:', e); return { keep: options.map((_, i) => i), dropped: [] }; },
      );
      if (!gated) return;
      proposals.actions = gated.keep.map(i => options[i]!);
    }
    // Round 20: the safety floor, at every rating — an option that crosses it is never offered.
    {
      const floorCtx = { minors: this.minorNames() };
      proposals.actions = proposals.actions.filter(a => {
        if (floorBackstop(a.description, floorCtx).length === 0) return true;
        console.warn(`[floor] options (${character.definition.name}): dropped "${redactLog(a.description).slice(0, 160)}"`);
        return false;
      });
    }

    if (!(await this.pace({ window: true }))) return;
    this.sendToOwner(characterId, {
      type: 'action-proposals',
      characterId,
      characterName: character.definition.name,
      actions: proposals.actions.map(a => a.description),
      actionReasons: proposals.actions.map(a => a.reasoning),
      whisperTrust: character.state.whisperTrust,
    });

    this.sendStateUpdate(characterId, character.state);
    this.state.awaitingWhisper = true;
    const mood = this.buildCharacterMood(character, memories);
    const trustHint = this.buildTrustHint(character);
    const companionLastAction = this.getCompanionLastAction(characterId);
    const suggestions = this.buildWhisperSuggestions(character, proposals.actions.map(a => a.description), sceneNarration, companionLastAction);
    const goals = this.characterAgent.deriveGoals(memories);
    // Drain this character's saved whispers BEFORE the window opens: a
    // player who spoke between windows is heard now (MUL-73), and a
    // whisper that lands after this drain simply queues for the next
    // window rather than racing a half-open slot. carryingQueued tells
    // the client not to render a countdown it cannot win — the wait below
    // is skipped when saved words are already in hand.
    const carrying = this.whisperQueue.get(characterId);
    if (carrying) this.whisperQueue.delete(characterId);
    const carryingSaved = !!carrying && carrying.length > 0;
    // The window's length travels with the prompt so the client counts down
    // from what the server will actually wait, not a number of its own.
    const windowMs = carryingSaved ? 0 : (this.firstWhisperWindow ? FIRST_WHISPER_WINDOW_MS : WHISPER_WINDOW_MS);
    // The table sees who is deciding and the countdown; the mood, goals and
    // suggestion chips are built from this character's private options, so
    // they go to the seat that plays them, right behind the prompt.
    const whisperPrompt: Extract<ServerMessage, { type: 'whisper-prompt' }> = {
      type: 'whisper-prompt', characterId, characterName: character.definition.name,
      carryingQueued: carrying?.length,
      ...(carryingSaved ? {} : { windowMs, remainingMs: windowMs }),
    };
    const guidance: Extract<ServerMessage, { type: 'whisper-guidance' }> = {
      type: 'whisper-guidance', characterId, mood, trustHint, suggestions,
      goals: goals.length > 0 ? goals : undefined,
    };
    if (!(await this.pace({ window: true }))) return;
    this.broadcastFn(whisperPrompt);
    if (!carryingSaved) this.sendToOwner(characterId, guidance);

    let whisper: string | null;
    if (carryingSaved) {
      whisper = carrying!.join('\n');
    } else {
      this.firstWhisperWindow = false;
      this.openWhisperPrompt = whisperPrompt;
      this.openWhisperGuidance = guidance;
      whisper = await this.waitForWhisper(characterId, windowMs);
      this.openWhisperPrompt = null;
      this.openWhisperGuidance = null;
    }
    // A whisper that landed in a window the pause was holding is kept: the
    // turn picks up here with it once the host resumes.
    if (!(await this.awaitRunnable())) return;
    this.state.awaitingWhisper = false;
    this.quietTurns = whisper ? 0 : this.quietTurns + 1;

    if (whisper) {
      this.addTranscript('whisper', whisper, characterId);
    }

    const decision = await this.haltable(() => this.characterAgent.decideAction(
        { definition: character.definition, state: character.state, sceneNarration, transcript: transcriptVisibleTo(this.transcript, characterId), memories, worldContext: fullCharContext, partyMembers, ownPronouns, npcPronouns, partyItems, goneItems },
        whisper,
      ), (e) => {
      console.error('[game-loop] action decision failed:', e);
      const fallbackAction = proposals.actions[0]?.description ?? 'Waits and observes';
      return {
        chosenAction: fallbackAction,
        spokenWords: null as string | null,
        innerThought: `I should ${fallbackAction.toLowerCase()} — the situation demands action, even if I'm uncertain.`,
        whisperedInfluence: 'ignored' as const,
        trustDelta: 0,
      };
    });
    if (!decision) return;

    decision.chosenAction = decision.chosenAction.replace(/\*+/g, '').replace(/_+/g, '').replace(/^#+\s*/, '').trim();
    if ('spokenWords' in decision && decision.spokenWords) {
      decision.spokenWords = decision.spokenWords.replace(/\*+/g, '').replace(/_+/g, '').trim();
    }
    // Live (WXKC2C): Biz handed Mom the pen with spokenWords `""` — no line.
    decision.spokenWords = spokenOrNull(decision.spokenWords);
    // Round 17 (5YHBZS): "Dad a bottle cap to Mom…" — the model's, a kin word in the verb slot.
    decision.chosenAction = repairKinWordAsVerb(decision.chosenAction);
    // The address guard, here at the source so the transcript line, the
    // DM's ruling and every screen carry the same text: Biz calls Liz
    // "Mom", in speech and in thought.
    const addressTerms = this.addressTermsOf(characterId);
    if (addressTerms.length > 0) {
      if (decision.spokenWords) decision.spokenWords = repairAddress(decision.spokenWords, addressTerms, { vocative: true });
      decision.innerThought = repairAddress(decision.innerThought, addressTerms, { vocative: false });
      decision.chosenAction = repairAddress(decision.chosenAction, addressTerms, { vocative: false });
    }
    // "My son is a minor" from a Liz whose sheet calls Biz her "kid", with
    // Biz they/them: the speaker's own word for their only child at the table.
    {
      const members = this.pronounMembers();
      const speaker = members.find(m => this.namesMatch(m.name, character.definition.name));
      if (speaker) {
        if (decision.spokenWords) decision.spokenWords = ownKinNouns(decision.spokenWords, speaker, members);
        decision.chosenAction = ownKinNouns(decision.chosenAction, speaker, members);
        decision.innerThought = ownKinNouns(decision.innerThought, speaker, members);
      }
      // "…before the crowd eats us": a family table's words, the character's
      // own included, keep to gentle peril (round 20: at the gentle rating).
      if (this.policy().soften) {
        if (decision.spokenWords) decision.spokenWords = softenForChildren(decision.spokenWords);
        decision.chosenAction = softenForChildren(decision.chosenAction);
        // The thought is read by the player — at WXKC2C, a ten-year-old: "before Unit 7-G swallows us whole".
        decision.innerThought = softenForChildren(decision.innerThought);
      }
    }
    // A companion's trait is a trait: "I warn the Wanders Off…" is "I warn Biz…".
    {
      const others = this.sheetOwners().filter(o => !this.namesMatch(o.name, character.definition.name));
      decision.chosenAction = sheetPhrasesToNames(decision.chosenAction, others);
    }

    // Round 20: the safety floor, at every rating — a character's action,
    // words and thought never carry violence or sexual content aimed at a
    // child. What crosses it goes; an action left empty falls back below.
    //
    // Round 22 (BH9P94): spoken words get ONLY this deterministic backstop —
    // no judge call. Batching the speech into the ruling's floor judge is
    // not cheap: the ruling is written while the table reads the action, so
    // the action-taken frame (the speech with it) goes out before the ruling
    // or its judge exist; judging the speech there would hold every action
    // back for the ruling's LLM call and its judge. The options' floor judge
    // runs before the decision, so it never sees the speech either. What
    // does hold: the speech names people for the protected list
    // (noteProtected), the backstop reads it with that list, and at mature
    // the options the character chose from were floor-judged. A separate
    // judge call on speech would add one judge round trip per spoken turn.
    {
      for (const t of [decision.chosenAction, decision.spokenWords ?? '', decision.innerThought]) this.noteProtected(t, `${character.definition.name}'s words`);
      const floorCtx = { minors: this.minorNames() };
      const label = character.definition.name;
      decision.chosenAction = withoutFloorBreaches(decision.chosenAction, floorCtx, `action (${label})`).text;
      if (decision.spokenWords) decision.spokenWords = withoutFloorBreaches(decision.spokenWords, floorCtx, `speech (${label})`).text || null;
      decision.innerThought = withoutFloorBreaches(decision.innerThought, floorCtx, `thought (${label})`).text;
    }
    if (decision.chosenAction.trim().length < 20) {
      console.log(`[game-loop] Degenerate action detected (${decision.chosenAction.trim().length} chars: "${decision.chosenAction.trim()}"), using proposal fallback`);
      decision.chosenAction = proposals.actions[0]?.description ?? 'Surveys the surroundings, weighing the options carefully';
    }

    const genericPatterns = [
      /^something (feels|is|seems|isn't|doesn't feel) (off|wrong|right)/i,
      /^i (need|should|must|have) to be careful/i,
      /^i (should|must|need to) (proceed|be) cautious/i,
      /^i (sense|feel) (something|danger|that something)/i,
      /^(this|something) (doesn't feel|isn't|seems) (right|wrong|off)/i,
      /^i have a bad feeling/i,
      /^i need to act now\.?$/i,
      /^i must tread carefully/i,
      /^(caution|careful|cautious|vigilant|wary)/i,
    ];
    if (genericPatterns.some(p => p.test(decision.innerThought))) {
      const truncAtWord = (s: string, max: number) => {
        if (s.length <= max) return s;
        const cut = s.lastIndexOf(' ', max);
        let result = cut > max * 0.4 ? s.slice(0, cut) : s.slice(0, max);
        result = result.replace(/\s+(a|an|the|and|or|but|in|on|at|to|of|for|with|my|their|its|this|that)\s*$/i, '');
        return result;
      };
      const actionSnippet = truncAtWord(decision.chosenAction
        .replace(/^I\s+/i, '')
        .replace(/^(try|attempt|decide|choose|want|drawing on|invoking|using) (to\s+)?/i, '')
        .split(/[.!]/)[0]?.trim() ?? 'act', 50);
      const rawMemory = memories.length > 0
        ? truncAtWord(memories[0]!.content.split(/[.!]/)[0]?.trim() ?? '', 60) || null
        : null;
      const fixPronouns = (s: string) => s.replace(/\bi\b/g, 'I').replace(/\bi'/g, "I'");
      let memoryPhrase: string | null = null;
      if (rawMemory) {
        const memIdx = Math.floor(character.state.stress + character.state.fatePoints + (this.state.currentTurn ?? 0)) % 4;
        if (/^I\s/i.test(rawMemory)) {
          const verb = fixPronouns(rawMemory.replace(/^I\s+/i, ''));
          const starters = [`The memory of when I ${verb} steadies me`, `I remember — I ${verb}`, `Having ${verb} before, I know what to do`, `Drawing on when I ${verb}`];
          memoryPhrase = starters[memIdx]!;
        } else {
          const starters = [`I recall ${fixPronouns(rawMemory)}`, `The thought of ${fixPronouns(rawMemory)} lingers`, `Remembering ${fixPronouns(rawMemory)}`, `${fixPronouns(rawMemory)} echoes in my mind`];
          memoryPhrase = starters[memIdx]!;
        }
      }
      const contextDetail = memoryPhrase
        ? `${memoryPhrase} — now I need to ${actionSnippet.toLowerCase()}`
        : `I'm going to ${actionSnippet.toLowerCase()} — ${character.state.stress >= 2 ? 'the pressure is mounting and I cannot afford another mistake' : 'this is my best move given what I know'}`;
      decision.innerThought = `${contextDetail}.`;
    }

    decision.innerThought = decision.innerThought.replace(/\bi\b/g, 'I').replace(/\bi'/g, "I'");

    // The character's own report of how it took the whisper, checked against
    // what it actually did (see whisper-verdict.ts).
    if (whisper) {
      const checked = checkedWhisperVerdict(whisper, decision.chosenAction, decision.spokenWords, decision.whisperedInfluence);
      if (checked !== decision.whisperedInfluence) {
        console.log(`[game-loop] ${character.definition.name} said it followed the whisper, but "${decision.chosenAction.slice(0, 60)}" shares nothing with it — counted as partial`);
        decision.whisperedInfluence = checked;
      }
    }

    // What the table sees never mentions the whisper (live: "Biz: Sprint
    // down the spiraling passage with Mom, ignoring the conveyor belt
    // whisper."). Checked after the verdict, which reads the action against
    // the whisper; the private thought is left as it is.
    {
      const publicAction = withoutWhisperMentions(decision.chosenAction);
      decision.chosenAction = publicAction.trim().length >= 20 ? publicAction
        : (proposals.actions[0]?.description ?? 'Surveys the surroundings, weighing the options carefully');
      if (decision.spokenWords) decision.spokenWords = spokenOrNull(withoutWhisperMentions(decision.spokenWords));
    }
    // Their own words keep the NPCs' pronouns (live: "Barnaby didn’t steal it, he’s showing us!").
    decision.chosenAction = this.fixNpcPronouns(decision.chosenAction, { speech: true });
    if (decision.spokenWords) decision.spokenWords = this.fixNpcPronouns(decision.spokenWords, { speech: true });
    decision.innerThought = this.fixNpcPronouns(decision.innerThought, { speech: true });
    // Round 16 (NUMMRL). No game mechanics in what a character thinks or
    // says ("Biz just earned a fate point", "my trust is too low to…"); no
    // pronoun glued to an NPC's name ("Barnaby it, you said…"); "an engine".
    {
      // Round 17 (5YHBZS): the sheet's skills, aspects and stunts too ("I will use my Rapport to…").
      const sheet = this.mechanicSheet(character);
      const thought = withoutMechanics(decision.innerThought, sheet);
      decision.innerThought = fixIndefiniteArticles(thought.trim() ? thought : endSentence(`I'll ${lowerFirst(decision.chosenAction.replace(/^I\s+/i, ''))}`));
      if (decision.spokenWords) {
        const npcNames = [...new Set([...this.knownNpcNames(), ...this.allNpcs().map(n => n.name)])];
        decision.spokenWords = spokenOrNull(fixIndefiniteArticles(withoutStrayPronounAfterName(withoutMechanics(decision.spokenWords, sheet), npcNames)));
      }
      decision.chosenAction = fixIndefiniteArticles(decision.chosenAction);
    }
    // A gentle table's child reads their own character's thought (NUMMRL:
    // "she looks so stressed with that wound"): softened, judged, a flagged
    // sentence out. Round 17 (5YHBZS): the child's own fear ("I'm too scared
    // to lose Mom again" — their aspect) is theirs: kept, softened at most.
    const thoughtPolicy = this.policy();
    if (thoughtPolicy.childThought && this.isChild(character)) {
      const thought = decision.innerThought;
      const gated = await this.haltable(
        () => gateChildThought(thought, { judge: GameLoop.toneJudge, children: this.childNames(), ownFeelings: this.ownFeelings(character), people: this.thoughtPeople(character), label: character.definition.name, soften: thoughtPolicy.soften, minors: this.minorNames(), protectedPeople: this.protectedPeople(), ...this.toneTier() }),
        (e) => { console.error('[tone-gate] thought gate failed — kept softened:', e); return thoughtPolicy.soften ? softenForChildren(thought) : thought; },
      );
      if (gated === null) return;
      decision.innerThought = gated;
    }

    let actionTranscript = `${character.definition.name}: ${decision.chosenAction}`;
    if (decision.spokenWords) {
      actionTranscript += ` — "${decision.spokenWords}"`;
    }
    this.addTranscript('character', actionTranscript, characterId);
    if (whisper) {
      const influenceNote = decision.whisperedInfluence === 'followed'
        ? `${character.definition.name} heeded the whisper`
        : decision.whisperedInfluence === 'partially-followed'
        ? `${character.definition.name} partially heeded the whisper`
        : `${character.definition.name} resisted the whisper`;
      this.addTranscript('system', `[${influenceNote}, trust: ${character.state.whisperTrust.toFixed(2)}]`, characterId);
    }
    // The table sees what they did and said; what they thought, and how they
    // took the whisper, is for the seat that plays them.
    if (!(await this.pace())) return;
    this.broadcastFn({
      type: 'action-taken',
      characterId,
      characterName: character.definition.name,
      action: decision.chosenAction,
      spokenWords: decision.spokenWords ?? null,
    });
    this.sendToOwner(characterId, {
      type: 'character-thought',
      characterId,
      characterName: character.definition.name,
      innerThought: decision.innerThought,
      whisperInfluence: whisper ? decision.whisperedInfluence : 'none',
    });

    let effectiveDelta = decision.trustDelta;
    if (whisper && effectiveDelta === 0) {
      if (decision.whisperedInfluence === 'ignored') {
        effectiveDelta = -0.08;
      } else if (decision.whisperedInfluence === 'partially-followed') {
        effectiveDelta = character.state.whisperTrust < 0.40 ? 0.06
          : character.state.whisperTrust < 0.60 ? 0.04
          : character.state.whisperTrust < 0.75 ? 0.02
          : 0;
      } else {
        effectiveDelta = character.state.whisperTrust < 0.50 ? 0.08
          : character.state.whisperTrust < 0.70 ? 0.05
          : character.state.whisperTrust < 0.85 ? 0.03
          : 0.015;
      }
    }
    const currentTrust = character.state.whisperTrust;
    if (currentTrust >= 0.80 && effectiveDelta > 0) {
      effectiveDelta *= currentTrust >= 0.90 ? 0.25 : 0.5;
    }
    const recoveryCap = currentTrust < 0.40 && effectiveDelta > 0 ? 0.12 : 0.08;
    if (effectiveDelta > recoveryCap) effectiveDelta = recoveryCap;
    character.state.whisperTrust = Math.max(0.10, Math.min(0.95, currentTrust + effectiveDelta));
    if (recoveryCap === 0.12 && effectiveDelta > 0) {
      console.log(`[game-loop] Low-trust recovery boost: ${character.definition.name} trust ${currentTrust.toFixed(2)} → ${character.state.whisperTrust.toFixed(2)} (+${effectiveDelta.toFixed(2)}, cap raised to 0.12)`);
    }

    if (whisper) {
      if (!this.sceneWhisperStats.has(characterId)) {
        this.sceneWhisperStats.set(characterId, { name: character.definition.name, followed: 0, partial: 0, ignored: 0, trustStart: currentTrust, trustEnd: character.state.whisperTrust });
      }
      const stats = this.sceneWhisperStats.get(characterId)!;
      stats.trustEnd = character.state.whisperTrust;
      if (decision.whisperedInfluence === 'followed') stats.followed++;
      else if (decision.whisperedInfluence === 'partially-followed') stats.partial++;
      else stats.ignored++;
    }

    const diceResult = rollDice(this.getSystemDefaultDice(campaign.system_id));
    this.addTranscript('dice', diceResult.description);

    // The DM starts writing the ruling now, while the table reads the action;
    // the dice appear once the action has been read, and the ruling once the
    // dice have had their glance AND it is written — whichever is later, so
    // the reading time runs under the LLM call instead of on top of it. The
    // roll is fixed here, so a pause redoes only the ruling on resume — same
    // action, same roll. On a stop the call is aborted and resolves null.
    const rulingCtx = {
      preset: campaign.dm_preset, houseRules: campaign.house_rules,
      dmInstructions: campaign.dm_instructions ?? null, dmCustomPrompt: campaign.dm_custom_prompt ?? null,
      campaignId: this.campaignId, worldSummary, transcript: this.transcript, systemId: campaign.system_id,
      influences: getInfluences(this.db, this.campaignId),
      party: this.partyForDm(),
      gentlePeril: this.gentlePeril(),
      rating: this.rating(),
      metNpcs: this.metNpcNames(),
    };
    // A gentle table: the ruling passes the tone gate (tone-gate.ts) before
    // anything else reads it — the regenerated ruling is ruled on as usual.
    const resolveGated = async (...args: ResolveArgs) => this.toneGated('ruling',
      await this.dm.resolve(rulingCtx, ...args),
      r => r.narration,
      feedback => this.dm.resolve({ ...rulingCtx, toneFeedback: feedback }, ...args),
      // Round 16 (NUMMRL): kept while still flagged, the flagged phrases come
      // out of the narration before anything — memory included — reads it.
      { mapText: (r, edit) => ({ ...r, narration: edit(r.narration) }) },
    );
    const missingItems = this.missingItemsFor(character, decision.chosenAction);
    const ruling = this.haltable(() => resolveGated(
        decision.spokenWords
          ? `${decision.chosenAction} — says: "${decision.spokenWords}"`
          : decision.chosenAction,
        diceResult,
        this.state.currentScene,
        {
          id: characterId, name: character.definition.name, skills: character.definition.skills,
          stress: character.state.stress, consequences: character.state.consequences, fatePoints: character.state.fatePoints,
          aspects: character.definition.aspects, highConcept: character.definition.highConcept, trouble: character.definition.trouble,
          inventory: character.state.inventory,
          missingItems,
          worldItems: this.worldItemsForPrompt(),
          goneItems: this.goneForGood(),
          eatenItems: this.eatenItems(),
          partyMembers: Array.from(this.characters.entries())
            .filter(([id]) => id !== characterId)
            .map(([id, c]) => ({ id, name: c.definition.name, inventory: c.state.inventory ?? [], ...(isTakenOut(c.state) ? { takenOut: true } : {}) })),
        },
      ), (e) => {
      console.error('[game-loop] resolution failed, narrating without mechanics:', e);
      const actionSummary = (decision.chosenAction
        .replace(/^I\s+/i, '')
        .replace(/^(try|attempt|decide|choose|want) to\s+/i, '')
        .split(/[.!]/)[0] ?? '')
        .trim()
        .slice(0, 80);
      return {
        diceExpression: null, difficulty: null, skill: null,
        outcome: 'tie' as const,
        narration: `${getFirstName(character.definition.name)} pushes through, but the cost is felt immediately.`,
        stateChanges: [{ characterId, field: 'stress' as const, action: 'set' as const, value: Math.min(character.state.stress + 1, 3) }],
      };
    });
    ruling.catch(() => {}); // awaited below; never an unhandled rejection if we bail first
    if (!(await this.pace())) return;
    this.broadcastFn({ type: 'dice-roll', result: diceResult, context: decision.chosenAction });
    const resolution = await ruling;
    if (!resolution) return;
    // Round 17 (5YHBZS): told Correction Form 7-B was gone, the ruling wrote
    // "the damp form tears clean off its staple". Logged, not regenerated:
    // a noun in the prose is too weak a signal to spend a second ruling on.
    if (missingItems.length > 0) {
      const handled = narratesGoneItemInHand(resolution.narration, missingItems);
      if (handled.length > 0) console.warn(`[items] ${character.definition.name}'s ruling still handles ${handled.map(h => `"${h}"`).join(', ')}, told it was gone: "${resolution.narration.slice(0, 160)}"`);
    }

    if (resolution.narration === '__FALLBACK__') {
      const fallbackAction = (decision.chosenAction
        .replace(/^I\s+/i, '')
        .replace(/^(try|attempt|decide|choose|want|drawing on|invoking|using) (to\s+)?/i, '')
        .replace(/\bmy\b/gi, 'the')
        .replace(/\bmyself\b/gi, getFirstName(character.definition.name).toLowerCase())
        .replace(/\bI('m|'ll|'ve|'d)?\b/g, getFirstName(character.definition.name))
        .split(/[.!]/)[0] ?? '')
        .trim()
        .slice(0, 80);
      resolution.narration = this.plainOutcome(character, resolution.outcome);
    }

    // The server's own lines appended to the ruling this turn (corrections,
    // asides, invoke and compel beats): the table reads them, the memory
    // writers do not (round 16 — "The worry about Biz flared up again" was a
    // compel line, stored as Liz's memory).
    const stockBeats: string[] = [];
    if (diceResult && resolution.difficulty != null && resolution.skill && campaign.system_id === 'fate-core') {
      if (resolution.difficulty > 8) {
        console.log(`[game-loop] FATE difficulty capped: DM set ${resolution.difficulty}, max is 8 (Legendary)`);
        resolution.difficulty = 8;
      }
      if (resolution.difficulty < 0) resolution.difficulty = 0;
      const skillKey = Object.keys(character.definition.skills).find(k => k.toLowerCase() === resolution.skill!.toLowerCase());
      const skillRank = skillKey ? (character.definition.skills[skillKey] ?? 0) : 0;
      const diffFloor = Math.max(0, skillRank - 1);
      if (resolution.difficulty < diffFloor) {
        console.log(`[game-loop] FATE difficulty floored: DM set ${resolution.difficulty}, skill ${resolution.skill} +${skillRank} → min difficulty ${diffFloor}`);
        resolution.difficulty = diffFloor;
      }
      const effort = diceResult.total + skillRank;
      const shifts = effort - resolution.difficulty;
      const correctOutcome: 'success' | 'failure' | 'tie' | 'success-with-cost' =
        shifts >= 1 ? 'success'
        : shifts === 0 ? 'tie'
        : shifts >= -2 ? 'success-with-cost'
        : 'failure';
      if (resolution.outcome !== correctOutcome) {
        console.log(`[game-loop] FATE outcome corrected: DM said ${resolution.outcome}, math says ${correctOutcome} (effort ${effort} vs diff ${resolution.difficulty}, shifts ${shifts})`);
        const dmSaid = resolution.outcome;
        resolution.outcome = correctOutcome;
        if (dmSaid === 'success' && (correctOutcome === 'tie' || correctOutcome === 'success-with-cost' || correctOutcome === 'failure')) {
          const correctionBeats: Record<string, string[]> = outcomeLines(getFirstName(character.definition.name), this.ownPronouns(character)).correction;
          const beats = correctionBeats[correctOutcome] ?? [];
          if (beats.length > 0) {
            const beat = this.lines.pick(`correction-${correctOutcome}`, beats, this.recentStoryText());
            resolution.narration = appendBeat(resolution.narration, beat);
            stockBeats.push(beat);
          }
        }
      }

      if (campaign.dm_preset === 'professor') {
        const ladderNames = ['Mediocre', 'Average', 'Fair', 'Good', 'Great', 'Superb', 'Fantastic', 'Epic', 'Legendary'];
        const diffName = ladderNames[resolution.difficulty] ?? `+${resolution.difficulty}`;
        const effortName = ladderNames[Math.max(0, Math.min(effort, 8))] ?? `+${effort}`;
        const dSign = diceResult.total >= 0 ? '+' : '';
        const aside = shifts >= 1
          ? `(${resolution.skill} +${skillRank} with dice ${dSign}${diceResult.total} = ${effortName} (+${effort}) vs ${diffName} (+${resolution.difficulty}) — ${shifts} shift${shifts !== 1 ? 's' : ''} of success!)`
          : shifts === 0
          ? `(${resolution.skill} +${skillRank} ties the ${diffName} (+${resolution.difficulty}) difficulty — a tie means you succeed, but at a minor cost.)`
          : `(${resolution.skill} +${skillRank} with dice ${dSign}${diceResult.total} = +${effort} vs ${diffName} (+${resolution.difficulty}) — ${Math.abs(shifts)} shift${Math.abs(shifts) !== 1 ? 's' : ''} short.${character.state.fatePoints > 0 ? ' An aspect invoke for +2 could have changed this!' : ''})`;
        resolution.narration = appendBeat(resolution.narration, aside);
        stockBeats.push(aside);
      }
    }

    const fpSpentByDm = resolution.stateChanges.some(c => c.field === 'fatePoints' && c.action === 'set' && typeof c.value === 'number' && c.value < character.state.fatePoints);
    if (!fpSpentByDm && character.state.fatePoints > 0) {
      const searchText = `${decision.chosenAction} ${decision.innerThought}`.toLowerCase();
      const allAspects = [character.definition.highConcept, ...character.definition.aspects].filter(Boolean);

      const intentPhrases = /\b(drawing on|invoking|calling upon|channeling|relying on|using)\s+(my|the|their)\b/i;
      const hasInvokeIntent = intentPhrases.test(decision.chosenAction) || intentPhrases.test(decision.innerThought);

      const stopWords = new Set(['never', 'that', 'tell', 'have', 'been', 'from', 'with', 'into', 'over', 'even', 'just', 'only', 'also', 'very', 'when', 'then', 'than', 'them', 'they', 'this', 'what', 'will', 'more', 'some', 'know', 'take', 'come', 'make']);
      const invoked = allAspects.some(aspect => {
        const words = aspect.toLowerCase().split(/[\s-]+/).filter(w => w.length > 3 && !stopWords.has(w));
        if (words.length === 0) return false;
        const matches = words.filter(w => searchText.includes(w));
        return matches.length >= 1;
      });
      const peakSkillRank = Math.max(...Object.values(character.definition.skills), 0);
      const usedSkillIsTop = resolution.skill && peakSkillRank >= 3 &&
        Object.entries(character.definition.skills).some(([k, v]) =>
          k.toLowerCase() === resolution.skill!.toLowerCase() && v >= peakSkillRank);
      const skillMasteryInvoke = usedSkillIsTop && (resolution.difficulty ?? 0) >= 3;

      if (invoked || hasInvokeIntent || skillMasteryInvoke) {
        const newFp = character.state.fatePoints - 1;
        resolution.stateChanges.push({ characterId, field: 'fatePoints' as const, action: 'set' as const, value: newFp });
        const reason = invoked ? 'aspect keyword match' : hasInvokeIntent ? 'invoke-intent phrase' : `skill mastery (${resolution.skill} +${peakSkillRank} vs diff ${resolution.difficulty})`;
        console.log(`[game-loop] Aspect invocation (${reason}) in "${decision.chosenAction.slice(0, 60)}" — ${character.definition.name} spends 1 FP (${character.state.fatePoints} → ${newFp})`);
      }
    }

    const fpAlreadySpentThisTurn = resolution.stateChanges.some(c => c.field === 'fatePoints' && c.action === 'set' && typeof c.value === 'number' && c.value < character.state.fatePoints);
    if (campaign.system_id === 'fate-core' && character.state.fatePoints >= 2 && !fpSpentByDm && !fpAlreadySpentThisTurn) {
      if (resolution.outcome === 'tie' || resolution.outcome === 'success-with-cost') {
        const currentFp = character.state.fatePoints;
        const newFp = currentFp - 1;
        resolution.stateChanges.push({ characterId, field: 'fatePoints' as const, action: 'set' as const, value: newFp });
        const upgradedOutcome = resolution.outcome === 'tie' ? 'success' : 'success';
        const bestAspect = character.definition.highConcept;
        console.log(`[game-loop] Auto-invoke: ${character.definition.name} spends 1 FP (${currentFp} → ${newFp}) on "${bestAspect}" — ${resolution.outcome} → ${upgradedOutcome}`);
        resolution.outcome = upgradedOutcome;
        const invokeFirst = getFirstName(character.definition.name);
        const invokeLine = this.lines.pick('invoke', invokeLines(invokeFirst, bestAspect), this.recentStoryText(), { whenSpent: 'skip' });
        if (invokeLine) {
          resolution.narration = appendBeat(resolution.narration, invokeLine);
          stockBeats.push(invokeLine);
        }
        this.addTranscript('system', `[${character.definition.name} invokes "${bestAspect}" for +2 — outcome upgraded to ${upgradedOutcome}! (${newFp} FP remaining)]`);
      }
    }

    const preResolutionStress = character.state.stress;
    const preConsequences = [...character.state.consequences];
    const preInventory = [...(character.state.inventory ?? [])];
    const affectedCharIds = new Set<string>();
    // An item is gained only when the ruling shows it changing hands. Live,
    // Liz said "It is my property." of Lady Vex's Brass Ruler, the ruling
    // added it to her inventory, and Vex went on tapping it. A remove paired
    // with an add in the same ruling is a move (live WXKC2C: the pen toss's
    // add was dropped and the pen vanished), and one from a stack is a single
    // (see reconcileItemChanges).
    const partyBefore = Array.from(this.characters.values()).map(c => ({ id: c.id, name: c.definition.name, inventory: [...(c.state.inventory ?? [])] }));
    const goneBefore = this.goneForGood();
    const inventoriesBefore = this.inventorySnapshot();
    // The ruling's itemMoves are the record (see item-moves.ts). When it sent
    // any, its inventory stateChanges — the older way of saying the same —
    // are set aside so nothing moves twice; with none, those stateChanges
    // are reconciled as before.
    let moved: { changed: Set<string>; applied: AppliedMove[] } | undefined;
    if (resolution.itemMoves && resolution.itemMoves.length > 0) {
      const legacy = resolution.stateChanges.filter(c => c.field === 'inventory');
      if (legacy.length > 0) console.log(`[items] the ruling sent itemMoves; its ${legacy.length} inventory stateChange(s) are set aside`);
      resolution.stateChanges = resolution.stateChanges.filter(c => c.field !== 'inventory');
      moved = this.applyItemMoves(resolution.itemMoves, resolution.narration, characterId);
      for (const cid of moved.changed) affectedCharIds.add(cid);
    }
    const released = [
      ...resolution.stateChanges.filter(c => c.field === 'inventory' && c.action === 'remove' && typeof c.value === 'string' && c.characterId && this.characters.has(c.characterId))
        .map(c => ({ from: this.characters.get(c.characterId!)!.definition.name, item: c.value as string })),
      ...releasedInAction(decision.chosenAction, preInventory).map(item => ({ from: character.definition.name, item })),
    ];
    const reconciled = reconcileItemChanges(resolution.stateChanges, partyBefore, {
      actorId: characterId,
      action: decision.chosenAction,
      narration: resolution.narration,
      // The hand-off may have been narrated a beat earlier: live, the
      // Postman slipped the envelope into Biz's hand in LIZ's ruling.
      shown: (item, receiverId) => narratesItemTransferRecently(resolution.narration, this.recentDmBeats(4), item, this.characters.get(receiverId)?.definition.name ?? '', { acting: receiverId === characterId, released: released.map(r => r.item) }),
    });
    for (const note of reconciled.notes) (note.startsWith('dropped') ? console.warn(`[game-loop] ${note}`) : console.log(note));
    resolution.stateChanges = reconciled.changes;
    for (const change of resolution.stateChanges) {
      if (change.characterId && change.field && change.action) {
        this.applyStateChange(change.characterId, change.field, change.action, change.value);
        affectedCharIds.add(change.characterId);
      }
    }
    // An item handed to a companion leaves the hands it came from, even when
    // the ruling only added it to the receiver (live: Biz pressed the Orange
    // Key into Liz's palm; Liz gained it and Biz would have kept it too). The
    // giver is the acting character, or a member the ruling names.
    for (const change of resolution.stateChanges) {
      if (change.field !== 'inventory' || change.action !== 'add' || typeof change.value !== 'string' || !change.characterId) continue;
      for (const other of this.characters.values()) {
        const heldAs = (other.state.inventory ?? []).find(i => sameItem(i, change.value as string));
        if (other.id === change.characterId || !heldAs) continue;
        // One bottle cap handed over leaves the giver's Bottle caps.
        if (reconciled.keep.some(k => k.holderId === other.id && sameItem(k.item, heldAs)) || (isStack(heldAs) && !isStack(change.value as string))) continue;
        const named = new RegExp(`\\b${getFirstName(other.definition.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(resolution.narration);
        if (other.id !== characterId && !named) continue;
        other.state.inventory = (other.state.inventory ?? []).filter(i => !sameItem(i, change.value as string));
        affectedCharIds.add(other.id);
        console.log(`[items] "${change.value}" passed from ${other.definition.name} to ${this.characters.get(change.characterId)?.definition.name ?? 'a companion'}`);
      }
    }

    const narrationLower = resolution.narration.toLowerCase();
    const firstName = getFirstName(character.definition.name);
    const newConsequences = character.state.consequences.filter(c => !preConsequences.includes(c) && c !== TAKEN_OUT);
    for (const cons of newConsequences) {
      if (!narrationLower.includes(cons.toLowerCase().split(/\s+/)[0]!)) {
        resolution.narration += ` ${firstName} winces — ${cons.toLowerCase()}.`;
        console.log(`[game-loop] Added un-narrated consequence: "${cons}"`);
      }
    }
    // A count going up ("Bottle cap" → "Bottle caps ×2") is not a new thing to narrate.
    const gainedItems = (character.state.inventory ?? []).filter(i => !preInventory.some(p => sameItem(p, i)));
    for (const item of gainedItems) {
      if (!narrationLower.includes(item.toLowerCase().split(/\s+/)[0]!)) {
        resolution.narration += ` ${firstName} pockets the ${item.toLowerCase()}.`;
        console.log(`[game-loop] Added un-narrated item gain: "${item}"`);
      }
    }
    const lostItems = preInventory.filter(i => !(character.state.inventory ?? []).some(n => sameItem(n, i)));
    for (const item of lostItems) {
      if (!narrationLower.includes(item.toLowerCase().split(/\s+/)[0]!)) {
        resolution.narration += ` The ${item.toLowerCase()} is gone.`;
        console.log(`[game-loop] Added un-narrated item loss: "${item}"`);
      }
    }

    // Items the ruling itself moved or destroyed, whatever stateChanges said:
    // "Biz tucks the key into their treasure pocket", "…tearing completely,
    // leaving only a damp, useless smear".
    // What the player declared taking is a claim until prose shows it held
    // (live: "Scoop up the Fading Form and tuck it into my tote bag", then
    // "The Fading Form in her grip shudders").
    if (resolution.outcome !== 'failure') {
      const holds = (item: string) => Array.from(this.characters.values()).some(c => (c.state.inventory ?? []).some(i => sameItem(i, item)));
      const claims = declaredTakes(decision.chosenAction, this.worldBible.getItemNames(this.campaignId)).filter(item => !holds(item) && !goneBefore.some(g => sameItem(g, item)));
      if (claims.length > 0) {
        const kept = (this.itemClaims.get(characterId) ?? []).filter(c => !claims.some(n => sameItem(n, c.item)));
        this.itemClaims.set(characterId, [...kept, ...claims.map(item => ({ item, beats: 6 }))]);
      }
    }
    for (const cid of this.trackNarratedItems(resolution.narration, characterId, released, { moves: resolution.itemMoves ? moved?.applied ?? [] : undefined, goneBefore, removedFrom: this.removedSince(inventoriesBefore) })) affectedCharIds.add(cid);
    for (const item of partyBefore.flatMap(p => p.inventory)) this.noteItemLeft(item);

    for (const cid of affectedCharIds) {
      const c = this.characters.get(cid);
      if (c && c.state.stress >= 3 && c.state.consequences.length >= 2) {
        const takenOutMsg = takenOutLine(c.definition.name, this.ownPronouns(c));
        this.addTranscript('system', takenOutMsg);
        this.broadcastFn({ type: 'narration', text: takenOutMsg, sceneNumber: this.state.currentScene });
        c.state.stress = 1;
        if (!isTakenOut(c.state)) c.state.consequences.push(TAKEN_OUT);
      }
    }
    // …and when the DM's prose says someone is taken out, so do the mechanics.
    this.applyDeclaredTakenOut(resolution.narration);
    for (const c of this.characters.values()) if (isTakenOut(c.state)) affectedCharIds.add(c.id);

    // A companion who is down gets back up when this character helps them
    // and it does not fail outright.
    if (resolution.outcome !== 'failure') {
      const aidText = `${decision.chosenAction} ${decision.spokenWords ?? ''}`;
      for (const other of this.characters.values()) {
        if (other.id === characterId || !isTakenOut(other.state) || !downBeforeTurn.has(other.id)) continue;
        const namesForThem = [getFirstName(other.definition.name), other.definition.name, ...this.addressTermsOf(characterId).filter(t => t.name === other.definition.name && !t.derived).map(t => t.address)];
        if (aidsCharacter(aidText, namesForThem)) {
          this.recoverFromTakenOut(other, `${getFirstName(character.definition.name)} helps ${getFirstName(other.definition.name)} up`);
        }
      }
    }

    const lastCompelTurn = (character as any)._lastCompelTurn ?? -Infinity;
    if (this.state.currentTurn - lastCompelTurn >= 3) {
      let shouldCompel = false;
      let proactive = false;
      if (resolution.outcome === 'failure') {
        shouldCompel = true;
      } else if (resolution.outcome === 'success-with-cost') {
        shouldCompel = true;
      } else if (resolution.outcome === 'tie' && character.state.fatePoints <= 1) {
        shouldCompel = true;
      } else if (character.state.fatePoints === 0 && this.state.currentTurn - lastCompelTurn >= 4) {
        shouldCompel = true;
        proactive = true;
        console.log(`[game-loop] Proactive compel: ${character.definition.name} at 0 FP for ${this.state.currentTurn - lastCompelTurn} turns — GM keeps the economy flowing`);
      }
      // A compel is the trouble happening (round 16, NUMMRL: "Wanders off
      // after anything shiny… the words could be Biz's motto" on the turn Biz
      // ignored the shiny glint). Shown in what they did or said or in the
      // ruling: the compel and its line. Not shown: no compel — except the
      // economy's proactive point at 0 FP, which comes with no line that
      // claims the trouble happened.
      const shown = shouldCompel && troubleShown(character.definition.trouble,
        [decision.chosenAction, decision.spokenWords, withoutStockBeats(resolution.narration, stockBeats)],
        Array.from(this.characters.values()).map(c => c.definition.name));
      if (shouldCompel && !shown && !proactive) {
        console.log(`[game-loop] Compel skipped: "${character.definition.trouble}" did not show in ${character.definition.name}'s turn`);
      } else if (shouldCompel) {
        character.state.fatePoints = Math.min(character.state.fatePoints + 1, 5);
        (character as any)._lastCompelTurn = this.state.currentTurn;
        if (shown) {
          console.log(`[game-loop] Compel triggered: "${character.definition.trouble}" on ${resolution.outcome} — ${character.definition.name} now at ${character.state.fatePoints} FP`);
          this.addTranscript('system', `[Compel: "${character.definition.trouble}" — ${character.definition.name} earns a fate point (${character.state.fatePoints} FP)]`);
          const compelFirst = getFirstName(character.definition.name);
          const compelTrouble = character.definition.trouble;
          // Round 18 (39PF4D): the child at a gentle table hears a warm line —
          // never "How many times now? "Wanders off…", again", never their
          // trouble quoted back at them.
          // Round 20: warm for the child from storybook down, for everyone at gentle.
          const compels = this.policy().compels;
          const gentleChild = compels !== 'standard' && this.isChild(character);
          // Round 19 (KAZQX3): the grown-up at a gentle table too — never
          // `Guess who is back? "Worries about Biz too much". Liz pays for it
          // now and collects later.` (the sheet quoted, the economy said aloud).
          const gentleAdult = compels === 'gentle' && !gentleChild;
          const compelLine = gentleChild
            ? this.lines.pick('compel-gentle', gentleCompelLines(compelFirst), this.recentStoryText(), { whenSpent: 'skip' })
            : gentleAdult
            ? this.lines.pick('compel-gentle-adult', gentleAdultCompelLines(compelFirst), this.recentStoryText(), { whenSpent: 'skip' })
            : this.lines.pick('compel', compelLines(compelFirst, compelTrouble), this.recentStoryText(), { whenSpent: 'skip' });
          if (compelLine) {
            resolution.narration += `\n\n${compelLine}`;
            stockBeats.push(compelLine);
          }
        } else {
          console.log(`[game-loop] Fate point for the economy: ${character.definition.name} now at ${character.state.fatePoints} FP — "${character.definition.trouble}" did not show, so no compel line`);
          this.addTranscript('system', `[${character.definition.name} earns a fate point (${character.state.fatePoints} FP)]`);
        }
        affectedCharIds.add(characterId);
      }
    }

    if (whisper && decision.whisperedInfluence !== 'ignored') {
      const preTrust = character.state.whisperTrust;
      let outcomeDelta = 0;
      if (resolution.outcome === 'failure') {
        outcomeDelta = -0.06;
      } else if (resolution.outcome === 'success-with-cost') {
        outcomeDelta = -0.03;
      }
      const gainedStress = character.state.stress > preResolutionStress;
      if (gainedStress && outcomeDelta === 0) {
        outcomeDelta = -0.02;
      }
      if (outcomeDelta !== 0) {
        if (preTrust < 0.25 && outcomeDelta < 0) {
          outcomeDelta *= 0.5;
        }
        character.state.whisperTrust = Math.max(0.10, Math.min(0.95, preTrust + outcomeDelta));
        console.log(`[game-loop] Post-resolution trust: ${character.definition.name} ${resolution.outcome}${gainedStress ? '+stress' : ''} after following whisper — trust ${preTrust.toFixed(2)} → ${character.state.whisperTrust.toFixed(2)} (${outcomeDelta > 0 ? '+' : ''}${outcomeDelta.toFixed(2)})`);
      }
    }

    // The opening that restates the action goes — a quotation in it whole
    // (round 18, 39PF4D: the ruling opened mid-quote).
    resolution.narration = withoutEchoedAction(resolution.narration, decision.chosenAction);

    // A ruling is about its actor even where it never names them ("The ink's glow dims before her eyes…").
    const checkedResolution = await this.checkedProse(resolution.narration, character.definition.name);
    if (checkedResolution === null) return;
    resolution.narration = checkedResolution;
    // A sentence the DM already said is not said again (live: the scene
    // opening's NPC line and its mist, word for word in the next ruling).
    // A ruling that repeats an earlier beat whole (see runScene) is not read
    // twice: its mechanics stand, told in one plain line.
    const freshRuling = withoutRepeatedSentences(resolution.narration, this.recentDmBeats());
    if (freshRuling) resolution.narration = freshRuling;
    else if (resolution.narration.trim()) resolution.narration = this.plainOutcome(character, resolution.outcome);
    if (repeatsRecentBeat(resolution.narration, this.recentDmBeats())) {
      console.warn(`[game-loop] ruling repeats an earlier DM beat; replaced with a plain outcome line: "${resolution.narration.slice(0, 80)}"`);
      resolution.narration = this.plainOutcome(character, resolution.outcome);
    }
    this.addTranscript('dm', resolution.narration);
    this.recentRulings = [...this.recentRulings, `${getFirstName(character.definition.name)} tried: ${decision.chosenAction}\nWhat happened: ${resolution.narration}`].slice(-4);
    if (!(await this.pace())) return;
    this.broadcastFn({ type: 'resolution', text: resolution.narration });

    affectedCharIds.add(characterId);
    for (const cid of affectedCharIds) {
      const c = this.characters.get(cid);
      if (c) {
        this.sendStateUpdate(cid, c.state);
        this.db.prepare("UPDATE characters SET state = ?, updated_at = datetime('now') WHERE id = ?")
          .run(JSON.stringify(c.state), cid);
      }
    }

    // What memory reads: the ruling as the table read it, without the stock beats.
    const rulingForMemory = this.memoryText(resolution.narration, stockBeats);
    this.memoryStore.extractAndStore(
      characterId, this.campaignId, character.definition.name,
      decision.chosenAction, rulingForMemory, whisper,
      this.state.currentScene, this.state.currentTurn,
      { pronounNote: this.castPronouns(), rolesNote: partyRolesLine(this.pronounMembers()), repair: this.memoryRepair },
    ).then(stored => {
      if (stored.length > 0) console.log(`[memory] ${character.definition.name}: stored ${stored.length} memories (${stored.map(m => m.type).join(', ')})`);
    }).catch(e => console.error('[memory] extraction failed:', e));

    for (const [observerId, observer] of this.characters) {
      if (observerId === characterId) continue;
      this.memoryStore.storeObservation(
        observerId, this.campaignId, observer.definition.name,
        character.definition.name, decision.chosenAction, rulingForMemory,
        this.state.currentScene, this.state.currentTurn,
        // What the actor calls this observer ("Mom" for Liz): "my hand" in Liz's own memory.
        this.addressTermsOf(characterId).filter(t => this.namesMatch(t.name, observer.definition.name)).map(t => t.address),
        { pronounNote: this.castPronouns(), rolesNote: partyRolesLine(this.pronounMembers()), repair: this.memoryRepair },
      ).catch(e => console.error(`[memory] observer extraction failed for ${observer.definition.name}:`, e));
    }

    this.state.sceneTurnCount = this.sceneTurnCount;
    // The stock lines said this game, so a resumed game does not say them again (template-lines.ts).
    this.state.stockLines = this.lines.snapshot();
    // Round 20: the host's rating rides in every checkpoint.
    const chosen = this.tableRating().explicit ? this.rating() : undefined;
    if (chosen) this.state.contentRating = chosen; else delete this.state.contentRating;
    saveCheckpoint(this.db, this.campaignId, this.state.currentScene, this.state.currentTurn, this.state, this.transcript);

    if ((this.state.currentTurn ?? 0) % 4 === 0) {
      const recentForExtraction = this.transcript.slice(-8);
      this.extractor.extractFacts(recentForExtraction, this.state.currentScene)
        .then(facts => {
          const total = facts.newLocations.length + facts.newEntities.length + facts.newItems.length + facts.newEvents.length + facts.newRelationships.length;
          if (total > 0) {
            this.worldBible.applyDiff(this.campaignId, this.worldFacts(facts, recentForExtraction.map(m => m.content).join('\n')), { markKnown: true, sceneNumber: this.state.currentScene, locationId: this.state.currentLocationId ?? undefined });
            console.log(`[game-loop] Periodic extraction (turn ${this.state.currentTurn}): ${total} facts (${facts.newEvents.length} events, ${facts.newRelationships.length} rels, ${facts.newEntities.length} entities)`);
          }
        })
        .catch(e => console.error('[game-loop] Periodic extraction failed:', (e as Error).message?.slice(0, 100)));
    }

    await this.maybeCompactTranscript();
  }

  private async maybeCompactTranscript(): Promise<void> {
    const partySize = this.characters.size || 1;
    const compactionThreshold = BASE_COMPACTION_THRESHOLD + (partySize - 1) * 12;
    const compactionKeepRecent = BASE_COMPACTION_KEEP_RECENT + (partySize - 1) * 4;
    if (this.transcript.length < compactionThreshold) return;

    console.log(`[game-loop] Transcript compaction triggered at ${this.transcript.length} messages (threshold: ${compactionThreshold}, party: ${partySize})`);
    const extractCount = this.transcript.length - compactionKeepRecent;
    const toExtract = this.transcript.slice(0, extractCount);
    const toKeep = this.transcript.slice(extractCount);

    try {
      const facts = await this.extractor.extractFacts(toExtract, this.state.currentScene);
      this.worldBible.applyDiff(this.campaignId, this.worldFacts(facts, toExtract.map(m => m.content).join('\n')), { markKnown: true, sceneNumber: this.state.currentScene, locationId: this.state.currentLocationId ?? undefined });
    } catch (e) {
      console.error('Mid-scene fact extraction failed:', e);
    }
    // Paused or stopped mid-compaction: leave the transcript whole. The
    // threshold still holds, so the next completed turn compacts it.
    if (this.stopped || this.pauseReason) return;

    const charNames = Array.from(this.characters.values()).map(c => c.definition.name);
    // The recap replaces these lines in every character's view, so it is
    // written from the story alone: no whisper text, no DM-only world facts.
    const worldState = this.worldBible.getPlayerKnowledge(this.campaignId, this.state.currentLocationId ?? undefined);
    let summary: string;
    try {
      summary = await this.dm.summarizeScene(storyLines(toExtract), charNames, worldState, this.castPronouns());
    } catch (e) {
      if (this.stopped || this.pauseReason) return;
      console.error('[game-loop] Compaction summary failed, using last DM narration as recap:', e);
      const lastDm = toExtract.filter(m => m.role === 'dm').slice(-1)[0]?.content;
      summary = lastDm ?? 'The adventure continues...';
    }
    if (this.stopped || this.pauseReason) return;

    // A recap is story: no fate points or aspects (round 18, 39PF4D).
    summary = withoutMechanics(summary) || summary;
    try {
      summary = await this.consistentProse(summary);
    } catch {
      return; // paused or stopped mid-check: the next completed turn compacts
    }
    if (this.stopped || this.pauseReason) return;
    this.transcript = [
      { role: 'system' as const, content: `[Session recap] ${summary}`, timestamp: new Date().toISOString() },
      ...toKeep,
    ];
    console.log(`[game-loop] Compaction complete: ${extractCount} messages → 1 summary + ${toKeep.length} kept = ${this.transcript.length} total`);
  }

  private async endScene(): Promise<void> {
    const charNames = Array.from(this.characters.values()).map(c => c.definition.name);
    // Becomes the next scene's "[Previous scene]" line that every character
    // reads — so, like compaction, story only: no whispers, no DM secrets.
    const worldState = this.worldBible.getPlayerKnowledge(this.campaignId, this.state.currentLocationId ?? undefined);
    const rawSummary = await this.haltable(() => this.dm.summarizeScene(storyLines(this.transcript), charNames, worldState, this.castPronouns()), (e) => {
      console.error('[game-loop] Scene summary failed:', e);
      return 'The scene draws to a close.';
    });
    if (rawSummary === null) return;
    // Guarded once here, so the broadcast, the stored scene and the next
    // scene's "[Previous scene]" line all carry the same repaired text.
    // Round 18 (39PF4D): "…earning a fate point and Mabel's approval" — a
    // summary every seat reads, and the next scene's "[Previous scene]", is story only.
    const summary = await this.checkedProse(withoutMechanics(rawSummary) || rawSummary);
    if (summary === null) return;
    if (!(await this.pace())) return;
    // The summary is public; each character's whisper record (how often they
    // heeded the voice, how trust moved) is their owner's alone — the same
    // owner-only rule as the status line and the thoughts. Broadcasting the
    // stats showed every seat every character's trust delta.
    this.broadcastFn({ type: 'scene-end', summary, sceneNumber: this.state.currentScene });
    for (const [characterId, s] of this.sceneWhisperStats) {
      this.sendToOwner(characterId, {
        type: 'scene-stats',
        sceneNumber: this.state.currentScene,
        whisperStats: [{
          name: s.name,
          followed: s.followed,
          partial: s.partial,
          ignored: s.ignored,
          trustDelta: Math.round((s.trustEnd - s.trustStart) * 100) / 100,
        }],
      });
    }

    this.db.prepare('INSERT INTO scenes (id, campaign_id, scene_number, transcript, summary) VALUES (?, ?, ?, ?, ?)')
      .run(randomBytes(16).toString('hex'), this.campaignId, this.state.currentScene, JSON.stringify(this.transcript), summary);

    try {
      const facts = await this.extractor.extractFacts(this.transcript, this.state.currentScene);
      console.log('[game-loop] Fact extraction succeeded:', JSON.stringify({
        locations: facts.newLocations.length,
        entities: facts.newEntities.length,
        items: facts.newItems.length,
        events: facts.newEvents.length,
        relationships: facts.newRelationships.length,
      }));
      this.worldBible.applyDiff(this.campaignId, this.worldFacts(facts, this.transcript.map(m => m.content).join('\n')), { markKnown: true, sceneNumber: this.state.currentScene, locationId: this.state.currentLocationId ?? undefined });
    } catch (e: any) {
      console.error('[game-loop] Fact extraction failed:', e.message?.slice(0, 200));
    }
    // Ended mid-extraction: the scene-end above already went out, but the
    // table is closing — no recovery beats after the epilogue.
    if (this.stopped) return;

    for (const charId of this.characters.keys()) {
      this.memoryStore.decayMemories(charId);
    }

    for (const [charId, char] of this.characters) {
      const oldStress = char.state.stress;
      char.state.stress = 0;

      // Taken out lasts until the next scene; see recoverAtSceneBreak.
      const { kept, recovered: recoverable } = recoverAtSceneBreak(char.state.consequences);
      char.state.consequences = kept;

      if (oldStress > 0 || recoverable.length > 0) {
        const parts: string[] = [];
        if (oldStress > 0) parts.push('stress clears');
        if (recoverable.length > 0) parts.push(`recovers from: ${recoverable.join(', ')}`);
        console.log(`[game-loop] Scene recovery: ${char.definition.name} — ${parts.join(', ')}`);
        this.broadcastFn({ type: 'narration', text: `[${char.definition.name} takes a moment to recover — ${parts.join(', ')}]`, sceneNumber: this.state.currentScene });
        this.sendStateUpdate(charId, char.state);
        this.db.prepare("UPDATE characters SET state = ?, updated_at = datetime('now') WHERE id = ?")
          .run(JSON.stringify(char.state), charId);
      }
    }

    this.transcript = [
      { role: 'system' as const, content: `[Previous scene] ${summary}`, timestamp: new Date().toISOString() },
    ];
    this.sceneTurnCount = 0;
    this.locationTurnCount = 0;
    this.lastLocationName = '';
    this.sceneWhisperStats.clear();
    this.state.currentScene++;
    clearCampaignImageCache(this.campaignId);
  }

  private async generateEpilogue(): Promise<void> {
    // stop() has already aborted the loop's signal by the time End Game gets
    // here; the epilogue is the one set of calls that must still go out.
    return runWithLlmSignal(null, () => this.writeEpilogue());
  }

  private async writeEpilogue(): Promise<void> {
    const campaign = this.db.prepare('SELECT * FROM campaigns WHERE id = ?').get(this.campaignId) as any;
    const scenes = this.db.prepare(
      'SELECT scene_number, summary FROM scenes WHERE campaign_id = ? ORDER BY scene_number ASC'
    ).all(this.campaignId) as Array<{ scene_number: number; summary: string }>;
    // Scenes are only stored when endScene closes them, so a scene End Game
    // interrupted is played-but-unstored: count it, and give the DM its
    // story, whenever any turn happened in it.
    const inProgress = this.sceneTurnCount > 0 && !scenes.some(s => s.scene_number === this.state.currentScene);
    const scenesPlayed = scenes.length + (inProgress ? 1 : 0);
    const currentScene = inProgress ? this.currentSceneStory(8000) : '';

    const charLines = Array.from(this.characters.values()).map(c => {
      // The epilogue is read by the whole table: no whisper memories and no
      // trust in "the voice" go into it (live, a reflection said "the voice
      // that told me to stay next to Mom" aloud).
      const memories = this.memoryStore.recall(c.id, 6).filter(m => m.type !== 'whisper').slice(0, 3);
      const memText = memories.map(m => m.content).join('. ');
      const carrying = c.state.inventory?.length ? `carrying ${c.state.inventory.join(', ')}` : 'carrying nothing';
      return `${c.definition.name} (${c.definition.highConcept}): ${currentCondition(c.state)}, ${carrying}, stress ${c.state.stress}/3, ${c.state.fatePoints} FP. Key memories: ${memText || 'none'}`;
    }).join('\n');

    const relationships = this.worldBible.getRelationships(this.campaignId);
    const relBlock = relationships.length > 0
      ? `\nKey relationships: ${relationships.slice(0, 6).map(r => `${r.entityAName} ${r.type} ${r.entityBName}`).join('; ')}`
      : '';

    const sceneSummaries = scenes.map(s => `Scene ${s.scene_number}: ${s.summary}`).join('\n\n');
    // DM-level world context stays (names, tone, what was still open), but it
    // is labelled as background: the events come from the record above it.
    const worldState = this.worldBible.getCompactSummary(this.campaignId);
    const lastRulings = this.lastRulingsBlock(currentScene);
    const record = [
      `Finished scenes:\n${sceneSummaries || '(none — the session ended before any scene closed)'}`,
      currentScene ? `Scene ${this.state.currentScene}, unfinished when the session ended — what happened, in order:\n${currentScene}` : '',
      lastRulings,
      this.currentPlaceName() ? `Where the party is as the session ends: ${this.currentPlaceName()}` : '',
    ].filter(Boolean).join('\n\n');

    const facts = this.endingFacts();
    // Round 20: the rating's register and ending rule.
    const toneRule = ratingToneRule(this.rating(), this.partyForDm(), { gentlePeril: this.gentlePeril(), ending: true });

    const presetVoices: Record<string, string> = {
      professor: 'You are an academic storyteller. End with a teaching moment — what did the characters (and the players) learn? Reference a specific rule or mechanic that shaped the story. Warm, slightly pedantic, like a favorite teacher closing a lesson.',
      trickster: 'You are a mischievous narrator. End with an ironic twist or unanswered question — something that makes the players realize the story was never quite what they thought. Playful, knowing, with a wink.',
      chronicler: 'You are a poetic historian. End with sensory imagery and the weight of what was witnessed. Name specific places and people. Your epilogue should read like the closing passage of a chronicle — beautiful, precise, haunted by what might have been.',
    };
    const voiceHint = presetVoices[campaign?.dm_preset] ?? 'Write in the DM\'s voice — warm, reflective, slightly bittersweet.';

    let epilogueText = '';
    // Round 20: gentle wants a warm, settled close; storybook a hopeful last
    // note (a thread may stay open); adventure and mature, whatever the story earned.
    const endingPolicy = this.policy();
    const gentle = endingPolicy.endings === 'warm-closed';
    const hopeful = endingPolicy.endings === 'warm';
    // Everyone's pronouns, and "never son, boy…" for a they/them kid (round 13).
    const cast = this.castPronouns();
    try {
      const baseMessages = [
          { role: 'system', content: `You write brief TTRPG session epilogues. Plain text only, no JSON, no asterisks. ${voiceHint} 3-5 sentences. Describe only events that actually occurred in the session record you are given — never invent discoveries, losses, victories, escapes or resolutions it does not show. A character's CURRENT injuries are the ones listed under Characters; an injury the record mentions that is not listed there has healed — never describe it as still hurting. Credit every deed to whoever did it in the record — what an NPC did, opened or revealed is never a party member's doing. Call every character by their name; a word one character calls another ("Mom", a nickname) belongs only inside quoted speech. A thread left unresolved stays open: say so ("the question of who misfiled the form remains unanswered") rather than resolving it. Never mention the whispers, "the voice" or any voice the characters heard — each is private to one player. ${EPILOGUE_RECORD_RULE} ${ENDING_FACTS_RULE}${cast ? ` ${cast}` : ''}${toneRule ? ` ${toneRule}` : ''}` },
          { role: 'user', content: `Session complete: ${scenesPlayed} scene${scenesPlayed === 1 ? '' : 's'}, ${this.state.currentTurn} turns.\n\nSession record:\n${record}\n\nCharacters:\n${charLines}${relBlock}${this.endingItems()}${facts}\n\nWorld background (for names and tone only — not a record of what happened):\n${worldState}\n\nWrite a brief closing narration of this session. What did the characters actually do? What was left unresolved? End with one evocative image drawn from something that happened.${gentle ? ' This is a gentle table: end somewhere safe and hopeful. A thread still open is named before the end, never as the last words: the closing lines are warm and settled — the party together and safe, the day\'s trouble done enough to rest — never a question left hanging, a wait, or something still pulsing or unsettled.' : hopeful ? ' This is a storybook table: let the last note be hopeful. A thread may stay open for next time, and the ending may be bittersweet, but nobody ends in doom, despair, or lost or alone for good.' : ''}` },
        ];
      const write = (messages: Array<{ role: string; content: string }>) => callProse({
        messages,
        // Seen live at 248 characters, stopped mid-sentence ("...and the
        // distant toll of the great clock"): the reasoning model spent most
        // of 512 tokens thinking over the session record before writing.
        // 3-5 sentences is ~250 tokens; 3072 leaves ~2.5k for reasoning over
        // a record that can run to several thousand tokens, and callProse
        // retries a cut-off reply at double that, then trims to a sentence.
        maxTokens: 3072,
        // A summary of a record, not invention: lower than the play default
        // (0.7), where qwen added a dropped ruler and a rescue nobody made.
        temperature: EPILOGUE_TEMPERATURE,
      });
      // A gentle table: the epilogue passes the tone gate (tone-gate.ts),
      // whose judge requires a warm, resolved-enough close (live 7RAAQ7
      // ended "remains unanswered, and the beige ripples … continue their
      // slow, wet pulse"). bleakEnding stays as a deterministic flag on top
      // of the judge's (Z9JKG2: "stood frozen as the storm sealed the exit";
      // WXKC2C: "technically in Ms. Hark's queue"). A flagged ending is
      // written fresh once with the flagged phrases as feedback — never
      // rewritten — and the one kept is softened by publicEnding.
      let epilogue = await write(baseMessages);
      if (endingPolicy.gates('epilogue') && epilogue.trim()) {
        epilogue = await this.toneGated('epilogue', epilogue, t => t,
          feedback => write([baseMessages[0]!, { ...baseMessages[1]!, content: `${baseMessages[1]!.content}\n\n${feedback}` }]),
          gentle ? {
            extraFlags: t => (bleakEnding(t) ? [closingWords(t)] : []),
            // Round 15 (RZBU7G): both drafts flagged, and the kept one still
            // ended "…remains open for another day, but for now…". The
            // threads left hanging at the end go, or the warm close is added.
            soften: t => closeOpenEnding(t, Array.from(this.characters.values()).map(c => getFirstName(c.definition.name))),
          } : {});
      }
      // Public text: no whisper or voice, and at a gentle table an ending
      // that lands safe (see publicEnding).
      const text = withoutFloorBreaches(publicEnding((await this.consistentProse(epilogue.trim())).trim(), { soften: endingPolicy.soften, warmEnding: endingPolicy.endings !== 'open' }), { minors: this.minorNames() }, 'epilogue').text;
      if (text && text.length > 20) {
        epilogueText = text;
        this.broadcastFn({ type: 'narration', text, sceneNumber: this.state.currentScene, isEpilogue: true });
        console.log(`[game-loop] Epilogue generated (${text.length} chars)`);
      }
    } catch (e) {
      console.error('[game-loop] Epilogue generation failed:', e);
    }

    await this.generateCharacterClosingReflections(scenes, currentScene, facts, epilogueText);
  }

  /**
   * What each member holds at the end and what is gone, for the epilogue and
   * the closing reflections (live 7RAAQ7: "I will keep the granola bar in my
   * pocket for later" — the clerk had eaten it).
   */
  private endingItems(): string {
    return endingItemsBlock(Array.from(this.characters.values()).map(c => ({ name: c.definition.name, inventory: [...(c.state.inventory ?? [])] })), this.goneForGood());
  }

  /** The last few rulings, verbatim — unless the unfinished scene's story already carries them. */
  private lastRulingsBlock(currentScene: string): string {
    const missing = this.recentRulings.filter(r => {
      const ruling = r.split('\nWhat happened: ')[1] ?? r;
      return !currentScene.includes(ruling.slice(0, 80));
    });
    return missing.length > 0 ? `The last rulings, word for word (who did what):\n${missing.map(r => `- ${r.replace(/\n/g, ' — ')}`).join('\n')}` : '';
  }

  /** Where the party is as the story ends, by name. */
  private currentPlaceName(): string {
    if (this.lastLocationName) return this.lastLocationName;
    const id = this.state.currentLocationId;
    if (!id) return '';
    try {
      return (this.db.prepare('SELECT name FROM locations WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? '';
    } catch {
      return '';
    }
  }

  /**
   * Where the items are and where the party went, as the world bible last
   * recorded it — the facts the ending got wrong live ("now the Golden Seal
   * is ours" after it was handed over; an atrium put in the wrong building).
   */
  private endingFacts(): string {
    const { items, places, openThreads } = this.worldBible.getEndingFacts(this.campaignId);
    return [
      items.length > 0 ? `\n\nItems, latest known whereabouts:\n${items.map(i => `- ${i}`).join('\n')}` : '',
      places.length > 0 ? `\n\nPlaces the party went (what each one is):\n${places.map(p => `- ${p}`).join('\n')}` : '',
      openThreads.length > 0 ? `\n\nStill unresolved when the session ended (leave these open):\n${openThreads.map(t => `- ${t}`).join('\n')}` : '',
    ].join('');
  }

  /**
   * The unfinished scene as the table saw it: story lines only (no whisper
   * text, no whisper verdicts), dice left out, newest kept when it runs long.
   */
  private currentSceneStory(maxChars: number): string {
    const lines = storyLines(this.transcript).filter(m => m.role !== 'dice').map(m => `- ${m.content}`);
    let text = lines.join('\n');
    if (text.length > maxChars) text = `…${text.slice(text.length - maxChars)}`;
    return text;
  }

  private async generateCharacterClosingReflections(scenes: Array<{ scene_number: number; summary: string }>, currentScene: string, facts = '', epilogue = ''): Promise<void> {
    // The epilogue already says how things ended (and what stayed open); the
    // reflections must agree with it — live, Liz's claimed a hand-over the
    // epilogue itself said never happened.
    const ending = epilogue ? `\n\nHow the story ended (this is true — agree with it): ${epilogue}` : '';
    const finished = scenes.map(s => s.summary).join(' ').slice(0, 500);
    const sceneSummaries = [finished, currentScene.slice(-1000), this.lastRulingsBlock(currentScene.slice(-1000))].filter(Boolean).join('\n');
    // Live: "I'll keep moving toward the Grand Registry Hall" while already in it.
    const place = this.currentPlaceName();
    const where = place ? `\n\nWhere you are now: you are in ${place}. You are already there — never speak of heading toward it.` : '';
    for (const [charId, char] of this.characters) {
      const memories = this.memoryStore.recall(charId, 6);
      if (memories.length === 0) continue;
      const memText = memories.map(m => `- ${m.content}`).join('\n');
      const trustPct = Math.round(char.state.whisperTrust * 100);
      // Both lines are broadcast to the table, so the whisper is never named
      // to the model here (live, Biz's reflection said "the voice that told
      // me to stay next to Mom" aloud): only how the character feels about
      // their own choices.
      const trustArc = trustPct >= 70 ? 'You trusted your instincts, and they mostly served you well.'
        : trustPct >= 40 ? 'You second-guessed yourself often, and sometimes you were right to.'
        : 'You learned to rely on your own judgment above anything else.';
      const reflectionPolicy = this.policy();
      const toneRule = ratingToneRule(reflectionPolicy.rating, this.partyForDm(), { gentlePeril: this.gentlePeril(), ending: true });
      const cast = this.castPronouns();

      try {
        const reflectionMessages = [
            { role: 'system', content: `You are ${char.definition.name}, a ${char.definition.highConcept}. The adventure is over. Write a brief closing reflection — one spoken line (what you say aloud to your companions or to yourself) and one inner thought (what you carry with you). The THOUGHT is your own inner monologue, in the first person: in it, call each companion by name (or what you call them) — never "you" or "your" ("the key in Biz's pocket", not "the key in your pocket"). Plain text, no JSON, no asterisks. ${PLAIN_PROSE_STYLE} Both lines are shown to everyone at the table: never mention a whisper, "the voice" or any voice you heard. ${cast}${toneRule ? ` ${toneRule}` : ''} Format exactly:\nSPOKEN: "your words"\nTHOUGHT: your inner reflection` },
            { role: 'user', content: `Your journey is over. Here is what you remember:\n${memText}\n\nLooking back: ${trustArc}\n\nHow you are right now: ${currentCondition(char.state)}. Any injury you remember that is not listed here has healed.${where}\n\nWhat happened: ${sceneSummaries}${ending}\n\nWrite your final words and thought. Be specific — name a person, place, or moment that actually appears in what happened; do not invent outcomes. Your memories include plans and hopes, not only things that happened: only the record and the ending say what happened. One line each. ${ENDING_FACTS_RULE}${this.endingItems()}${facts}` },
          ];
        const write = (messages: Array<{ role: string; content: string }>) => callProse({
          messages,
          // Two short lines (~80 tokens), but reasoning comes out of the same
          // budget: 200 was enough to come back empty or cut off.
          maxTokens: 1536,
          temperature: 0.7,
        });
        let reflection = await write(reflectionMessages);
        // A gentle table: the reflection passes the tone gate like the
        // epilogue (live 7RAAQ7, Liz: "…is still open, and we face it
        // together." — only half hopeful). bleakEnding stays a deterministic
        // flag (WXKC2C: "even if we are stuck here until the violet puddle
        // dries"). A flagged one is written fresh once, with the phrases as
        // feedback; publicReflection softens whatever is kept.
        if (reflectionPolicy.gates('reflection') && reflection.trim()) {
          reflection = await this.toneGated('reflection', reflection, t => t,
            feedback => write([reflectionMessages[0]!, { ...reflectionMessages[1]!, content: `${reflectionMessages[1]!.content}\n\n${feedback} Same format.` }]),
            { extraFlags: reflectionPolicy.endings === 'warm-closed' ? (t => (bleakEnding(t) ? [closingWords(t)] : [])) : undefined, label: char.definition.name });
        }

        // The character's own words: what they call a companion ("Mom"), their
        // word for their kid, never the whisper (it is broadcast to the table),
        // gentle at a family table.
        const members = this.pronounMembers();
        const self = members.find(m => this.namesMatch(m.name, char.definition.name));
        const companions = Array.from(this.characters.values()).filter(c => c.id !== charId).map(c => ({ name: c.definition.name, inventory: [...(c.state.inventory ?? [])] }));
        const reflectOpts = { self, members, familyTable: reflectionPolicy.soften, warmEnding: reflectionPolicy.endings !== 'open', addressTerms: this.addressTermsOf(charId), companions };
        const reflected = publicReflection(reflection, reflectOpts);
        // Round 21: the floor's last word on what is shown, with the protected list as it stands.
        const floorCtx = { minors: this.minorNames() };
        const spoken = reflected.spoken ? withoutFloorBreaches(this.fixNpcPronouns(reflected.spoken, { speech: true }), floorCtx, `reflection (${char.definition.name})`).text || null : reflected.spoken;
        const thought = reflected.thought ? withoutFloorBreaches(this.fixNpcPronouns(reflected.thought, { speech: true }), floorCtx, `reflection (${char.definition.name})`).text || null : reflected.thought;

        if (spoken || thought) {
          this.broadcastFn({
            type: 'action-taken',
            characterId: charId,
            characterName: char.definition.name,
            action: thought ? `[Final reflection] ${thought}` : '[Reflects quietly]',
            spokenWords: spoken ?? null,
            whisperInfluence: 'none',
          });
          console.log(`[game-loop] ${char.definition.name} closing reflection generated`);
        }
      } catch (e) {
        console.error(`[game-loop] ${char.definition.name} closing reflection failed:`, e);
      }
    }
  }

  /**
   * What happens when a player presses Whisper. The server is authoritative
   * about WHOSE voice a whisper is: the target is derived from the sender's
   * own seat binding, never from whose window happens to be open (that
   * cross-wiring let any player steer any character and silently swallowed
   * out-of-window input). Outcomes:
   *  - delivered: the sender's character is deciding right now, this very
   *    instant — the open window's promise.
   *  - queued:    no open moment for this character, so the words wait in
   *    their inbox and are heard at that character's NEXT decision window.
   *  - rejected:  nowhere for the words to go (game over, no seat at a live
   *    character, inbox full) — with a client-visible reason, because
   *    dropping input without a trace is the bug this replaces.
   * The world author (DM seat) keeps a driver's reach: whisper into whoever
   * is deciding right now — the escape hatch every playtest harness and the
   * solo-driver table lean on. The DM never accumulates an inbox: with no
   * character of their own, out-of-window is simply the wrong moment.
   */
  handleWhisper(text: string, sender: { characterId: string | null; isOwner: boolean }): WhisperAck {
    const nameOf = (id: string | null) => (id ? this.characters.get(id)?.definition.name ?? null : null);
    if (this.stopped) {
      return { status: 'rejected', characterId: null, characterName: null, message: 'The game has ended — your whisper had nowhere to go.' };
    }
    let targetId = sender.characterId;
    if (!targetId && sender.isOwner) targetId = this.pendingWhisperCharacterId;
    if (!targetId) {
      return {
        status: 'rejected', characterId: null, characterName: null,
        message: sender.isOwner
          ? 'No one is deciding right now — there is no moment to whisper into.'
          : 'You are not the voice of anyone at this table.',
      };
    }
    const target = this.characters.get(targetId);
    if (!target) {
      return { status: 'rejected', characterId: targetId, characterName: null, message: 'That character is no longer at this table.' };
    }
    // Round 21 (FYXZTP): a whisper that calls someone a child ("the cabin boy, the ten-year-old") protects them.
    try { this.noteProtected(text, 'a whisper', { human: true }); } catch (e) { console.error('[floor] could not read the whisper for who it protects:', e); }
    if (this.pendingWhisperResolve && this.pendingWhisperCharacterId === targetId) {
      const resolve = this.pendingWhisperResolve;
      this.pendingWhisperResolve = null;
      this.pendingWhisperCharacterId = null;
      this.clearWhisperTimer();
      this.heardWhisper();
      resolve(text);
      return { status: 'delivered', characterId: targetId, characterName: target.definition.name, message: '' };
    }
    if (sender.isOwner && !sender.characterId) {
      return { status: 'rejected', characterId: targetId, characterName: target.definition.name, message: 'No one is deciding right now — there is no moment to whisper into.' };
    }
    const queue = this.whisperQueue.get(targetId) ?? [];
    if (queue.length >= GameLoop.WHISPER_QUEUE_LIMIT) {
      return {
        status: 'rejected', characterId: targetId, characterName: target.definition.name,
        message: whisperInboxMessage(target.definition.name, this.ownPronouns(target), 'full'),
      };
    }
    queue.push(text);
    this.whisperQueue.set(targetId, queue);
    this.heardWhisper();
    return {
      status: 'queued', characterId: targetId, characterName: target.definition.name,
      message: whisperInboxMessage(target.definition.name, this.ownPronouns(target), 'queued'),
    };
  }

  /**
   * A human spoke: the quiet-turn count starts over, and a table that paused
   * itself for quiet picks back up — the banner there says "whisper or resume
   * to continue". Any other pause (host, no-players, restart) stays put; the
   * whisper is held or queued for when the host resumes.
   */
  private heardWhisper(): void {
    this.quietTurns = 0;
    if (this.pauseReason === 'quiet') this.resume();
  }

  private waitForWhisper(characterId: string, timeoutMs: number): Promise<string | null> {
    return new Promise(resolve => {
      this.pendingWhisperResolve = resolve;
      this.pendingWhisperCharacterId = characterId;
      // A window opened while paused is held from the start (resume arms it).
      if (!this.pauseReason) this.armWhisperTimer(timeoutMs);
    });
  }

  /**
   * The open whisper window as a (re)joining tab should see it: the prompt,
   * with the time actually left on the server's countdown. Null when no
   * window is counting down (none open, or a pause is holding it — resume
   * re-broadcasts the prompt with a fresh countdown).
   */
  openWhisperWindow(): Extract<ServerMessage, { type: 'whisper-prompt' }> | null {
    if (!this.openWhisperPrompt || this.whisperDeadline === null) return null;
    return { ...this.openWhisperPrompt, remainingMs: Math.max(0, this.whisperDeadline - Date.now()) };
  }

  /** The owner-only half of the open whisper window, for a (re)joining owner's tab. Null whenever openWhisperWindow() is. */
  openWhisperWindowGuidance(): Extract<ServerMessage, { type: 'whisper-guidance' }> | null {
    return this.openWhisperWindow() ? this.openWhisperGuidance : null;
  }

  /** (Re)start the countdown on the open whisper window; it closes with no whisper when it runs out. */
  private armWhisperTimer(timeoutMs: number): void {
    const resolve = this.pendingWhisperResolve;
    if (!resolve) return;
    this.clearWhisperTimer();
    this.whisperDeadline = Date.now() + timeoutMs;
    this.pendingWhisperTimer = setTimeout(() => {
      this.pendingWhisperTimer = null;
      this.whisperDeadline = null;
      if (this.pendingWhisperResolve === resolve) {
        this.pendingWhisperResolve = null;
        this.pendingWhisperCharacterId = null;
        resolve(null);
      }
    }, timeoutMs);
  }

  private clearWhisperTimer(): void {
    this.whisperDeadline = null;
    if (this.pendingWhisperTimer) {
      clearTimeout(this.pendingWhisperTimer);
      this.pendingWhisperTimer = null;
    }
  }

  /**
   * Empty the saved-whisper inbox — for one character (revoked: their
   * next window will never open) or for everyone (stop/endGame: the table
   * is done deciding). Broadcasts whisper-dropped so the owning player sees
   * their saved words end unheard, instead of the MUL-73 silence wearing a
   * different costume.
   */
  private drainWhisperQueue(characterId?: string): void {
    const ids = characterId ? [characterId] : Array.from(this.whisperQueue.keys());
    for (const id of ids) {
      const queued = this.whisperQueue.get(id);
      if (!queued || queued.length === 0) {
        this.whisperQueue.delete(id);
        continue;
      }
      this.whisperQueue.delete(id);
      try {
        this.broadcastFn({ type: 'whisper-dropped', characterId: id, count: queued.length });
      } catch (e) {
        console.error('[game-loop] whisper-dropped broadcast failed:', e);
      }
    }
  }

  private applyStateChange(characterId: string, field: string, action: string, value: unknown): void {
    const char = this.characters.get(characterId);
    if (!char) return;
    const state = char.state as unknown as Record<string, unknown>;
    if (action === 'set') {
      if (Array.isArray(state[field]) && !Array.isArray(value)) {
        const arr = state[field] as unknown[];
        if (!(field === 'inventory' && typeof value === 'string' && arr.some(i => typeof i === 'string' && sameItem(i, value)))) arr.push(value);
      } else {
        state[field] = value;
      }
      if (field === 'stress' && typeof value === 'number') {
        state.stress = Math.max(0, Math.min(value, 3));
      }
      if (field === 'fatePoints' && typeof value === 'number') {
        state.fatePoints = Math.max(0, Math.min(value, 5));
      }
    } else if (action === 'add' && Array.isArray(state[field])) {
      // One of each item: "Orange Key" is already "The Orange Key".
      const arr = state[field] as unknown[];
      if (!(field === 'inventory' && typeof value === 'string' && arr.some(i => typeof i === 'string' && sameItem(i, value)))) arr.push(value);
    } else if (action === 'remove' && Array.isArray(state[field])) {
      const arr = state[field] as unknown[];
      // The DM may name it "Orange Key" when the inventory says "The Orange Key".
      const idx = field === 'inventory' && typeof value === 'string'
        ? arr.findIndex(i => typeof i === 'string' && sameItem(i, value))
        : arr.indexOf(value);
      // One of "Bottle caps ×2" leaves "Bottle cap".
      const left = idx >= 0 && field === 'inventory' && typeof value === 'string' && !isStack(value) && itemCount(arr[idx] as string) !== null ? lessOne(arr[idx] as string) : null;
      if (left) arr[idx] = left;
      else if (idx >= 0) arr.splice(idx, 1);
    }
    if (field === 'inventory' && typeof value === 'string') {
      if (action === 'remove') {
        this.worldBible.updateItemHolder(this.campaignId, value, null);
      } else {
        this.worldBible.updateItemHolder(this.campaignId, value, characterId);
      }
    }
  }

  private getSystemDefaultDice(systemId: string): string {
    switch (systemId) {
      case 'fate-core': return '4dF';
      case 'dnd-5e': return '1d20';
      default: return '4dF';
    }
  }

  private isDegenerateNarration(text: string): boolean {
    const stripped = text.replace(/[.\s]+/g, ' ').trim();
    if (stripped.length < 40) return true;
    if (/^the scene (continues|goes on|proceeds)/i.test(stripped)) return true;
    if (/^(nothing happens|time passes|the story moves)/i.test(stripped)) return true;
    return false;
  }

  private buildCharacterMood(character: { definition: CharacterDefinition; state: CharacterState; id: string }, memories: Array<{ content: string; type: string; emotionalValence: number }>): string {
    const name = getFirstName(character.definition.name);
    const parts: string[] = [];

    const recentMem = memories.slice(0, 3);
    const avgValence = recentMem.length > 0
      ? recentMem.reduce((sum, m) => sum + m.emotionalValence, 0) / recentMem.length
      : 0;
    if (avgValence < -0.3) parts.push('troubled by recent events');
    else if (avgValence > 0.3) parts.push('buoyed by recent success');

    if (character.state.stress >= 2) parts.push('under heavy stress');
    if (character.state.consequences.length > 0) parts.push(`carrying wounds: ${character.state.consequences[0]}`);
    if (character.state.fatePoints === 0) parts.push('out of fate points — vulnerable');

    const troublePull = recentMem.some(m => m.content.toLowerCase().includes(character.definition.trouble.toLowerCase().split(' ')[0]!));
    const full = this.characters.get(character.id);
    return characterStatusLine({
      name,
      pronouns: full ? this.ownPronouns(full) : character.definition.pronouns,
      trouble: character.definition.trouble,
      states: parts,
      troublePull,
    });
  }

  private getCompanionLastAction(excludeCharId: string): { name: string; action: string; spokenWords?: string } | null {
    for (const [id, c] of this.characters) {
      if (id === excludeCharId) continue;
      const prefix = `${c.definition.name}: `;
      const last = this.transcript.filter(m => m.role === 'character' && m.content.startsWith(prefix)).slice(-1)[0];
      if (last) {
        const action = last.content.slice(prefix.length);
        const quoteMatch = action.match(/— "(.+?)"/);
        return { name: getFirstName(c.definition.name), action, spokenWords: quoteMatch?.[1] };
      }
    }
    return null;
  }

  private buildWhisperSuggestions(character: { definition: CharacterDefinition; state: CharacterState }, actions: string[], narration: string, companionAction?: { name: string; action: string; spokenWords?: string } | null): string[] {
    const suggestions: string[] = [];

    if (actions.length >= 2) {
      // Whole words and clauses only, and names keep their capitals (see
      // whisper-suggestions.ts): chips were cut mid-word and lower-cased whole.
      const names = [
        ...Array.from(this.characters.values()).map(c => c.definition.name),
        ...this.knownNpcNames(),
      ];
      const shorten = (a: string) => shortenSuggestion(a);
      const lower = (a: string) => lowerFirst(a, names);
      const isBold = (a: string) => /\b(confront|charge|demand|fight|challenge|steal|break|threaten|accuse|attack|grab|rush)\b/i.test(a);
      const isCautious = (a: string) => /\b(observe|watch|wait|hide|sneak|listen|study|examine|scout|retreat)\b/i.test(a);
      const isSocial = (a: string) => /\b(talk|ask|persuade|approach|greet|question|negotiate|whisper to|speak|confide)\b/i.test(a);

      const boldIdx = actions.findIndex(a => isBold(a));
      const cautiousIdx = actions.findIndex(a => isCautious(a));
      const socialIdx = actions.findIndex(a => isSocial(a));

      if (boldIdx >= 0) {
        suggestions.push(endSentence(`Do it — ${lower(shorten(actions[boldIdx]!))}`));
      }
      if (cautiousIdx >= 0 && cautiousIdx !== boldIdx) {
        const careful = shorten(actions[cautiousIdx]!);
        suggestions.push(endSentence(`Be careful. ${careful.charAt(0).toUpperCase()}${careful.slice(1)}`));
      }
      if (socialIdx >= 0 && socialIdx !== boldIdx && socialIdx !== cautiousIdx) {
        suggestions.push(endSentence(`Talk first — ${lower(shorten(actions[socialIdx]!))}`));
      }
    }

    if (suggestions.length < 3) {
      const npcNames = this.extractNpcNamesFromNarration(narration);
      const firstNpc = npcNames[0];
      const narLower = narration.toLowerCase();
      const hasDanger = /\b(danger|threat|attack|wound|dark|scream|blood|hostile|ambush|trap|collapse)\b/.test(narLower);
      const itemMatch = narLower.match(/\b(key|map|note|letter|vial|scroll|ring|pendant|blade|lantern|coin|book|journal|dagger|pouch|flask|seal|badge|mask)\b/);

      if (firstNpc && suggestions.length < 3) {
        // The pronoun narration uses for them ("it" for Pip), or the name.
        const recent = [...this.transcript.filter(m => m.role === 'dm').slice(-6).map(m => m.content), narration].join('\n');
        const pron = npcPronounInNarration(firstNpc, recent, Array.from(this.characters.values()).map(c => c.definition.name));
        suggestions.push(character.state.whisperTrust >= 0.6 ? askWhatHidingChip(firstNpc, pron) : hearThemOutChip(firstNpc, pron));
      }
      if (hasDanger && suggestions.length < 3) {
        suggestions.push(character.state.whisperTrust >= 0.6
          ? "Fall back. Find cover before it's too late."
          : "You've survived worse. Trust your gut.");
      }
      if (itemMatch && suggestions.length < 3) {
        suggestions.push(`The ${itemMatch[0]} — grab it.`);
      }
      if (character.state.stress >= 2 && suggestions.length < 3) {
        suggestions.push("You're hurt. Don't be a hero — survive first.");
      }
    }

    if (companionAction && suggestions.length < 3) {
      if (companionAction.spokenWords) {
        suggestions.push(`${companionAction.name} just spoke to you — respond.`);
      } else if (/\b(protect|cover|help|defend|save|guard)\b/i.test(companionAction.action)) {
        suggestions.push(`${companionAction.name} has your back. Push forward.`);
      } else if (/\b(alone|split|separate|leave)\b/i.test(companionAction.action)) {
        suggestions.push(`Don't let ${companionAction.name} go alone.`);
      }
    }

    return suggestions.slice(0, 3);
  }

  /** The NPCs the party has met: named in a DM beat this game or an earlier scene's summary (npcsMet). */
  private metNpcNames(): string[] {
    try {
      const summaries = (this.db.prepare('SELECT summary FROM scenes WHERE campaign_id = ? AND summary IS NOT NULL').all(this.campaignId) as Array<{ summary: string }>).map(r => r.summary);
      const beats = this.transcript.filter(m => m.role === 'dm').map(m => m.content);
      return npcsMet(this.allNpcs().map(n => n.name), [...summaries, ...beats]);
    } catch (e) {
      console.error('[game-loop] could not work out which NPCs the party has met:', e);
      return [];
    }
  }

  private knownNpcNames(): string[] {
    try {
      return (this.db.prepare('SELECT name FROM entities WHERE campaign_id = ? AND type = ?').all(this.campaignId, 'npc') as Array<{ name: string }>)
        .map(r => r.name).filter(n => !this.isPartyName(n));
    } catch {
      return [];
    }
  }

  /**
   * A name that is really a party member: their name, or their high concept
   * recorded as an NPC by an older fact extraction ("Curious Kid With a
   * Sketchbook" — which a chip then called "Curious").
   */
  private isPartyName(name: string): boolean {
    const n = name.trim().toLowerCase().replace(/^(?:the|a|an)\s+/, '');
    return Array.from(this.characters.values()).some(c =>
      this.namesMatch(name, c.definition.name) || (!!c.definition.highConcept && c.definition.highConcept.trim().toLowerCase() === n))
      // "Wanders Off After Anything Shiny", Biz's trouble, recorded as an NPC.
      || isSheetPhraseName(name, this.allSheetPhrases());
  }

  private extractNpcNamesFromNarration(narration: string): string[] {
    const npcs = (this.db.prepare(
      'SELECT name FROM entities WHERE campaign_id = ? AND type = ? AND alive = 1'
    ).all(this.campaignId, 'npc') as Array<{ name: string }>).filter(n => !this.isPartyName(n.name));
    return npcs
      // The name as a word, as written ("Pell"), not any substring ("curious" in "a curious hush").
      .filter(n => new RegExp(`(?<![\\w'’-])${getFirstName(n.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w'’-])`).test(narration))
      .map(n => getFirstName(n.name));
  }

  private buildTrustHint(character: Character): string {
    return trustHintLine(character.state.whisperTrust, getFirstName(character.definition.name), this.ownPronouns(character));
  }

  private getCharacterSummaries(): string {
    const charIds = Array.from(this.characters.keys());
    return Array.from(this.characters.values())
      .map(c => {
        const d = c.definition;
        const s = c.state;
        const namePrefix = `${d.name}: `;
        const recentActions = this.transcript
          .filter(m => m.role === 'character' && m.characterId === c.id)
          .slice(-5)
          .map(m => m.content.replace(namePrefix, ''));
        const lastAction = recentActions.slice(-1)[0] ?? '';
        const recentMemories = this.memoryStore.recall(c.id, 2);
        const mood = recentMemories.length > 0
          ? recentMemories.map(m => m.content).join('; ')
          : '';
        const whisperAttitude = s.whisperTrust > 0.7
          ? 'trusts the voice'
          : s.whisperTrust > 0.4
          ? 'uncertain about the voice'
          : 'deeply distrusts the voice — create situations where GOOD advice would help them, forcing the player to earn back trust';

        const behaviorHints: string[] = [];
        if (recentActions.length >= 3) {
          const cautious = /\b(look|observe|wait|cautious|careful|hide|watch|listen|stay)\b/i;
          const social = /\b(talk|speak|ask|persuade|convince|argue|negotiate|confront|shout)\b/i;
          // A companion counts as engaged whether they are named or addressed
          // the way this character actually speaks to them ("Mom").
          const others = charIds.filter(id => id !== c.id).map(id => this.characters.get(id)!);
          const otherNames = [...new Set(others.flatMap(o => {
            const terms = [getFirstName(o.definition.name).toLowerCase()];
            const address = this.companionView(c, o).address?.trim().toLowerCase();
            if (address) terms.push(address);
            return terms;
          }))];
          const cautiousCount = recentActions.filter(a => cautious.test(a)).length;
          const socialCount = recentActions.filter(a => social.test(a)).length;
          const mentionPatterns = otherNames.map(n => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'));
          const companionMentions = otherNames.length > 0 ? recentActions.filter(a => mentionPatterns.some(re => re.test(a))).length : 0;
          if (cautiousCount >= 3) behaviorHints.push('PLAYING TOO SAFE — force a confrontation they cannot avoid');
          if (socialCount === 0 && recentActions.length >= 4) behaviorHints.push('NEVER TALKS TO ANYONE — introduce an NPC who blocks their path and demands conversation');
          if (otherNames.length > 0 && companionMentions === 0 && recentActions.length >= 3) behaviorHints.push('IGNORING COMPANIONS — create a crisis that requires teamwork');
        }

        let line = `${d.name}: ${d.highConcept} (trouble: "${d.trouble}") | Stress: ${s.stress}/3 | Consequences: ${s.consequences.join(', ') || 'none'} | FP: ${s.fatePoints} | Trust: ${s.whisperTrust.toFixed(2)} (${whisperAttitude})`;
        if (lastAction) line += ` | Last: ${lastAction.slice(0, 60)}`;
        if (mood) line += ` | Mindset: ${mood.slice(0, 80)}`;
        if (s.inventory && s.inventory.length > 0) line += ` | Carrying: ${s.inventory.join(', ')}`;
        if (behaviorHints.length > 0) line += ` | DM NOTE: ${behaviorHints.join('; ')}`;
        return line;
      })
      .join('\n');
  }

  private getNpcEngagementHint(): string | null {
    const npcs = this.db.prepare(
      'SELECT name FROM entities WHERE campaign_id = ? AND type = ? AND alive = 1'
    ).all(this.campaignId, 'npc') as Array<{ name: string }>;
    if (npcs.length < 2) return null;

    const allText = this.transcript.map(m => m.content).join(' ').toLowerCase();
    const charNames = new Set(Array.from(this.characters.values()).map(c => c.definition.name.toLowerCase()));

    const skipWords = new Set([...TITLES, 'the', 'a', 'an', 'old', 'young', 'great', 'dark', 'tall']);
    const npcSearchTerm = (name: string): string => {
      const words = name.toLowerCase().split(/\s+/).filter(w => w.length > 2 && !skipWords.has(w));
      return words[0] ?? name.toLowerCase().split(/\s+/).pop()!;
    };
    const counts: Array<{ name: string; count: number }> = npcs
      .filter(n => !charNames.has(n.name.toLowerCase()))
      .map(n => ({
        name: n.name,
        count: (allText.match(new RegExp(npcSearchTerm(n.name), 'g')) ?? []).length,
      }));

    const maxCount = Math.max(...counts.map(c => c.count), 0);
    const neglected = counts.filter(c => c.count === 0 || (maxCount >= 5 && c.count <= 1));
    if (neglected.length === 0) return null;

    const names = neglected.slice(0, 3).map(n => n.name).join(', ');
    const top = neglected[0]!;
    const topEntity = this.db.prepare('SELECT description FROM entities WHERE campaign_id = ? AND name = ?').get(this.campaignId, top.name) as { description: string } | undefined;
    const detail = topEntity?.description ? ` (${topEntity.description.split('[')[0]!.trim()})` : '';
    return `MANDATORY NPC APPEARANCE: ${top.name}${detail} has NOT appeared in the story yet while other NPCs have ${maxCount}+ mentions. You MUST include ${top.name} in this narration — have them speak, act, or visibly interact with the scene.${neglected.length > 1 ? ` Also neglected: ${neglected.slice(1).map(n => n.name).join(', ')}.` : ''}`;
  }

  private getWhisperTensionHint(): string | null {
    const hints: string[] = [];
    for (const [, char] of this.characters) {
      const trust = char.state.whisperTrust;
      const name = getFirstName(char.definition.name);
      if (trust >= 0.85) {
        hints.push(`WHISPER COMPLACENCY — ${name} trusts the voice almost completely (${trust.toFixed(2)}). This is DANGEROUS — create a situation where following the voice's likely advice would hurt an innocent or betray an ally. Force the player to choose between easy guidance and hard morality. The voice should feel like a crutch that needs questioning.`);
      } else if (trust >= 0.65 && trust <= 0.75) {
        hints.push(`WHISPER TEST — ${name} deeply trusts the voice (${trust.toFixed(2)}). Present a moral dilemma where the "smart" choice conflicts with the "right" choice. Force the player to decide: do they guide their character toward safety or integrity?`);
      } else if (trust >= 0.35 && trust <= 0.45) {
        hints.push(`WHISPER CRISIS — ${name}'s trust is at ${trust.toFixed(2)} (tipping point). Present a moment where trusting the voice would clearly HELP — a warning about hidden danger, advice that plays to their strengths. Let the player prove the voice is worth listening to.`);
      } else if (trust <= 0.20) {
        hints.push(`WHISPER DEAF — ${name} barely hears the voice anymore (${trust.toFixed(2)}). Show what happens when a character has NO inner compass — bad decisions compound, danger closes in. Make the player WANT to rebuild trust.`);
      }
    }
    if (this.characters.size >= 2) {
      const trusts = Array.from(this.characters.values()).map(c => ({
        name: getFirstName(c.definition.name),
        trust: c.state.whisperTrust,
      }));
      trusts.sort((a, b) => b.trust - a.trust);
      const gap = trusts[0]!.trust - trusts[trusts.length - 1]!.trust;
      if (gap >= 0.3) {
        hints.push(`TRUST SPLIT — ${trusts[0]!.name} (${trusts[0]!.trust.toFixed(2)}) trusts the voice while ${trusts[trusts.length - 1]!.name} (${trusts[trusts.length - 1]!.trust.toFixed(2)}) resists it. Create a situation where their different relationships with the voice put them at odds — one wants to follow a hunch, the other insists on caution.`);
      }
    }

    return hints.length > 0 ? hints.join('\n') : null;
  }

  private addTranscript(role: TranscriptMessage['role'], content: string, characterId?: string): void {
    // DM story text gets the same narration guard as the broadcast funnel.
    // A player's whisper is their own words and is never rewritten, and a
    // character's own line may call a companion "Mom".
    const guarded = role === 'dm' ? this.guardText(content) : content;
    this.transcript.push({ role, content: guarded, characterId, timestamp: new Date().toISOString() });
    // An NPC's pronouns are fixed by the first DM beat that shows them, and
    // the DM is handed them every turn after (getSummary). Live, Marni went
    // from "their spectacles" to "her saucer eyes".
    if (role === 'dm') {
      try {
        this.worldBible.learnNpcPronouns(this.campaignId, guarded, Array.from(this.characters.values()).map(c => c.definition.name));
      } catch (e) {
        console.error('[world-bible] NPC pronoun check failed:', e);
      }
    }
  }
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Capitalised words that are never a character's name. */
const NOT_A_PC_NAME = new Set(['the', 'a', 'an', 'i', 'it', 'in', 'on', 'at', 'and', 'but', 'or', 'my', 'our', 'their', 'they', 'she', 'he', 'we', 'you', 'this', 'that', 'these', 'those', 'there', 'here', 'premise', 'influences', 'please', 'gentle', 'no', 'yes', 'so', 'then', 'when', 'while', 'if', 'city', 'mom', 'dad']);

/** Titles a PC's name can carry in the host's words or the story ("Sir Aldric"): part of the name, never a name. */
const PC_TITLE = String.raw`(?:Sir|Dame|Lady|Lord|Captain|Master|Mistress|Mr|Mrs|Ms|Mx|Dr|Doctor|Professor|Father|Mother|Brother|Sister|Uncle|Aunt|Auntie|Grandma|Grandpa)`;
const PC_TITLES = new Set(PC_TITLE.slice(3, -1).split('|').map(t => t.toLowerCase()));
/** A host sentence that says who the players' characters are ("Two adults: …", "I'm playing Mara", "the PCs are …"). */
const PC_CUE = /\b(?:I['’]m\s+playing|I\s+play|we['’]re\s+playing|we\s+play|playing\s+as|my\s+character|our\s+characters|(?:the\s+)?(?:PCs?|player\s+characters?|protagonists?|heroes|party)\b|(?:two|three|four|five)\s+(?:adults|kids|children|characters|players|heroes|friends|siblings|sisters|brothers|women|men|people|companions|travell?ers))/i;

/**
 * The players' own characters, as far as anyone knows before they are made
 * (round 21, FYXZTP): the names on the sheets and drafts, and the names the
 * host gave AS the players' characters — with their pronouns ("Liz
 * (she/her)"), or listed in a sentence about who the PCs are ("Two adults:
 * Mara, a hard-bitten smuggler, and Sir Aldric, a disgraced knight"). Never
 * a word the host and the premise merely share: live, the ship "Widow's Due"
 * gave "Widow" and "Due", and the reader got "the *your companion's your
 * companion*'s hold". A word of a multi-word proper noun is never one, nor
 * is a title, an NPC, a place or an item.
 */
export function partyNamesForIntroduction(seed: WorldSeed, hostMessages: string[], sheetNames: string[] = []): string[] {
  const world = new Set([...seed.npcs.map(n => n.name), ...seed.locations.map(l => l.name), ...(seed.items ?? []).map(i => i.name)].flatMap(n => (n ?? '').split(/\s+/)).map(w => w.replace(/['’]s$/, '').replace(/[^\p{L}'’-]/gu, '').toLowerCase()));
  const ok = (w: string) => !!w && !world.has(w.toLowerCase()) && !NOT_A_PC_NAME.has(w.toLowerCase()) && !PC_TITLES.has(w.toLowerCase());
  const out = new Set<string>();
  for (const full of sheetNames) {
    const name = (full ?? '').trim();
    if (!name) continue;
    const words = name.split(/\s+/).map(w => w.replace(/[^\p{L}'’-]/gu, '')).filter(w => /^\p{Lu}/u.test(w) && ok(w));
    if (words.length > 1) out.add(words.join(' '));
    for (const w of words) out.add(w);
  }
  // One name, standing alone: not inside a multi-word proper noun ("the Widow's Due").
  const NAME = String.raw`(?<![\p{L}'’-])(?<!\p{Lu}[\p{L}'’-]*(?:['’]s)?\s)(?:${PC_TITLE}\s+)?(\p{Lu}\p{Ll}+)(?![\p{L}'’-])(?!(?:['’]s)?\s+\p{Lu}\p{Ll})`;
  for (const message of hostMessages) {
    // "Liz (she/her)": a name given with its pronouns.
    for (const m of (message ?? '').matchAll(new RegExp(String.raw`${NAME}\s*\(\s*(?:she|he|they|xe|ze|it|any)\s*\/`, 'gu'))) if (ok(m[1]!)) out.add(m[1]!);
    // A sentence about who the PCs are: each name in it that stands as a list item.
    for (const sentence of splitSentences(message ?? '')) {
      if (!PC_CUE.test(sentence)) continue;
      for (const m of sentence.matchAll(new RegExp(String.raw`${NAME}(?=\s*(?:,|\(|;|:|\s+and\b|\s+&|[.!?]|$))`, 'gu'))) {
        const before = sentence.slice(0, m.index);
        // Not a sentence's first word ("Two adults:"), and never "the X" (a thing, not a person).
        if (!before.trim() || /\b(?:the|a|an)\s+$/i.test(before)) continue;
        if (ok(m[1]!)) out.add(m[1]!);
      }
    }
  }
  return [...out];
}

/**
 * The first sight of the world is read by one of the players, before they
 * have said who they are: the players' characters are never named in it.
 * Live (NUMMRL): the host, who plays Liz, read "You and Liz stand in the
 * middle of the intersection". "You and Liz" is "You and your companion";
 * "Liz and Biz" (every one of them) is "you and your companion"; any other
 * mention is "your companion". Round 21 (FYXZTP): a title goes with the
 * name ("Sir Aldric"), and a word inside a multi-word proper noun ("the
 * Widow's Due") is never swapped.
 */
function readerNotNamed(text: string, names: string[]): string {
  const clean = [...new Set(names.map(n => n.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (clean.length === 0 || !text) return text;
  // One of the names, with its title, standing alone — not a word of a longer proper noun.
  const lone = String.raw`(?<![\p{L}'’-])(?<!\p{Lu}[\p{L}'’-]*(?:['’]s)?\s)`;
  const core = String.raw`(?:${PC_TITLE}\s+)?(?:${clean.map(esc).join('|')})(?![\p{L}-])`;
  const notFollowed = String.raw`(?!(?:['’]s)?\s+\p{Lu}\p{Ll})`;
  const alt = `${lone}${core}${notFollowed}`;
  const bare = `${core}${notFollowed}`;
  const companion = clean.length > 2 ? 'your companions' : 'your companion';
  let out = text;
  if (clean.length >= 2) out = out.replace(new RegExp(String.raw`${alt}(?:,\s*${bare})*,?\s+and\s+${bare}`, 'gu'), `you and ${companion}`);
  out = out
    .replace(new RegExp(String.raw`\b(You|you)\s+and\s+${bare}`, 'gu'), `$1 and your companion`)
    .replace(new RegExp(String.raw`${alt}\s+and\s+you\b`, 'gu'), 'your companion and you')
    .replace(new RegExp(String.raw`${lone}${core}['’]s(?!\s+\p{Lu}\p{Ll})\b`, 'gu'), "your companion's")
    .replace(new RegExp(alt, 'gu'), 'your companion')
    .replace(/(^|[.!?…]["”’']?\s+|\n\s*|["“]\s*)(you|your)\b/g, (_m, lead: string, w: string) => `${lead}${w.charAt(0).toUpperCase()}${w.slice(1)}`);
  if (out !== text) console.log(`[world-introduction] the players' characters not named: ${clean.join(', ')}`);
  return out;
}

/**
 * A player's first sight of the world as it is shown: an NPC's seed pronouns
 * put back where nobody else could be meant, and gentle when the host asked
 * for gentle peril. Live (7MJXE5): "Barnaby the Bureaucratic Goose waddles
 * with terrifying determination, his oversized briefcase… He looks you in
 * the eye" — Barnaby is it/its and the host had asked for gentle peril.
 */
export function worldIntroductionAsShown(text: string, seed: WorldSeed, gentlePeril: boolean, partyNames: string[] = []): string {
  if (!text?.trim()) return text;
  let out = readerNotNamed(text, partyNames);
  try {
    const fixed = new Map(seedNpcPronouns(seed.npcs).map(n => [n.name, n.pronouns]));
    const npcs = seed.npcs.map(n => ({ name: n.name, pronouns: fixed.get(n.name) ?? null }));
    const otherNames = [...seed.locations.map(l => l.name), ...seed.items.map(i => i.name)];
    const res = correctNpcPronouns(out, npcs, [], { otherNames });
    if (res.fixes.length > 0) console.log(`[world-introduction] NPC pronoun fixed: ${res.fixes.map(f => `${f.name} "${f.from}" → "${f.to}"`).join('; ')}`);
    if (res.flagged.length > 0) console.log(`[world-introduction] NPC pronoun mismatch, left as written: ${res.flagged.join('; ')}`);
    out = res.text;
  } catch (e) {
    console.error('[world-introduction] NPC pronoun check failed, text left as written:', e);
  }
  return gentlePeril ? softenForChildren(out) : out;
}
