import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClankiDb, libraryRunRank, saveLibraryRun, setNewPerDay, setSetting, topLibraryRuns, type Deck } from './db';
import {
  answersLeftToday,
  buildLibraryQueue,
  buildQueue,
  deckCounts,
  formatInterval,
  LIBRARY_LEARN_AHEAD_MS,
  LIBRARY_RUN_ANSWERS,
  libraryRunSize,
  rate,
  Rating,
  retrievability,
  Session,
  setExamDate,
  splitBlocks,
  startOfStudyDay,
  State,
  todaysQueue,
  totalToday,
  undoRate,
  nextStudyAt,
} from './scheduler';
import { examMoment, recallAt, TARGET } from './exam';
import { createCard, createDeck } from './store';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let db: ClankiDb;

beforeEach(() => {
  db = new ClankiDb(`test-${crypto.randomUUID()}`);
});

afterEach(async () => {
  await db.delete();
});

describe('rate', () => {
  it('Good on a new card schedules a short learning step and logs the review', async () => {
    const deck = await createDeck('Test', db);
    const card = await createCard(deck.id, 'front', 'back', db);
    const now = Date.now();

    const updated = await rate(card, Rating.Good, 3000, now, db);

    expect(updated.fsrs.state).not.toBe(State.New);
    expect(updated.due).toBeGreaterThan(now);
    expect(updated.due).toBeLessThan(now + DAY);
    expect(await db.cards.get(card.id)).toEqual(updated);

    const reviews = await db.reviews.toArray();
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ cardId: card.id, rating: Rating.Good, stateBefore: State.New });
  });

  it('Easy schedules further out than Again', async () => {
    const deck = await createDeck('Test', db);
    const a = await createCard(deck.id, 'a', 'a', db);
    const b = await createCard(deck.id, 'b', 'b', db);
    const now = Date.now();

    const again = await rate(a, Rating.Again, 1000, now, db);
    const easy = await rate(b, Rating.Easy, 1000, now, db);

    expect(easy.due).toBeGreaterThan(again.due);
    expect(easy.due - now).toBeGreaterThanOrEqual(DAY);
  });
});

describe('undoRate', () => {
  it('restores the card, removes the review and leaves a tombstone for sync', async () => {
    const deck = await createDeck('Test', db);
    const card = await createCard(deck.id, 'front', 'back', db);
    const now = Date.now();
    await rate(card, Rating.Again, 1000, now, db);

    const restored = await undoRate(card, now, now + 5000, db);

    expect(restored).toEqual({ ...card, updatedAt: now + 5000 });
    expect(await db.cards.get(card.id)).toEqual(restored);
    expect(await db.reviews.count()).toBe(0);
    expect(await db.deletions.toArray()).toEqual([{ kind: 'review', id: `${card.id}|${now}`, at: now + 5000 }]);
  });

  it('puts the session back as it was before the answer', async () => {
    const deck = await createDeck('Test', db);
    const a = await createCard(deck.id, 'a', 'a', db);
    const b = await createCard(deck.id, 'b', 'b', db);
    const now = Date.now();
    const session = new Session([a, b]);

    session.next(now);
    const before = session.snapshot();
    session.answered(await rate(a, Rating.Again, 1000, now, db), now);
    expect(session.remaining).toBe(2);
    session.restore(before);
    expect(session.remaining).toBe(1);
    expect(session.next(now)?.id).toBe(b.id);
  });
});

describe('buildQueue', () => {
  it('puts due cards first and respects the daily new-card limit', async () => {
    await setNewPerDay(2, db);
    const deck = await createDeck('Test', db);
    const cards = [];
    for (let i = 0; i < 5; i++) cards.push(await createCard(deck.id, `q${i}`, `a${i}`, db));

    // Make card 4 a review card that is overdue.
    const now = Date.now();
    await db.cards.update(cards[4].id, { due: now - DAY, fsrs: { ...cards[4].fsrs, state: State.Review } });

    const queue = await buildQueue(deck.id, now, db);
    expect(queue.map((c) => c.front)).toEqual(['q4', 'q0', 'q1']);
  });

  it('counts new cards already studied today against the limit', async () => {
    await setNewPerDay(2, db);
    const deck = await createDeck('Test', db);
    const first = await createCard(deck.id, 'q0', 'a0', db);
    await createCard(deck.id, 'q1', 'a1', db);
    await createCard(deck.id, 'q2', 'a2', db);
    const now = Date.now();

    await rate(first, Rating.Easy, 1000, now, db);

    const queue = await buildQueue(deck.id, now, db);
    expect(queue.map((c) => c.front)).toEqual(['q1']);
  });
});

