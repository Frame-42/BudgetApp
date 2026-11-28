import type { SQLiteDatabase } from 'expo-sqlite';
import { ICloudSync } from '../../modules/icloud-sync';
import { getMeta, setMeta } from '../db/client';
import { SYNCED_TABLES } from '../db/migrations';
import { bookDueRecurring } from '../db/recurring';
import { applyRemote, type Removal } from './apply';
import { CloudError, cloudKitEngine } from './cloudkit';
import { acknowledge, acknowledgeable, pendingChanges } from './outbox';
import type { Change, SyncEngine } from './types';

/*
 * Local-only, like `onboarded_at`: whether this device syncs, and where its
 * last pull left off, are facts about the device, not about the budget.
 */
const ENABLED_KEY = 'icloud_enabled';
const CURSOR_KEY = 'icloud_cursor';

/** False in Expo Go and on Android: no native module, so no iCloud row at all. */
export const syncAvailable = ICloudSync !== null;

export const isSyncEnabled = async (db: SQLiteDatabase): Promise<boolean> =>
  syncAvailable && (await getMeta(db, ENABLED_KEY)) === '1';

/* One cycle at a time, for the reason `bookDueRecurring` has its lock: launch,
   foreground and a local write can all ask within milliseconds. */
let running: Promise<void> | null = null;

/**
 * Pull, book, push. Booking sits between the two so a schedule another device
 * has already booked arrives first and isn't booked twice; `sync/apply.ts`
 * settles the race when both devices were offline anyway.
 */
export function syncNow(db: SQLiteDatabase, engine: SyncEngine = cloudKitEngine()): Promise<void> {
  running ??= cycle(db, engine).finally(() => {
    running = null;
  });
  return running;
}

async function cycle(db: SQLiteDatabase, engine: SyncEngine): Promise<void> {
  try {
    await pullAll(db, engine);
  } catch (problem) {
    if (!(problem instanceof CloudError) || problem.code !== 'zoneGone') throw problem;
    /* The user deleted the app's iCloud data (Settings → iCloud → Manage). This
       device still holds everything, so it becomes the copy iCloud starts from. */
    await ICloudSync?.ensureZone();
    await setMeta(db, CURSOR_KEY, null);
    await uploadAll(db, engine);
    await pullAll(db, engine);
  }
  await bookDueRecurring(db);
  await pushPending(db, engine);
}

async function pullAll(db: SQLiteDatabase, engine: SyncEngine): Promise<void> {
  let cursor = await getMeta(db, CURSOR_KEY);
  for (;;) {
    let page;
    try {
      page = await engine.pull(cursor);
    } catch (problem) {
      /* An expired token means "start over", which last-write-wins makes safe:
         rows this device already has at the same stamp are skipped. */
      if (problem instanceof CloudError && problem.code === 'tokenExpired' && cursor !== null) {
        cursor = null;
        continue;
      }
      throw problem;
    }

    let removals: Removal[] = [];
    const { changes, cursor: next } = page;
    await db.withTransactionAsync(async () => {
      removals = await applyRemote(db, changes);
      await setMeta(db, CURSOR_KEY, next);
    });
    if (removals.length > 0) {
      await engine.push(removals.map((removal) => ({ ...removal, op: 'delete', updatedAt: 0 })));
    }

    cursor = next;
    if (!page.more) return;
  }
}

async function pushPending(db: SQLiteDatabase, engine: SyncEngine): Promise<void> {
  for (;;) {
    const changes = await pendingChanges(db, 300);
    if (changes.length === 0) return;
    const { applied, refused } = await engine.push(changes);
    const upTo = acknowledgeable(changes, applied);
    if (upTo !== null) await acknowledge(db, upTo);
    if (refused) throw new CloudError(refused.message, refused.code);
    if (upTo === null) return; // nothing moved; don't spin
  }
}

/** Every row, live or soft-deleted — a deletion is a fact the server must hold too. */
async function uploadAll(db: SQLiteDatabase, engine: SyncEngine): Promise<void> {
  const changes: Change[] = [];
  for (const table of SYNCED_TABLES) {
    const rows = await db.getAllAsync<Record<string, unknown>>(`SELECT * FROM ${table}`);
    for (const row of rows) {
      changes.push({
        table,
        rowId: row.id as string,
        op: row.deleted_at == null ? 'upsert' : 'delete',
        updatedAt: row.updated_at as number,
        row,
      });
    }
  }
  const { refused } = await engine.push(changes);
  if (refused) throw new CloudError(refused.message, refused.code);
}

