import { Router } from 'express';
import { AuthController } from '../controllers/auth.controller.js';
import { authenticate, optionalAuthenticate } from '../middleware/auth.middleware.js';
import {
  authLimiter,
  passwordResetLimiter,
  passwordResetVerifyLimiter,
} from '../middleware/rateLimiter.js';

const router = Router();

router.post('/register', authLimiter, AuthController.registerIndividual);
router.post('/register/individual', authLimiter, AuthController.registerIndividual);
router.post('/login', authLimiter, AuthController.login);
router.post('/logout-other-device', authLimiter, AuthController.logoutOtherDevice);
router.post('/forgot-password', passwordResetLimiter, AuthController.forgotPassword);
router.get('/reset-password/verify', passwordResetVerifyLimiter, AuthController.verifyResetToken);
router.post('/reset-password', passwordResetVerifyLimiter, AuthController.resetPassword);
router.get('/me', authenticate, AuthController.me);
router.post('/logout', optionalAuthenticate, AuthController.logout);

export default router;