describe('nextStudyAt', () => {
  it('is the earliest review, or the next study day for held-back new cards', async () => {
    const deck = await createDeck('Test', db);
    const now = Date.now();
    expect(await nextStudyAt(deck.id, now, db)).toBeNull();

    const a = await createCard(deck.id, 'a', 'a', db);
    expect(await nextStudyAt(deck.id, now, db)).toBe(startOfStudyDay(now) + DAY);

    const reviewed = await rate(a, Rating.Again, 1000, now, db);
    expect(await nextStudyAt(deck.id, now, db)).toBe(reviewed.due);
  });
});

describe('Session', () => {
  it('brings cards due soon back after the rest of the queue', async () => {
    const deck = await createDeck('Test', db);
    const a = await createCard(deck.id, 'a', 'a', db);
    const b = await createCard(deck.id, 'b', 'b', db);
    const now = Date.now();
    const session = new Session([a, b]);

    expect(session.next(now)?.id).toBe(a.id);
    session.answered(await rate(a, Rating.Again, 1000, now, db), now);
    expect(session.next(now)?.id).toBe(b.id);
    session.answered(await rate(b, Rating.Easy, 1000, now, db), now);
    // Only "a" (answered Again) remains, shown early since nothing else is left.
    expect(session.next(now)?.id).toBe(a.id);
    expect(session.next(now)).toBeNull();
  });

  it('with the library-run window, only brings back cards answered Again', async () => {
    const deck = await createDeck('Test', db);
    const a = await createCard(deck.id, 'a', 'a', db);
    const b = await createCard(deck.id, 'b', 'b', db);
    const now = Date.now();
    const session = new Session([a, b], LIBRARY_LEARN_AHEAD_MS);

    session.next(now);
    session.answered(await rate(a, Rating.Again, 1000, now, db), now);
    session.next(now);
    // Good on a new card is a 10 minute step: it waits for a later session.
    session.answered(await rate(b, Rating.Good, 1000, now, db), now);
    expect(session.next(now)?.id).toBe(a.id);
    expect(session.next(now)).toBeNull();
  });
});

describe('helpers', () => {
  it('formats intervals', () => {
    expect(formatInterval(MINUTE)).toBe('1m');
    expect(formatInterval(10 * MINUTE)).toBe('10m');
    expect(formatInterval(3 * 60 * MINUTE)).toBe('3h');
    expect(formatInterval(3 * DAY)).toBe('3d');
    expect(formatInterval(60 * DAY)).toBe('2mo');
    expect(formatInterval(365 * DAY)).toBe('1y');
  });

  it('starts the study day at 4:00', () => {
    const lateNight = new Date(2026, 9, 5, 2, 30).getTime();
    const morning = new Date(2026, 9, 5, 9, 0).getTime();
    expect(startOfStudyDay(lateNight)).toBe(new Date(2026, 9, 4, 4, 0).getTime());
    expect(startOfStudyDay(morning)).toBe(new Date(2026, 9, 5, 4, 0).getTime());
  });
});

describe('retrievability', () => {
  it('is null for new cards and decays over time after a review', async () => {
    const deck = await createDeck('Test', db);
    const card = await createCard(deck.id, 'front', 'back', db);
    const now = Date.now();
    expect(retrievability(card, now)).toBeNull();

    const reviewed = await rate(card, Rating.Good, 1000, now, db);
    const soon = retrievability(reviewed, now + MINUTE)!;
    const later = retrievability(reviewed, now + 30 * DAY)!;
    expect(soon).toBeGreaterThan(0.9);
    expect(later).toBeLessThan(soon);
    expect(later).toBeGreaterThan(0);
  });
});

