import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { authAttemptLimiter, otpIpLimiter, otpPhoneLimiter, pinStatusLimiter } from '../../middleware/rateLimit';
import { requirePermission } from '../../middleware/requirePermission';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import {
  adminPinRequestsQuery,
  fcmTokenBody,
  loginBody,
  logoutBody,
  otpRequestBody,
  otpVerifyBody,
  passwordBody,
  pinChangeBody,
  pinForgotBody,
  pinLoginBody,
  pinRequestIdParam,
  pinSetupBody,
  pinStatusBody,
  refreshBody,
  webDeleteRequestBody,
} from './schema';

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

// App login with mobile number + PIN. OTP above stays for when SMS is switched on.
authRouter.post('/pin/status', pinStatusLimiter, validate({ body: pinStatusBody }), asyncHandler(c.pinStatus));
authRouter.post('/pin/login', authAttemptLimiter, validate({ body: pinLoginBody }), asyncHandler(c.pinLogin));
authRouter.post('/pin/setup', authAttemptLimiter, validate({ body: pinSetupBody }), asyncHandler(c.pinSetup));
authRouter.post('/pin/forgot', otpIpLimiter, otpPhoneLimiter, validate({ body: pinForgotBody }), asyncHandler(c.pinForgot));
authRouter.put('/pin', authenticate, authAttemptLimiter, validate({ body: pinChangeBody }), asyncHandler(c.pinChange));

/** Mounted under /admin. */
export const pinAdminRouter = Router();
const usersPerm = requirePermission('USERS_MANAGE');
pinAdminRouter.get('/pin-requests', usersPerm, validate({ query: adminPinRequestsQuery }), asyncHandler(c.adminPinRequests));
pinAdminRouter.post('/pin-requests/:id/allow', usersPerm, validate({ params: pinRequestIdParam }), asyncHandler(c.allowPinRequest));
pinAdminRouter.post('/pin-requests/:id/reject', usersPerm, validate({ params: pinRequestIdParam }), asyncHandler(c.rejectPinRequest));
