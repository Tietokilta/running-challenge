import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StravaApiError, type StravaActivity, type TokenSet } from './strava';
import {
  backfillAthlete,
  reconcileAthlete,
  runMaintenance,
  displayName,
  handleWebhookEvent,
  type AthleteRecord,
  type SyncDeps,
  type WebhookEvent,
} from './sync';

const NOW = new Date('2026-04-10T12:00:00Z');
// Strava's response to refreshing a revoked token.
const REVOKED_BODY =
  '{"message":"Bad Request","errors":[{"resource":"RefreshToken","field":"refresh_token","code":"invalid"}]}';

function athlete(overrides: Partial<AthleteRecord> = {}): AthleteRecord {
  return {
    id: 1,
    name: 'Kalle A.',
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: new Date(NOW.getTime() + 3600_000),
    ...overrides,
  };
}

function activity(overrides: Partial<StravaActivity> = {}): StravaActivity {
  return {
    id: 100,
    athlete: { id: 1 },
    distance: 5000,
    moving_time: 1500,
    sport_type: 'Run',
    start_date: '2026-04-10T06:00:00Z',
    ...overrides,
  };
}

function fakeDeps(
  opts: {
    athletes?: AthleteRecord[];
    activities?: Record<number, StravaActivity>;
    refresh?: (token: string) => Promise<TokenSet>;
  } = {},
) {
  const athletes = new Map((opts.athletes ?? []).map((a) => [a.id, a]));
  const remoteActivities = new Map(Object.entries(opts.activities ?? {}).map(([k, v]) => [Number(k), v]));
  const upserted: Array<{ stravaActivityId: number; athleteId: number; km: number }> = [];
  const deletedActivities: number[] = [];
  const deletedAthletes: number[] = [];
  const savedTokens: Array<{ athleteId: number; tokens: TokenSet }> = [];
  const usedTokens: string[] = [];
  // Stored activity id -> owning athlete, like the activities table.
  const stored = new Map<number, number>();
  let purged = 0;

  const deps: SyncDeps = {
    now: () => NOW,
    window: { start: new Date('2026-04-01T00:00:00Z'), end: new Date('2026-06-01T00:00:00Z') },
    // Returns a copy, like a database read, so callers cannot share state through it.
    findAthlete: async (id) => {
      const found = athletes.get(id);
      return found ? { ...found } : null;
    },
    saveTokens: async (athleteId, tokens) => {
      savedTokens.push({ athleteId, tokens });
      const current = athletes.get(athleteId);
      if (current) athletes.set(athleteId, { ...current, ...tokens });
    },
    deleteAthlete: async (id) => {
      deletedAthletes.push(id);
    },
    upsertActivity: async (record) => {
      upserted.push(record);
      stored.set(record.stravaActivityId, record.athleteId);
    },
    deleteActivity: async (id, athleteId) => {
      if (stored.get(id) !== athleteId) return;
      deletedActivities.push(id);
      stored.delete(id);
    },
    listStoredActivityIds: async (athleteId) =>
      [...stored].filter(([, owner]) => owner === athleteId).map(([id]) => id),
    listAthletes: async () => [...athletes.values()],
    purgeAllStravaData: async () => {
      purged++;
    },
    strava: {
      refreshTokens:
        opts.refresh ??
        (async () => ({
          accessToken: 'access-new',
          refreshToken: 'refresh-new',
          expiresAt: new Date(NOW.getTime() + 6 * 3600_000),
        })),
      getActivity: async (token, id) => {
        usedTokens.push(token);
        const found = remoteActivities.get(id);
        if (!found) throw new StravaApiError(404, 'Record Not Found');
        return found;
      },
      // Like Strava, `after` is exclusive.
      listActivitiesSince: async (token, after) => {
        usedTokens.push(token);
        return [...remoteActivities.values()].filter(
          (a) => a.start_date !== undefined && new Date(a.start_date) > after,
        );
      },
    },
  };
  return {
    deps,
    upserted,
    deletedActivities,
    deletedAthletes,
    savedTokens,
    usedTokens,
    stored,
    purgedCount: () => purged,
  };
}