describe('library runs', () => {
  it('always takes 12 cards, or all of them if fewer are left', () => {
    expect([0, 5, 12, 13, 17, 18, 40].map(libraryRunSize)).toEqual([0, 5, 12, 12, 12, 12, 12]);
  });

  it('stays at 12 answers however many are wrong, and keeps the rest for later', async () => {
    const deck = await createDeck('Test', db);
    for (let i = 0; i < 12; i++) await createCard(deck.id, `q${i}`, 'a', db);
    let now = Date.now();
    const session = new Session(await buildQueue(deck.id, now, db), LIBRARY_LEARN_AHEAD_MS, LIBRARY_RUN_ANSWERS);
    const shown: string[] = [];
    for (let card = session.next(now); card; card = session.next(now)) {
      shown.push(card.id);
      expect(session.remaining).toBe(12 - shown.length);
      now += 20_000;
      session.answered(await rate(card, Rating.Again, 1000, now, db), now);
    }
    expect(shown).toHaveLength(12);
    // Wrong cards came back in the run, so some cards weren't shown; they are still new.
    const seen = new Set(shown).size;
    expect(seen).toBeLessThan(12);
    expect((await db.cards.toArray()).filter((c) => c.fsrs.state === State.New)).toHaveLength(12 - seen);
  });

  it('gives an undone answer its place back', async () => {
    const deck = await createDeck('Test', db);
    for (let i = 0; i < 3; i++) await createCard(deck.id, `q${i}`, 'a', db);
    const now = Date.now();
    const session = new Session(await buildQueue(deck.id, now, db), LIBRARY_LEARN_AHEAD_MS, 2);
    session.next(now);
    const before = session.snapshot();
    expect(session.next(now)).not.toBeNull();
    expect(session.next(now)).toBeNull();
    session.restore(before);
    expect(session.remaining).toBe(1);
    expect(session.next(now)).not.toBeNull();
  });

  it('splits the cards into three blocks as evenly as possible', () => {
    expect(splitBlocks(12)).toEqual([4, 4, 4]);
    expect(splitBlocks(11)).toEqual([4, 4, 3]);
    expect(splitBlocks(2)).toEqual([1, 1, 0]);
  });

  it('draws cards from all decks within the new-card limit and caps at 12', async () => {
    await setNewPerDay(10, db);
    const a = await createDeck('A', db);
    const b = await createDeck('B', db);
    for (let i = 0; i < 15; i++) {
      await createCard(a.id, `a${i}`, 'x', db);
      await createCard(b.id, `b${i}`, 'x', db);
    }
    const now = Date.now();
    expect(await totalToday(now, db)).toEqual({ left: 20, waiting: 0 });

    const queue = await buildLibraryQueue(now, db);
    expect(queue).toHaveLength(12);
    expect(new Set(queue.map((c) => c.id)).size).toBe(12);

    await setNewPerDay(15, db);
    const full = await buildLibraryQueue(now, db);
    expect(full).toHaveLength(12);
    expect(new Set(full.map((c) => c.deckId))).toEqual(new Set([a.id, b.id]));
  });

  it('puts due cards before new ones', async () => {
    const deck = await createDeck('Test', db);
    const now = Date.now();
    for (let i = 0; i < 30; i++) await createCard(deck.id, `n${i}`, 'x', db);
    // Created last, so it would be cut if it were sorted in with the new cards.
    const old = await createCard(deck.id, 'old', 'x', db);
    await db.cards.update(old.id, { createdAt: now + 1 });
    await rate({ ...old, createdAt: now + 1 }, Rating.Good, 1000, now - 30 * DAY, db);

    const queue = await buildLibraryQueue(now, db);
    expect(queue.some((c) => c.id === old.id)).toBe(true);
  });

  it('gives every deck a share of the run, even when one has a big backlog', async () => {
    const big = await createDeck('Big', db);
    const small = await createDeck('Small', db);
    const now = Date.now();
    for (let i = 0; i < 30; i++) {
      const c = await createCard(big.id, `b${i}`, 'x', db);
      await rate(c, Rating.Good, 1000, now - 60 * DAY, db);
    }
    for (let i = 0; i < 4; i++) {
      const c = await createCard(small.id, `s${i}`, 'x', db);
      await rate(c, Rating.Good, 1000, now - 30 * DAY, db);
    }

    const queue = await buildLibraryQueue(now, db);
    expect(queue).toHaveLength(12);
    expect(queue.filter((c) => c.deckId === small.id)).toHaveLength(4);
  });

  it('ranks runs by letters, ties going to the earlier run', async () => {
    const first = await saveLibraryRun({ finishedAt: 1, letters: 20, cards: 12 }, db);
    await saveLibraryRun({ finishedAt: 2, letters: 35, cards: 12 }, db);
    const tie = await saveLibraryRun({ finishedAt: 3, letters: 20, cards: 12 }, db);

    expect((await topLibraryRuns(10, db)).map((r) => r.letters)).toEqual([35, 20, 20]);
    expect(await libraryRunRank(first, db)).toEqual({ rank: 2, of: 3 });
    expect(await libraryRunRank(tie, db)).toEqual({ rank: 3, of: 3 });
  });
});

