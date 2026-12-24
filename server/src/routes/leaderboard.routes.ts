import { Router } from 'express';
import { LeaderboardController } from '../controllers/leaderboard.controller.js';
import { optionalAuthenticate } from '../middleware/auth.middleware.js';

const router = Router();

router.get('/', optionalAuthenticate, LeaderboardController.getLeaderboard);

export default router;