function event(overrides: Partial<WebhookEvent>): WebhookEvent {
  return {
    object_type: 'activity',
    object_id: 100,
    aspect_type: 'create',
    owner_id: 1,
    subscription_id: 1,
    event_time: NOW.getTime() / 1000,
    ...overrides,
  };
}

test('displayName keeps first name and last initial only', () => {
  assert.equal(displayName('Kalle', 'Ahlström'), 'Kalle A.');
  assert.equal(displayName('Kalle', ''), 'Kalle');
  assert.equal(displayName(undefined, undefined), '?');
});

test('activity create fetches the activity and records it for the athlete', async () => {
  const f = fakeDeps({ athletes: [athlete()], activities: { 100: activity() } });
  await handleWebhookEvent(event({}), f.deps);
  assert.equal(f.upserted.length, 1);
  assert.deepEqual(
    { id: f.upserted[0].stravaActivityId, athlete: f.upserted[0].athleteId, km: f.upserted[0].km },
    { id: 100, athlete: 1, km: 5 },
  );
});

test('events for athletes who have not connected are ignored', async () => {
  const f = fakeDeps({ activities: { 100: activity() } });
  await handleWebhookEvent(event({}), f.deps);
  assert.equal(f.upserted.length, 0);
  assert.equal(f.usedTokens.length, 0);
});

test('an activity owned by someone else is not attributed to the event owner', async () => {
  const f = fakeDeps({ athletes: [athlete()], activities: { 100: activity({ athlete: { id: 2 } }) } });
  await handleWebhookEvent(event({}), f.deps);
  assert.equal(f.upserted.length, 0);
});

test('expired access token is refreshed and persisted before fetching', async () => {
  const f = fakeDeps({
    athletes: [athlete({ expiresAt: new Date(NOW.getTime() - 1000) })],
    activities: { 100: activity() },
  });
  await handleWebhookEvent(event({}), f.deps);
  assert.equal(f.savedTokens.length, 1);
  assert.deepEqual(f.usedTokens, ['access-new']);
  assert.equal(f.upserted.length, 1);
});

test('delete event removes the activity once Strava no longer returns it', async () => {
  const f = fakeDeps({ athletes: [athlete()] });
  f.stored.set(100, 1);
  await handleWebhookEvent(event({ aspect_type: 'delete' }), f.deps);
  assert.deepEqual(f.deletedActivities, [100]);
});

test('delete event for an activity that still exists keeps it', async () => {
  const f = fakeDeps({ athletes: [athlete()], activities: { 100: activity() } });
  await handleWebhookEvent(event({ aspect_type: 'delete' }), f.deps);
  assert.deepEqual(f.deletedActivities, []);
  assert.equal(f.upserted.length, 1);
});

test('update that makes the activity unreadable removes it', async () => {
  const f = fakeDeps({ athletes: [athlete()] });
  f.stored.set(100, 1);
  await handleWebhookEvent(event({ aspect_type: 'update', updates: { private: 'true' } }), f.deps);
  assert.deepEqual(f.deletedActivities, [100]);
});

test('deauthorization deletes the athlete when their tokens are revoked', async () => {
  const f = fakeDeps({
    athletes: [athlete()],
    refresh: async () => {
      throw new StravaApiError(400, REVOKED_BODY);
    },
  });
  await handleWebhookEvent(
    event({ object_type: 'athlete', object_id: 1, aspect_type: 'update', updates: { authorized: 'false' } }),
    f.deps,
  );
  assert.deepEqual(f.deletedAthletes, [1]);
});

test('deauthorization event is ignored while the athlete tokens still work', async () => {
  const f = fakeDeps({ athletes: [athlete()] });
  await handleWebhookEvent(
    event({ object_type: 'athlete', object_id: 1, aspect_type: 'update', updates: { authorized: 'false' } }),
    f.deps,
  );
  assert.deepEqual(f.deletedAthletes, []);
});

