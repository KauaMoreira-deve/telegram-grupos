import express from 'express';
import { createGroupSubmission, getFooterCatalog, getGroupLikeStatus, getGroupsLikeStatus, getPublicCategories, getPublicGroupById, getPublicGroups, getPublicSettings, getPublicStats, getSitemap, getSubmissionCategories, registerGroupAccess, registerGroupLike, registerGroupView } from '../controllers/publicController.js';
import { createRateLimiter, validateNumericId } from '../middlewares/securityMiddleware.js';

const router = express.Router();
const submissionLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: 'Limite de envios atingido. Tente novamente mais tarde.',
});
const accessLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 30,
  message: 'Muitos acessos registrados. Aguarde um momento.',
});
const viewLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 120,
  message: 'Muitas visualizações registradas. Aguarde um momento.',
});
const likeLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 20,
  message: 'Muitas solicitações de curtida. Aguarde um momento.',
});

router.param('id', validateNumericId);
router.get('/sitemap.xml', getSitemap);
router.get('/groups', getPublicGroups);
router.get('/groups/:id', getPublicGroupById);
router.get('/categories', getPublicCategories);
router.get('/submission-categories', getSubmissionCategories);
router.get('/footer-catalog', getFooterCatalog);
router.get('/stats', getPublicStats);
router.get('/settings', getPublicSettings);
router.post('/groups/:id/access', accessLimiter, registerGroupAccess);
router.post('/groups/:id/view', viewLimiter, registerGroupView);
router.get('/like-status', getGroupsLikeStatus);
// Consulta individual mantida para páginas abertas antes do deploy da consulta em lote.
router.get('/groups/:id/like-status', getGroupLikeStatus);
router.post('/groups/:id/like', likeLimiter, registerGroupLike);
router.post('/group-submissions', submissionLimiter, createGroupSubmission);

export default router;
