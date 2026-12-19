import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { authAttemptLimiter, otpIpLimiter, otpPhoneLimiter } from '../../middleware/rateLimit';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { fcmTokenBody, loginBody, logoutBody, otpRequestBody, otpVerifyBody, passwordBody, refreshBody, webDeleteRequestBody } from './schema';

export const authRouter = Router();

authRouter.post('/otp/request', otpIpLimiter, otpPhoneLimiter, validate({ body: otpRequestBody }), asyncHandler(c.otpRequest));
authRouter.post('/otp/verify', authAttemptLimiter, validate({ body: otpVerifyBody }), asyncHandler(c.otpVerify));
authRouter.post('/delete-request', authAttemptLimiter, validate({ body: webDeleteRequestBody }), asyncHandler(c.deleteRequest));
authRouter.post('/login', authAttemptLimiter, validate({ body: loginBody }), asyncHandler(c.login));
authRouter.post('/refresh', authAttemptLimiter, validate({ body: refreshBody }), asyncHandler(c.refresh));
authRouter.post('/logout', authenticate, validate({ body: logoutBody }), asyncHandler(c.logout));
authRouter.get('/me', authenticate, asyncHandler(c.me));
authRouter.put('/password', authenticate, validate({ body: passwordBody }), asyncHandler(c.password));
authRouter.put('/fcm-token', authenticate, validate({ body: fcmTokenBody }), asyncHandler(c.fcmToken));