describe('the daily limit and exams', () => {
  const now = new Date(2027, 1, 9, 13).getTime();

  /** A deck with `due` overdue review cards and `fresh` new ones. */
  async function deckWith(name: string, examDate: string | null, due: number, fresh = 0): Promise<Deck> {
    const deck = await createDeck(name, db);
    for (let i = 0; i < due + fresh; i++) {
      const c = await createCard(deck.id, `${name}${i}`, 'x', db);
      if (i < due) await db.cards.update(c.id, { due: now - DAY, fsrs: { ...c.fsrs, state: State.Review, stability: 5, difficulty: 5, reps: 2, last_review: now - 6 * DAY } });
    }
    // Set directly: setExamDate would re-plan the due dates.
    if (examDate) await db.decks.update(deck.id, { examDate });
    return deck;
  }
  const share = (queue: { deckId: string }[], deck: Deck) => queue.filter((c) => c.deckId === deck.id).length;

  const answer = (deckId: string, reviewedAt: number, n: number) =>
    db.reviews.bulkAdd(Array.from({ length: n }, (_, i) => ({ cardId: `x${i}`, deckId, rating: 3, reviewedAt: reviewedAt + i, durationMs: 1000, stateBefore: 2, scheduledDays: 1 })));

  it('draws from the decks in turn while everything fits into the daily limit', async () => {
    await setSetting('answersPerDay', 40, db);
    const later = await deckWith('later', '2027-02-24', 20);
    const sooner = await deckWith('sooner', '2027-02-11', 20);
    const queue = await buildLibraryQueue(now, db);
    expect([share(queue, later), share(queue, sooner)]).toEqual([6, 6]);
    expect(await totalToday(now, db)).toEqual({ left: 40, waiting: 0 });
  });

  it('allows 70 answers a day by default, the nearest exam first and other decks last', async () => {
    const none = await deckWith('none', null, 20);
    const later = await deckWith('later', '2027-02-24', 60);
    // 6 due cards and 4 new ones (two answers each) leave 56 answers.
    const sooner = await deckWith('sooner', '2027-02-11', 6, 4);
    expect(await deckCounts(sooner.id, now, db)).toEqual({ due: 6, new: 4, total: 10, waiting: 0 });
    expect(await deckCounts(later.id, now, db)).toEqual({ due: 56, new: 0, total: 60, waiting: 4 });
    expect(await deckCounts(none.id, now, db)).toEqual({ due: 0, new: 0, total: 20, waiting: 20 });
    expect(await totalToday(now, db)).toEqual({ left: 66, waiting: 24 });
    expect(await todaysQueue(later.id, now, db)).toHaveLength(56);

    const queue = await buildLibraryQueue(now, db);
    expect(queue).toHaveLength(12);
    expect([share(queue, sooner), share(queue, later), share(queue, none)]).toEqual([10, 2, 0]);
  });

  it('shares the limit between decks without an exam', async () => {
    await setSetting('answersPerDay', 10, db);
    const a = await deckWith('a', null, 20);
    const b = await deckWith('b', null, 20);
    expect((await deckCounts(a.id, now, db)).due).toBe(5);
    expect((await deckCounts(b.id, now, db)).due).toBe(5);
  });

  it("counts today's answers in every deck, but not yesterday's", async () => {
    await setSetting('answersPerDay', 30, db);
    const deck = await deckWith('exam', '2027-02-11', 40);
    await answer(deck.id, now - DAY, 25);
    expect(await answersLeftToday(now, db)).toBe(30);
    await answer(deck.id, now - 10 * MINUTE, 15);
    await answer('other', now - 5 * MINUTE, 10);
    expect(await answersLeftToday(now, db)).toBe(5);
    expect(await deckCounts(deck.id, now, db)).toMatchObject({ due: 5, waiting: 35 });

    await answer(deck.id, now - 2 * MINUTE, 10);
    expect(await answersLeftToday(now, db)).toBe(0);
    expect(await totalToday(now, db)).toEqual({ left: 0, waiting: 40 });
    expect(await buildLibraryQueue(now, db)).toEqual([]);
    // Past the limit on purpose ("Study anyway").
    expect(await buildQueue(deck.id, now, db)).toHaveLength(40);
    // The next day starts afresh.
    expect((await totalToday(now + DAY, db)).left).toBe(30);
  });

  it('still finishes cards in learning steps once the limit is used up', async () => {
    await setSetting('answersPerDay', 10, db);
    const deck = await deckWith('exam', '2027-02-11', 20, 1);
    const fresh = (await db.cards.toArray()).find((c) => c.fsrs.state === State.New)!;
    await rate(fresh, Rating.Good, 1000, now - 15 * MINUTE, db);
    // One answer given, one kept for the started card, eight for others.
    expect((await todaysQueue(deck.id, now, db)).length).toBe(9);
    await answer(deck.id, now - MINUTE, 20);
    expect((await todaysQueue(deck.id, now, db)).map((c) => c.id)).toEqual([fresh.id]);
  });

  it('drops the last cards of a session when wrong answers use up the limit', async () => {
    const deck = await deckWith('exam', '2027-02-11', 4, 1);
    const session = new Session(await buildQueue(deck.id, now, db));
    const first = session.next(now)!;
    // Three due cards and a new one are left; the wrong card comes back and needs an answer too.
    session.answered(await rate(first, Rating.Again, 1000, now, db), now);
    session.limitTo(6);
    expect(session.remaining).toBe(5);
    session.limitTo(5);
    expect(session.remaining).toBe(4);
    session.limitTo(0);
    expect(session.remaining).toBe(1);
    expect(session.next(now)?.id).toBe(first.id);
  });

  it('leaves cards alone until after the exam once they are safe for it', async () => {
    const deck = await deckWith('exam', '2027-02-20', 60);
    const exam = examMoment('2027-02-20');
    const evening = new Date(2027, 1, 9, 22).getTime();
    let safe = 0;
    // Stabilities around the ones that just reach the target on exam day, where the normal due date
    // (rounded to days, moved a little at random) could fall right before the exam.
    for (const [i, c] of (await db.cards.toArray()).entries()) {
      const next = await rate({ ...c, fsrs: { ...c.fsrs, stability: 5 + i / 10, last_review: evening - DAY } }, Rating.Good, 1000, evening, db);
      if (recallAt(next, exam) < TARGET) continue;
      safe++;
      expect(next.due).toBeGreaterThanOrEqual(exam);
    }
    expect(safe).toBeGreaterThan(10);
    expect(safe).toBeLessThan(60);
    // The same when the date is set on a deck with safe cards.
    await db.cards.toCollection().modify((c) => {
      c.due = now;
      c.fsrs = { ...c.fsrs, state: State.Review, stability: 10.45, last_review: evening };
    });
    await setExamDate(deck.id, '2027-02-20', evening, db);
    expect((await db.cards.toArray()).every((c) => c.due >= exam)).toBe(true);
  });

  it('pauses a deck from the day after its exam until the date is removed or moved', async () => {
    const deck = await deckWith('done', '2027-02-08', 5, 5);
    const other = await deckWith('other', '2027-02-24', 3);
    const examEvening = new Date(2027, 1, 8, 20).getTime();
    expect((await deckCounts(deck.id, examEvening, db)).due).toBe(5);

    expect(await deckCounts(deck.id, now, db)).toEqual({ due: 0, new: 0, total: 10, waiting: 0 });
    expect(await totalToday(now, db)).toEqual({ left: 3, waiting: 0 });
    expect((await buildLibraryQueue(now, db)).every((c) => c.deckId === other.id)).toBe(true);

    // A retake: planned for the new date.
    await setExamDate(deck.id, '2027-04-01', now, db);
    expect((await deckCounts(deck.id, now, db)).new).toBe(5);
    // Resumed: back to normal scheduling.
    await db.decks.update(deck.id, { examDate: '2027-02-08' });
    await setExamDate(deck.id, null, now, db);
    expect(await deckCounts(deck.id, now, db)).toEqual({ due: 5, new: 5, total: 10, waiting: 0 });
  });
});