test('transient Strava errors do not delete anything', async () => {
  const f = fakeDeps({ athletes: [athlete()] });
  f.deps.strava.getActivity = async () => {
    throw new StravaApiError(503, 'Service Unavailable');
  };
  await assert.rejects(handleWebhookEvent(event({ aspect_type: 'delete' }), f.deps));
  assert.deepEqual(f.deletedActivities, []);
});

test('backfill records only the athlete own activities', async () => {
  const f = fakeDeps({
    athletes: [athlete()],
    activities: { 100: activity(), 101: activity({ id: 101, athlete: { id: 2 } }) },
  });
  await backfillAthlete(athlete(), f.deps);
  assert.deepEqual(
    f.upserted.map((r) => r.stravaActivityId),
    [100],
  );
});

test('only the fields needed for the leaderboard are stored', async () => {
  const f = fakeDeps({
    athletes: [athlete()],
    activities: { 100: activity({ name: 'Morning run', map: { summary_polyline: 'abc' } }) },
  });
  await handleWebhookEvent(event({}), f.deps);
  assert.deepEqual(Object.keys(f.upserted[0]).sort(), [
    'athleteId',
    'athleteName',
    'km',
    'sportType',
    'startDate',
    'stravaActivityId',
  ]);
});

test('activities outside the challenge window are not stored, and are removed if they were', async () => {
  const f = fakeDeps({
    athletes: [athlete()],
    activities: { 100: activity({ start_date: '2026-03-31T20:00:00Z' }) },
  });
  f.stored.set(100, 1);
  await handleWebhookEvent(event({ aspect_type: 'update' }), f.deps);
  assert.equal(f.upserted.length, 0);
  assert.deepEqual(f.deletedActivities, [100]);
});

test('reconcile removes stored activities that Strava no longer lists', async () => {
  const f = fakeDeps({ athletes: [athlete()], activities: { 100: activity() } });
  f.stored.set(100, 1);
  f.stored.set(555, 1);
  f.stored.set(777, 2);
  await reconcileAthlete(athlete(), f.deps);
  assert.deepEqual(f.deletedActivities, [555]);
  assert.deepEqual([...f.stored.keys()].sort(), [100, 777]);
});

test('maintenance reconciles every athlete even if one fails', async () => {
  const f = fakeDeps({
    athletes: [athlete({ id: 1 }), athlete({ id: 2, accessToken: 'access-2' })],
    activities: { 100: activity() },
  });
  const list = f.deps.strava.listActivitiesSince;
  f.deps.strava.listActivitiesSince = async (token, since) => {
    if (token === 'access-1') throw new StravaApiError(503, 'Service Unavailable');
    return list(token, since);
  };
  await runMaintenance(f.deps, new Date('2026-05-01T00:00:00Z'));
  assert.deepEqual(f.usedTokens, ['access-2']);
  assert.equal(f.purgedCount(), 0);
});

test('maintenance purges all Strava data after the retention deadline', async () => {
  const f = fakeDeps({ athletes: [athlete()], activities: { 100: activity() } });
  await runMaintenance(f.deps, new Date('2026-06-08T00:00:01Z'));
  assert.equal(f.purgedCount(), 1);
  assert.equal(f.usedTokens.length, 0);
});

test('a rejected app credential is not mistaken for a revoked athlete', async () => {
  const f = fakeDeps({
    athletes: [athlete({ expiresAt: new Date(NOW.getTime() - 1000) })],
    refresh: async () => {
      throw new StravaApiError(
        401,
        '{"message":"Authorization Error","errors":[{"resource":"Application","field":"","code":"invalid"}]}',
      );
    },
  });
  await assert.rejects(handleWebhookEvent(event({}), f.deps));
  assert.deepEqual(f.deletedAthletes, []);
});

test('a forged event cannot delete another athlete activity', async () => {
  // Athlete 1 cannot read athlete 2's activity 200, so Strava answers 404 for athlete 1.
  const f = fakeDeps({ athletes: [athlete({ id: 1 }), athlete({ id: 2 })] });
  f.stored.set(200, 2);
  await handleWebhookEvent(event({ aspect_type: 'delete', object_id: 200, owner_id: 1 }), f.deps);
  assert.deepEqual(f.deletedActivities, []);
  assert.equal(f.stored.get(200), 2);
});

