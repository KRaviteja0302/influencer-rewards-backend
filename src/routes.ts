import { Router } from 'express';
import { submissionsRouter } from './modules/activities/routes';
import { adminRouter } from './modules/admin/routes';
import { authRouter } from './modules/auth/routes';
import { bannersRouter } from './modules/banners/routes';
import { campaignsRouter } from './modules/campaigns/routes';
import { evidenceRouter } from './modules/evidence/routes';
import { filesRouter } from './modules/files/routes';
import { influencersRouter } from './modules/influencers/routes';
import { notificationsRouter } from './modules/notifications/routes';
import { rewardsRouter } from './modules/rewards/routes';
import { supportRouter } from './modules/support/routes';
import { topupsRouter } from './modules/topups/routes';
import { campaignLinksRouter, linksRouter } from './modules/tracking/routes';
import { transactionsRouter } from './modules/transactions/routes';
import { usersRouter } from './modules/users/routes';
import { walletRouter } from './modules/wallet/routes';
import { websiteRouter } from './modules/website/routes';
import { withdrawalsRouter } from './modules/withdrawals/routes';

/** Everything under /api/v1 */
export const apiRouter = Router();

apiRouter.use('/auth', authRouter);
apiRouter.use('/users', usersRouter);
apiRouter.use('/influencers', influencersRouter);
apiRouter.use('/campaigns', campaignLinksRouter); // /campaigns/:id/links (before campaignsRouter's global auth is irrelevant: both authenticate)
apiRouter.use('/campaigns', campaignsRouter);
apiRouter.use('/links', linksRouter);
apiRouter.use('/submissions', submissionsRouter);
apiRouter.use('/evidence', evidenceRouter);
apiRouter.use('/wallet/transactions', transactionsRouter);
apiRouter.use('/wallet', topupsRouter);
apiRouter.use('/wallet', walletRouter);
apiRouter.use('/rewards', rewardsRouter);
apiRouter.use('/banners', bannersRouter);
apiRouter.use('/withdrawals', withdrawalsRouter);
apiRouter.use('/notifications', notificationsRouter);
apiRouter.use('/support', supportRouter);
apiRouter.use('/website', websiteRouter);
apiRouter.use('/files', filesRouter);
apiRouter.use('/admin', adminRouter);