async function ensureAccount(): Promise<void> {
  const status = await ICloudSync?.accountStatus();
  if (status === 'available') return;
  throw new CloudError(
    status === 'noAccount'
      ? 'Sign in to iCloud in Settings to sync.'
      : 'iCloud isn’t available on this iPhone right now.',
    'noAccount',
  );
}

/** Whether the iCloud account already holds a budget, read from a fresh pull. */
async function remoteHasRows(engine: SyncEngine): Promise<{ has: boolean }> {
  const first = await engine.pull(null);
  return { has: first.changes.some((change) => change.row !== undefined) };
}

/**
 * Turns sync on. Three cases:
 *
 * - **This device has synced before** (it has a cursor): resume. The outbox kept
 *   every edit made while sync was off, and last-write-wins merges them, because
 *   both sides share the same row ids.
 * - **iCloud is empty:** this device's rows become iCloud's.
 * - **iCloud already holds another device's budget:** resolves `'remoteHasData'`
 *   and changes nothing. The two can't be merged — each device seeded its own
 *   categories and account under fresh ids, so a merge would list every
 *   category twice — and the caller asks whether to `adoptRemote` instead.
 */
export async function enableSync(
  db: SQLiteDatabase,
  engine: SyncEngine = cloudKitEngine(),
): Promise<'enabled' | 'remoteHasData'> {
  await ensureAccount();
  await ICloudSync?.ensureZone();

  if ((await getMeta(db, CURSOR_KEY)) === null) {
    if ((await remoteHasRows(engine)).has) return 'remoteHasData';
    /* Everything goes up from the tables themselves: the outbox only holds what
       changed since the last acknowledge, which on a fresh install is
       everything but is not promised to be. */
    const mark = await db.getFirstAsync<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM outbox');
    await uploadAll(db, engine);
    if (mark?.seq != null) await acknowledge(db, mark.seq);
  }

  await setMeta(db, ENABLED_KEY, '1');
  await syncNow(db, engine);
  return 'enabled';
}

/**
 * Replaces everything on this device with what iCloud holds, then syncs. For a
 * new iPhone (from onboarding's "Restore from iCloud") and for the
 * `'remoteHasData'` answer above. Resolves false when iCloud turned out empty,
 * having changed nothing.
 */
export async function adoptRemote(db: SQLiteDatabase, engine: SyncEngine = cloudKitEngine()): Promise<boolean> {
  await ensureAccount();
  await ICloudSync?.ensureZone();

  const changes: Change[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page = await engine.pull(cursor);
    changes.push(...page.changes);
    cursor = page.cursor;
    if (!page.more) break;
  }
  if (!changes.some((change) => change.row !== undefined)) return false;

  let removals: Removal[] = [];
  await db.withTransactionAsync(async () => {
    await db.execAsync('PRAGMA defer_foreign_keys = ON');
    /* Children first, though the deferral would forgive the order. A hard
       delete is right here, and the one place it is: these rows were never
       anyone's but this device's seed or its abandoned budget, and the
       outbox entries the triggers queue for them are dropped just below. */
    for (const table of [...SYNCED_TABLES].reverse()) await db.runAsync(`DELETE FROM ${table}`);
    removals = await applyRemote(db, changes);
    await db.runAsync('DELETE FROM outbox');
    await setMeta(db, CURSOR_KEY, cursor);
    await setMeta(db, ENABLED_KEY, '1');
  });
  if (removals.length > 0) {
    await engine.push(removals.map((removal) => ({ ...removal, op: 'delete', updatedAt: 0 })));
  }

  await syncNow(db, engine);
  return true;
}

/**
 * Stops syncing on this device. The cursor is kept, so turning it back on
 * resumes rather than asking to replace anything, and iCloud keeps its copy.
 */
export const disableSync = (db: SQLiteDatabase) => setMeta(db, ENABLED_KEY, '0');
