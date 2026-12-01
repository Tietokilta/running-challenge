import { Hono } from 'hono';
import { CHALLENGE_START, CHALLENGE_END } from './constants';
import { getStats } from './db';

const routes = new Hono();

routes.get('/stats', async (c) => {
  const stats = await getStats();
  return c.json({
    since: CHALLENGE_START.toISOString(),
    until: CHALLENGE_END.toISOString(),
    ...stats,
  });
});

export default routes;
