import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { LoginBody, OtpRequestBody, OtpVerifyBody, PasswordBody, RefreshBody, WebDeleteRequestBody } from './schema';
import * as service from './service';

function meta(req: Request): service.ClientMeta {
  return { ip: req.ip ?? null, userAgent: req.get('user-agent') ?? null };
}

export async function otpRequest(req: Request, res: Response) {
  const { phone, purpose } = req.body as OtpRequestBody;
  ok(res, await service.requestOtp(phone, purpose));
}

export async function deleteRequest(req: Request, res: Response) {
  const { phone, code, reason } = req.body as WebDeleteRequestBody;
  ok(res, await service.requestDeletionByOtp(phone, code, reason, meta(req)));
}

export async function otpVerify(req: Request, res: Response) {
  const { phone, code, role } = req.body as OtpVerifyBody;
  ok(res, await service.verifyOtp(phone, code, role, meta(req)));
}

export async function login(req: Request, res: Response) {
  const { email, password } = req.body as LoginBody;
  ok(res, await service.login(email, password, meta(req)));
}

export async function refresh(req: Request, res: Response) {
  const { refreshToken } = req.body as RefreshBody;
  ok(res, await service.refresh(refreshToken, meta(req)));
}

export async function logout(req: Request, res: Response) {
  await service.logout(requireUser(req).id, (req.body as RefreshBody).refreshToken);
  ok(res, {});
}

export async function me(req: Request, res: Response) {
  ok(res, await service.me(requireUser(req).id));
}

export async function password(req: Request, res: Response) {
  const { currentPassword, newPassword } = req.body as PasswordBody;
  await service.changePassword(requireUser(req).id, currentPassword, newPassword, auditContext(req));
  ok(res, {});
}

export async function fcmToken(req: Request, res: Response) {
  await service.setFcmToken(requireUser(req).id, (req.body as { fcmToken: string }).fcmToken);
  ok(res, {});
}
