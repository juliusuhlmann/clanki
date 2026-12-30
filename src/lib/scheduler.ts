import { createEmptyCard, Rating, State, type Grade } from 'ts-fsrs';
import {
  activeExam,
  daysUntil,
  dueAfterExam,
  examMoment,
  examOver,
  newCardsNeeded,
  normalDue,
  planExamDue,
  recallIfStoppedNow,
  type DayLoad,
} from './exam';
import { fromFsrsCard, scheduler, startOfStudyDay, toFsrsCard } from './fsrs';
import { db as defaultDb, getAnswersPerDay, getNewPerDay, reviewSyncId, type Card, type ClankiDb, type Deck, type FsrsState } from './db';

export { Rating, State };
export type { Grade };

export const GRADES: Grade[] = [Rating.Again, Rating.Good, Rating.Easy];

/** Cards due again within this window come back in the same session. */
export const LEARN_AHEAD_MS = 20 * 60 * 1000;

export { startOfStudyDay };

/** Scheduling fields for a brand-new card. */
export function newCardSchedule(now: number): { due: number; fsrs: FsrsState } {
  return fromFsrsCard(createEmptyCard(new Date(now)));
}

export function formatInterval(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d`;
  if (days < 365) return `${Math.round(days / 30)}mo`;
  return `${(days / 365).toFixed(1).replace(/\.0$/, '')}y`;
}

/** Interval label for each answer button, e.g. { 1: "1m", 3: "10m", 4: "3d" }. */
export function previewIntervals(card: Card, now: number): Record<Grade, string> {
  const preview = scheduler.repeat(toFsrsCard(card), new Date(now));
  const labels = {} as Record<Grade, string>;
  for (const grade of GRADES) {
    labels[grade] = formatInterval(preview[grade].card.due.getTime() - now);
  }
  return labels;
}

/** FSRS probability (0–1) of recalling the card right now, or null for cards never studied. */
export function retrievability(card: Card, now: number): number | null {
  if (card.fsrs.state === State.New) return null;
  return scheduler.get_retrievability(toFsrsCard(card), new Date(now), false);
}

/** Applies a rating, saves the card and appends to the review log in one transaction. */
export async function rate(
  card: Card,
  grade: Grade,
  durationMs: number,
  now: number,
  database: ClankiDb = defaultDb,
): Promise<Card> {
  const { card: next, log } = scheduler.next(toFsrsCard(card), new Date(now), grade);
  const scheduled = fromFsrsCard(next);
  // In a deck with an upcoming exam, reviewed cards come back on the exam plan instead (exam.ts).
  const exam = activeExam(await database.decks.get(card.deckId), now);
  if (exam !== null && scheduled.fsrs.state === State.Review) {
    scheduled.due = planExamDue(scheduled, exam, now, 1, await examLoad(now, database)) ?? dueAfterExam(scheduled, exam);
  }
  const updated: Card = { ...card, ...scheduled, updatedAt: now };
  await database.transaction('rw', database.cards, database.reviews, async () => {
    await database.cards.put(updated);
    await database.reviews.add({
      cardId: card.id,
      deckId: card.deckId,
      rating: grade,
      reviewedAt: now,
      durationMs,
      stateBefore: card.fsrs.state,
      scheduledDays: log.scheduled_days,
    });
  });
  return updated;
}

/**
 * Takes back an answer given with `rate` at `reviewedAt`: the card gets its earlier state back and
 * the review leaves the log (as a tombstone too, in case it was synced already).
 */
export async function undoRate(before: Card, reviewedAt: number, now: number, database: ClankiDb = defaultDb): Promise<Card> {
  const restored: Card = { ...before, updatedAt: now };
  await database.transaction('rw', [database.cards, database.reviews, database.deletions], async () => {
    await database.cards.put(restored);
    await database.reviews.where('[cardId+reviewedAt]').equals([before.id, reviewedAt]).delete();
    await database.deletions.put({ kind: 'review', id: reviewSyncId({ cardId: before.id, reviewedAt }), at: now });
  });
  return restored;
}

/** Number of distinct new cards first studied in this deck today. */
export async function newIntroducedToday(deckId: string, now: number, database: ClankiDb = defaultDb): Promise<number> {
  const since = startOfStudyDay(now);
  const reviews = await database.reviews
    .where('reviewedAt')
    .aboveOrEqual(since)
    .filter((r) => r.deckId === deckId && r.stateBefore === State.New)
    .toArray();
  return new Set(reviews.map((r) => r.cardId)).size;
}

/**
 * New cards per day for a deck: the daily limit, or more if an upcoming exam needs a faster pace
 * to have every card learned in time (exam.ts).
 */
export async function newPerDayFor(deckId: string, cards: Card[], now: number, database: ClankiDb = defaultDb): Promise<number> {
  const normal = await getNewPerDay(database);
  const exam = activeExam(await database.decks.get(deckId), now);
  if (exam === null) return normal;
  const unlearned = cards.filter((c) => c.fsrs.state === State.New).length;
  return Math.max(normal, newCardsNeeded(unlearned + (await newIntroducedToday(deckId, now, database)), exam, now));
}

async function remainingNewToday(deckId: string, cards: Card[], now: number, database: ClankiDb): Promise<number> {
  return Math.max(0, (await newPerDayFor(deckId, cards, now, database)) - (await newIntroducedToday(deckId, now, database)));
}

/** Reviewed cards of decks with an upcoming exam, counted by the day they're due (days from today). */
export async function examLoad(now: number, database: ClankiDb = defaultDb): Promise<DayLoad> {
  const examDecks = (await database.decks.toArray()).filter((d) => activeExam(d, now) !== null).map((d) => d.id);
  const load: DayLoad = new Map();
  if (!examDecks.length) return load;
  const cards = await database.cards.where('deckId').anyOf(examDecks).toArray();
  for (const c of cards) {
    if (c.fsrs.state !== State.Review) continue;
    const day = daysUntil(now, c.due);
    load.set(day, (load.get(day) ?? 0) + 1);
  }
  return load;
}

/**
 * Sets or clears a deck's exam date and re-plans its reviewed cards: on the exam plan while the
 * exam is ahead, back to normal long-term intervals otherwise.
 */
export async function setExamDate(deckId: string, examDate: string | null, now: number, database: ClankiDb = defaultDb): Promise<void> {
  await database.transaction('rw', database.decks, database.cards, async () => {
    const deck = await database.decks.get(deckId);
    if (!deck) return;
    const { examDate: _old, ...rest } = deck;
    const next: Deck = examDate ? { ...rest, examDate } : rest;
    await database.decks.put({ ...next, updatedAt: now });

    const exam = activeExam(next, now);
    const load = exam === null ? undefined : await examLoad(now, database);
    const cards = await database.cards.where('deckId').equals(deckId).toArray();
    for (const card of cards) {
      if (card.fsrs.state !== State.Review) continue;
      const due = exam === null ? normalDue(card) : (planExamDue(card, exam, now, 0, load) ?? dueAfterExam(card, exam));
      if (due === card.due) continue;
      if (load) {
        const from = daysUntil(now, card.due);
        load.set(from, (load.get(from) ?? 1) - 1);
        load.set(daysUntil(now, due), (load.get(daysUntil(now, due)) ?? 0) + 1);
      }
      await database.cards.update(card.id, { due, updatedAt: now });
    }
  });
}

/**
 * Everything a deck has today, past the daily answer limit: due cards (oldest first), then new cards
 * up to the deck's own limit. `todaysQueue` is the part that fits into the day.
 */
export async function buildQueue(deckId: string, now: number, database: ClankiDb = defaultDb): Promise<Card[]> {
  const cards = await database.cards.where('deckId').equals(deckId).toArray();
  const due = cards.filter((c) => c.fsrs.state !== State.New && c.due <= now).sort((a, b) => a.due - b.due);
  const remainingNew = await remainingNewToday(deckId, cards, now, database);
  const fresh = cards
    .filter((c) => c.fsrs.state === State.New)
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, remainingNew);
  return [...due, ...fresh];
}

const isLearning = (c: Card) => c.fsrs.state === State.Learning || c.fsrs.state === State.Relearning;

/** Answers a card takes today: a new card about two. */
const answersFor = (c: Card) => (c.fsrs.state === State.New ? 2 : 1);

/** Answers left today under the daily limit over all decks (can't go below 0). */
export async function answersLeftToday(now: number, database: ClankiDb = defaultDb): Promise<number> {
  const answered = await database.reviews.where('reviewedAt').aboveOrEqual(startOfStudyDay(now)).count();
  return Math.max(0, (await getAnswersPerDay(database)) - answered);
}

export interface DeckCounts {
  due: number;
  new: number;
  total: number;
  /** Cards the deck would have today, but that wait because of the daily answer limit. */
  waiting: number;
}

/**
 * Today's cards of all decks, within the daily answer limit, in the order to study them.
 *
 * If everything fits, decks take turns: due cards first, then new cards (each deck's own limit
 * applies). If not, the deck with the nearest exam goes first (its due cards, then its new ones),
 * then the next exam's, and decks without an upcoming exam last, taking turns; the rest waits.
 * Cards in learning steps were started already, so they always stay in. Decks whose exam is over
 * are left out.
 *
 * Within a deck due cards come oldest first and new cards in creation order, or at random with `rng`.
 */
export async function dayPlan(
  now: number,
  database: ClankiDb = defaultDb,
  rng?: () => number,
): Promise<{ cards: Card[]; counts: Map<string, DeckCounts> }> {
  const mix = <T>(items: T[]) => (rng ? shuffled(items, rng) : items);
  const perDeck = await Promise.all(
    mix(await database.decks.toArray()).map(async (deck) => {
      const cards = await database.cards.where('deckId').equals(deck.id).toArray();
      const empty: Card[] = [];
      if (examOver(deck, now)) return { deck, total: cards.length, learning: 0, due: empty, fresh: empty };
      const due = cards.filter((c) => c.fsrs.state !== State.New && c.due <= now).sort((a, b) => a.due - b.due);
      const fresh = cards.filter((c) => c.fsrs.state === State.New).sort((a, b) => a.createdAt - b.createdAt);
      const remainingNew = await remainingNewToday(deck.id, cards, now, database);
      return { deck, total: cards.length, learning: cards.filter(isLearning).length, due: mix(due), fresh: mix(fresh).slice(0, remainingNew) };
    }),
  );
  type DeckDay = (typeof perDeck)[number];
  const inTurn = (decks: DeckDay[]) => [...takeInTurn(decks.map((d) => d.due), Infinity), ...takeInTurn(decks.map((d) => d.fresh), Infinity)];

  // Every card in learning steps still needs an answer today, also if its step isn't over yet.
  let left = (await answersLeftToday(now, database)) - perDeck.reduce((sum, d) => sum + d.learning, 0);
  const everything = inTurn(perDeck);
  let cards = everything;
  if (everything.reduce((sum, c) => sum + (isLearning(c) ? 0 : answersFor(c)), 0) > left) {
    const examAt = (d: DeckDay) => activeExam(d.deck, now);
    const exams = perDeck.filter((d) => examAt(d) !== null).sort((a, b) => examAt(a)! - examAt(b)!);
    const others = perDeck.filter((d) => examAt(d) === null);
    cards = [...exams.flatMap((d) => [...d.due, ...d.fresh]), ...inTurn(others)].filter((c) => {
      if (isLearning(c)) return true;
      if (answersFor(c) > left) return false;
      left -= answersFor(c);
      return true;
    });
  }

  const counts = new Map<string, DeckCounts>();
  for (const d of perDeck) counts.set(d.deck.id, { due: 0, new: 0, total: d.total, waiting: d.due.length + d.fresh.length });
  for (const c of cards) {
    const n = counts.get(c.deckId)!;
    if (c.fsrs.state === State.New) n.new++;
    else n.due++;
    n.waiting--;
  }
  return { cards, counts };
}

/** What a deck has to study today; nothing while it's paused after its exam (`examOver`). */
export async function deckCounts(deckId: string, now: number, database: ClankiDb = defaultDb): Promise<DeckCounts> {
  return (await dayPlan(now, database)).counts.get(deckId) ?? { due: 0, new: 0, total: 0, waiting: 0 };
}

/** The deck's part of today's cards: due cards (oldest first), then new ones. */
export async function todaysQueue(deckId: string, now: number, database: ClankiDb = defaultDb): Promise<Card[]> {
  return (await dayPlan(now, database)).cards.filter((c) => c.deckId === deckId);
}

/**
 * A study session. Cards answered "Again" (or still in short learning steps)
 * come back once they are due, or earlier if nothing else is left.
 */
export class Session {
  private queue: Card[];
  private learning: Card[] = [];

  /**
   * @param learnAheadMs cards due again within this window come back in the same session.
   * @param cardsLeft how many cards the session shows at most, repeats included; the rest waits.
   */
  constructor(
    queue: Card[],
    private learnAheadMs = LEARN_AHEAD_MS,
    private cardsLeft = Infinity,
  ) {
    this.queue = [...queue];
  }

  get remaining(): number {
    return Math.min(this.queue.length + this.learning.length, this.cardsLeft);
  }

  /** The next card to show, or null when the session is finished. */
  next(now: number): Card | null {
    if (this.remaining === 0) return null;
    this.cardsLeft--;
    this.learning.sort((a, b) => a.due - b.due);
    if (this.learning.length && this.learning[0].due <= now) return this.learning.shift()!;
    if (this.queue.length) return this.queue.shift()!;
    return this.learning.shift() ?? null;
  }

  /**
   * Drops the last waiting cards if there are only `answers` answers left today: wrong answers use
   * up some of the day's limit. Cards that come back in this session count first and always stay.
   */
  limitTo(answers: number): void {
    let left = answers - this.learning.length - this.queue.filter(isLearning).length;
    this.queue = this.queue.filter((c) => {
      if (isLearning(c)) return true;
      left -= answersFor(c);
      return left >= 0;
    });
  }

  /** A copy of the session's state, to go back to on undo. */
  snapshot(): { queue: Card[]; learning: Card[]; cardsLeft: number } {
    return { queue: [...this.queue], learning: [...this.learning], cardsLeft: this.cardsLeft };
  }

  restore(state: ReturnType<Session['snapshot']>): void {
    this.queue = [...state.queue];
    this.learning = [...state.learning];
    this.cardsLeft = state.cardsLeft;
  }

  /** Call after rating a card; keeps it in the session if it is due again soon. */
  answered(updated: Card, now: number): void {
    if (updated.due <= now + this.learnAheadMs) this.learning.push(updated);
  }
}

/**
 * In a library run only "Again" cards (1 minute step) come back; cards in longer
 * learning steps wait for a later library run, so the three blocks stay even.
 */
export const LIBRARY_LEARN_AHEAD_MS = 2 * 60 * 1000;

/**
 * Answers in one library run. Fixed, so the blocks between the runner runs stay even: a wrong card
 * takes the place of one not seen yet, which moves to the next library run.
 */
export const LIBRARY_RUN_ANSWERS = 12;

/** Cards a library run starts with, given how many are left today across all decks. */
export function libraryRunSize(left: number): number {
  return Math.min(left, LIBRARY_RUN_ANSWERS);
}

/** Splits a library run's cards into three blocks, as even as possible (11 → 4, 4, 3). */
export function splitBlocks(total: number): [number, number, number] {
  const base = Math.floor(total / 3);
  const extra = total % 3;
  return [base + (extra > 0 ? 1 : 0), base + (extra > 1 ? 1 : 0), base];
}

/**
 * When this deck next has something to study after today's session: the next review's due time,
 * or the next study day's start for new cards held back by the daily limit. Null if neither.
 */
export async function nextStudyAt(deckId: string, now: number, database: ClankiDb = defaultDb): Promise<number | null> {
  const cards = await database.cards.where('deckId').equals(deckId).toArray();
  const reviews = cards.filter((c) => c.fsrs.state !== State.New).map((c) => c.due);
  const nextReview = reviews.length ? Math.max(now, Math.min(...reviews)) : null;
  const tomorrow = startOfStudyDay(now) + 24 * 60 * 60 * 1000;
  const nextNew = cards.some((c) => c.fsrs.state === State.New) ? tomorrow : null;
  const options = [nextReview, nextNew].filter((t): t is number => t !== null);
  return options.length ? Math.min(...options) : null;
}

/** Cards left to study today across all decks (due plus new, within the limits), and those that wait. */
export async function totalToday(now: number, database: ClankiDb = defaultDb): Promise<{ left: number; waiting: number }> {
  const { cards, counts } = await dayPlan(now, database);
  return { left: cards.length, waiting: [...counts.values()].reduce((sum, c) => sum + c.waiting, 0) };
}

/** Shuffles a copy of the list (Fisher-Yates). */
function shuffled<T>(items: T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Takes one card from each list in turn until `limit` cards are taken or the lists run out. */
function takeInTurn(lists: Card[][], limit: number): Card[] {
  const out: Card[] = [];
  for (let i = 0; out.length < limit && lists.some((l) => i < l.length); i++) {
    for (const l of lists) if (i < l.length && out.length < limit) out.push(l[i]);
  }
  return out;
}

/**
 * The cards for one library run: the first of today's cards (`dayPlan`: decks in turn, or the
 * nearest exam first when the day is too full), picked at random within each deck and shuffled.
 */
export async function buildLibraryQueue(
  now: number,
  database: ClankiDb = defaultDb,
  rng: () => number = Math.random,
): Promise<Card[]> {
  const { cards } = await dayPlan(now, database, rng);
  return shuffled(cards.slice(0, libraryRunSize(cards.length)), rng);
}

export interface ExamStatus {
  examDate: string;
  /** Days until the exam (0 = today); negative once it's over. */
  daysLeft: number;
  /** Average predicted recall on exam day if you stopped studying now (new cards count as 0). */
  ifStoppedNow: number;
  /** New cards per day this deck needs to be fully learned in time, and the normal limit. */
  newNeeded: number;
  newNormal: number;
  /** Answers on the busiest of the next two weeks' days for all exam decks together, and the daily limit. */
  busiestAnswers: number;
  answersPerDay: number;
}

export async function examStatus(deckId: string, now: number, database: ClankiDb = defaultDb): Promise<ExamStatus | null> {
  const deck = await database.decks.get(deckId);
  if (!deck?.examDate) return null;
  const moment = examMoment(deck.examDate);
  const cards = await database.cards.where('deckId').equals(deckId).toArray();
  const newNormal = await getNewPerDay(database);
  const status: ExamStatus = {
    examDate: deck.examDate,
    daysLeft: daysUntil(now, moment),
    ifStoppedNow: recallIfStoppedNow(cards, moment),
    newNeeded: 0,
    newNormal,
    busiestAnswers: 0,
    answersPerDay: await getAnswersPerDay(database),
  };
  if (activeExam(deck, now) === null) return status;

  const unlearned = cards.filter((c) => c.fsrs.state === State.New).length;
  status.newNeeded = newCardsNeeded(unlearned + (await newIntroducedToday(deckId, now, database)), moment, now);
  // Workload: planned reviews per day, plus about two answers for each new card of every exam deck.
  const load = await examLoad(now, database);
  let newAnswersPerDay = 0;
  for (const d of await database.decks.toArray()) {
    const exam = activeExam(d, now);
    if (exam === null) continue;
    const deckCards = d.id === deckId ? cards : await database.cards.where('deckId').equals(d.id).toArray();
    const fresh = deckCards.filter((c) => c.fsrs.state === State.New).length;
    newAnswersPerDay += 2 * Math.min(fresh, Math.max(newNormal, newCardsNeeded(fresh, exam, now)));
  }
  for (let day = 0; day < 14; day++) status.busiestAnswers = Math.max(status.busiestAnswers, (load.get(day) ?? 0) + newAnswersPerDay);
  return status;
}