test('concurrent events refresh an expiring token once and do not treat rotation as revocation', async () => {
  // Strava rotates the refresh token: reusing the old one is rejected like a revoked token.
  let current = 'refresh-1';
  let refreshCalls = 0;
  const f = fakeDeps({
    athletes: [athlete({ expiresAt: new Date(NOW.getTime() - 1000) })],
    activities: { 100: activity(), 101: activity({ id: 101 }) },
    refresh: async (token) => {
      refreshCalls++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (token !== current) throw new StravaApiError(400, REVOKED_BODY);
      current = `refresh-${refreshCalls + 1}`;
      return { accessToken: 'access-new', refreshToken: current, expiresAt: new Date(NOW.getTime() + 6 * 3600_000) };
    },
  });
  await Promise.all([
    handleWebhookEvent(event({ object_id: 100 }), f.deps),
    handleWebhookEvent(event({ object_id: 101 }), f.deps),
  ]);
  assert.deepEqual(f.deletedAthletes, []);
  assert.equal(refreshCalls, 1);
  assert.deepEqual(f.upserted.map((r) => r.stravaActivityId).sort(), [100, 101]);
});

test('a refresh rejected because another process already rotated the token keeps the athlete', async () => {
  const f = fakeDeps({
    athletes: [athlete({ expiresAt: new Date(NOW.getTime() - 1000) })],
    activities: { 100: activity() },
  });
  f.deps.strava.refreshTokens = async () => {
    // Another instance refreshed and stored new tokens just before this one tried.
    await f.deps.saveTokens(1, {
      accessToken: 'access-other',
      refreshToken: 'refresh-other',
      expiresAt: new Date(NOW.getTime() + 6 * 3600_000),
    });
    throw new StravaApiError(400, REVOKED_BODY);
  };
  await handleWebhookEvent(event({}), f.deps);
  assert.deepEqual(f.deletedAthletes, []);
  assert.deepEqual(f.usedTokens, ['access-other']);
});

test('backfill includes an activity that starts exactly at the challenge start', async () => {
  const f = fakeDeps({
    athletes: [athlete()],
    activities: { 100: activity({ start_date: '2026-04-01T00:00:00Z' }) },
  });
  await backfillAthlete(athlete(), f.deps);
  assert.deepEqual(
    f.upserted.map((r) => r.stravaActivityId),
    [100],
  );
});

test('rotated tokens that could not be saved are reused instead of refreshing with the old token', async () => {
  // Strava rotates the refresh token: after a successful refresh the old one is rejected.
  let current = 'refresh-1';
  let refreshCalls = 0;
  const f = fakeDeps({
    athletes: [athlete({ expiresAt: new Date(NOW.getTime() - 1000) })],
    activities: { 100: activity() },
    refresh: async (token) => {
      refreshCalls++;
      if (token !== current) throw new StravaApiError(400, REVOKED_BODY);
      current = 'refresh-2';
      return { accessToken: 'access-2', refreshToken: current, expiresAt: new Date(NOW.getTime() + 6 * 3600_000) };
    },
  });
  const save = f.deps.saveTokens;
  let saveFailures = 1;
  f.deps.saveTokens = async (id, tokens) => {
    if (saveFailures-- > 0) throw new Error('connection terminated');
    await save(id, tokens);
  };
  await assert.rejects(handleWebhookEvent(event({}), f.deps), /connection terminated/);
  // The retry reads the athlete again from the database, which still has the old token.
  await handleWebhookEvent(event({}), f.deps);
  assert.deepEqual(f.deletedAthletes, []);
  assert.equal(refreshCalls, 1);
  assert.equal(f.savedTokens.at(-1)?.tokens.refreshToken, 'refresh-2');
  assert.deepEqual(f.usedTokens, ['access-2']);
  assert.equal(f.upserted.length, 1);
});
