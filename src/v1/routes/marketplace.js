const express = require('express');
const router = express.Router();
const MarketplaceVendorComplianceController = require('../controllers/marketplace-vendor-compliance-controller');
const MarketplaceVendorBankDetailController = require('../controllers/marketplace-vendor-bank-detail-controller');
const CoordinatorComplianceUpload = require('../../middleware/coordinator-compliance-upload');
const {
  MarketplaceController: Controller,
  MarketplaceTicketController: TicketController,
  MarketplaceTicketStaffController: TicketStaffController,
  EventVendorController,
} = require('../controllers');
const { validate, MarketplaceValidation: Validation, UserValidation } = require('../validations');
const { allowedTo } = require('../../middleware/allow-route');
const MarketplaceUpload = require('../../middleware/marketplace-upload');

router.get('/event-vendor/profile', allowedTo(['VENDOR']), EventVendorController.getProfile);
router.put('/event-vendor/profile', allowedTo(['VENDOR']), EventVendorController.saveProfile);
router.post('/event-vendor/profile/submit', allowedTo(['VENDOR']), EventVendorController.submitProfile);
router.get('/event-vendor/payment-details', allowedTo(['VENDOR']), MarketplaceVendorBankDetailController.get);
router.post(
  '/event-vendor/payment-details',
  allowedTo(['VENDOR']),
  validate(UserValidation.bankDetail),
  MarketplaceVendorBankDetailController.save,
);
router.get('/event-vendor/compliance', allowedTo(['VENDOR']), MarketplaceVendorComplianceController.status);
router.put('/event-vendor/compliance/profile', allowedTo(['VENDOR']), MarketplaceVendorComplianceController.saveProfile);
router.post('/event-vendor/compliance/documents', allowedTo(['VENDOR']), CoordinatorComplianceUpload.single(), MarketplaceVendorComplianceController.uploadDocument);
router.post('/event-vendor/compliance/ocr', allowedTo(['VENDOR']), MarketplaceVendorComplianceController.submitDocumentsForOcr);
router.post('/event-vendor/compliance/verification', allowedTo(['VENDOR']), MarketplaceVendorComplianceController.startExternalVerification);
router.post('/event-vendor/compliance/w9/signing', allowedTo(['VENDOR']), MarketplaceVendorComplianceController.startW9Signing);
router.post('/event-vendor/compliance/w9/complete', allowedTo(['VENDOR']), MarketplaceVendorComplianceController.completeW9Signing);
router.get('/event-vendor/photos', allowedTo(['VENDOR']), EventVendorController.listPhotos);
router.post('/event-vendor/photos', allowedTo(['VENDOR']), MarketplaceUpload.single(), EventVendorController.uploadPhoto);
router.post('/event-vendor/photos/:photoId/replace', allowedTo(['VENDOR']), MarketplaceUpload.single(), EventVendorController.replacePhoto);
router.post('/event-vendor/application-photos', allowedTo(['VENDOR']), MarketplaceUpload.single(), EventVendorController.uploadApplicationPhoto);
router.delete('/event-vendor/application-photos/:photoId', allowedTo(['VENDOR']), EventVendorController.removeApplicationPhoto);
router.post('/event-vendor/logo', allowedTo(['VENDOR']), MarketplaceUpload.single(), EventVendorController.uploadLogo);
router.delete('/event-vendor/photos/:photoId', allowedTo(['VENDOR']), EventVendorController.removePhoto);
router.get('/event-vendor/events', allowedTo(['VENDOR']), EventVendorController.eligibleEvents);
router.post('/event-vendor/events/:eventId/applications', allowedTo(['VENDOR']), EventVendorController.submitApplication);
router.get('/event-vendor/applications/my', allowedTo(['VENDOR']), EventVendorController.myApplications);
router.patch('/event-vendor/applications/:applicationId/withdraw', allowedTo(['VENDOR']), EventVendorController.withdrawApplication);
router.post('/event-vendor/tap-to-pay/activation-code', allowedTo(['VENDOR']), EventVendorController.createTapToPayActivationCode);
router.put('/event-vendor/tap-to-pay/terminal', allowedTo(['VENDOR']), EventVendorController.registerTapToPayTerminal);
router.get('/event-vendor/tap-to-pay/terminal-status', allowedTo(['VENDOR']), EventVendorController.getTapToPayTerminalStatus);
router.post('/event-vendor/general-purchases/prepare', allowedTo(['VENDOR']), EventVendorController.prepareGeneralPurchase);
router.post('/event-vendor/general-purchases/:purchaseId/complete', allowedTo(['VENDOR']), EventVendorController.completeGeneralPurchase);
router.post('/event-vendor/general-purchases/:purchaseId/cancel', allowedTo(['VENDOR']), EventVendorController.cancelGeneralPurchase);
router.post('/event-vendor/general-purchases/:purchaseId/refund', allowedTo(['VENDOR']), EventVendorController.refundGeneralPurchase);
router.get('/event-vendor/general-purchases', allowedTo(['VENDOR']), EventVendorController.listGeneralPurchases);
router.post('/event-vendor/applications/:applicationId/award', allowedTo(['CUSTOMER']), EventVendorController.awardApplication);
router.patch('/event-vendor/applications/:applicationId/not-select', allowedTo(['CUSTOMER']), EventVendorController.declineApplication);
router.post(
  '/event-vendor/applications/:applicationId/revoke',
  allowedTo(['CUSTOMER']),
  validate(Validation.revokeAward),
  EventVendorController.revokeApplicationAward
);
router.get('/event-vendor/events/:eventId/applications', allowedTo(['CUSTOMER']), EventVendorController.eventApplications);
router.get('/admin/event-vendors', allowedTo(['SUPER_ADMIN']), EventVendorController.adminListProfiles);
router.get('/admin/event-vendors/:profileId', allowedTo(['SUPER_ADMIN']), EventVendorController.adminGetProfile);
router.post(
  '/admin/event-vendors/:profileId/convert-to-food-vendor',
  allowedTo(['SUPER_ADMIN']),
  validate(Validation.convertMarketplaceVendorToFoodVendor),
  EventVendorController.adminConvertToFoodVendor
);
router.put('/admin/event-vendors/:profileId/review', allowedTo(['SUPER_ADMIN']), EventVendorController.adminReviewProfile);
router.patch('/admin/event-vendors/:profileId/tap-to-pay-terminals/:terminalId', allowedTo(['SUPER_ADMIN']), EventVendorController.adminUpdateTapToPayTerminal);

router.post(
  '/events',
  allowedTo(['CUSTOMER']),
  validate(Validation.createEvent),
  Controller.createEvent
);

router.post(
  '/repository/events',
  allowedTo(['SUPER_ADMIN']),
  validate(Validation.adminCreateEvent),
  Controller.adminCreateEvent
);

router.put(
  '/events/:eventId',
  allowedTo(['CUSTOMER']),
  validate(Validation.updateEvent),
  Controller.updateEvent
);

router.delete(
  '/events/:eventId',
  allowedTo(['CUSTOMER']),
  Controller.deleteDraftEvent
);

router.post(
  '/events/:eventId/reopen',
  allowedTo(['CUSTOMER']),
  validate(Validation.reopenEvent),
  Controller.reopenEvent
);

router.post(
  '/events/:eventId/close',
  allowedTo(['CUSTOMER']),
  validate(Validation.closeEvent),
  Controller.closeEvent
);

router.post(
  '/repository/events/:eventId/close',
  allowedTo(['SUPER_ADMIN']),
  validate(Validation.closeEvent),
  Controller.adminCloseEvent
);

router.post(
  '/repository/events/:eventId/reopen',
  allowedTo(['SUPER_ADMIN']),
  validate(Validation.reopenEvent),
  Controller.adminReopenEvent
);

router.get(
  '/events/my',
  allowedTo(['CUSTOMER']),
  Controller.myEvents
);

router.post(
  '/events/:eventId/tickets/checkout',
  allowedTo(['CUSTOMER']),
  validate(Validation.checkoutTickets),
  TicketController.checkout
);

router.get(
  '/tickets/my',
  allowedTo(['CUSTOMER']),
  TicketController.myTickets
);

router.post(
  '/events/:eventId/tax-exemption-certificate',
  allowedTo(['CUSTOMER']),
  MarketplaceUpload.single(),
  TicketController.uploadExemptionCertificate
);

router.post(
  '/events/:eventId/tickets/quote',
  allowedTo(['CUSTOMER']),
  validate(Validation.quoteTickets),
  TicketController.quote
);

router.post(
  '/events/:eventId/tickets/validate',
  allowedTo(['CUSTOMER']),
  validate(Validation.validateTicket),
  TicketController.validateTicket
);

router.post(
  '/events/:eventId/tickets/close-scanner',
  allowedTo(['CUSTOMER']),
  TicketController.closeScanner
);

router.post(
  '/events/:eventId/tickets/close-sales',
  allowedTo(['CUSTOMER']),
  TicketController.closeTicketSales
);

router.post(
  '/events/:eventId/tickets/share-link',
  allowedTo(['CUSTOMER']),
  TicketController.createTicketShareLink
);

router.post(
  '/events/:eventId/share-link',
  allowedTo(['CUSTOMER']),
  TicketController.createEventShareLink
);

router.get(
  '/events/:eventId/tickets/summary',
  allowedTo(['CUSTOMER']),
  TicketController.coordinatorTicketSummary
);

router.post(
  '/events/:eventId/tickets/scanner-session',
  allowedTo(['CUSTOMER']),
  TicketController.createScannerSession
);

router.get('/events/:eventId/ticket-staff', allowedTo(['CUSTOMER']), TicketStaffController.listForEvent);
router.post('/events/:eventId/ticket-staff', allowedTo(['CUSTOMER']), TicketStaffController.assign);
router.post('/ticket-staff/:assignmentId/resend', allowedTo(['CUSTOMER']), TicketStaffController.resend);
router.post('/ticket-staff/:assignmentId/revoke', allowedTo(['CUSTOMER']), TicketStaffController.revoke);
router.get('/ticket-staff/my', allowedTo(['CUSTOMER']), TicketStaffController.myInvitations);
router.post('/ticket-staff/:assignmentId/respond', allowedTo(['CUSTOMER']), TicketStaffController.respond);
router.post('/ticket-staff/:assignmentId/scanner-session', allowedTo(['CUSTOMER']), TicketStaffController.createScannerSession);
router.get('/admin/ticket-staff', allowedTo(['SUPER_ADMIN']), TicketStaffController.adminList);
router.post('/admin/events/:eventId/ticket-staff', allowedTo(['SUPER_ADMIN']), TicketStaffController.adminAssign);
router.post('/admin/ticket-staff/:assignmentId/resend', allowedTo(['SUPER_ADMIN']), TicketStaffController.adminResend);
router.post('/admin/ticket-staff/:assignmentId/revoke', allowedTo(['SUPER_ADMIN']), TicketStaffController.adminRevoke);

router.post(
  '/events/:eventId/tickets/cancel-event',
  allowedTo(['CUSTOMER']),
  validate(Validation.cancelTicketedEvent),
  TicketController.cancelEventAndRefundTickets
);

router.get(
  '/events/open',
  allowedTo(['VENDOR']),
  validate(Validation.openEvents),
  Controller.getOpenEvents
);

router.get(
  '/notifications/summary',
  allowedTo(['VENDOR']),
  Controller.vendorNotificationSummary
);
router.post(
  '/notifications/acknowledge',
  allowedTo(['VENDOR']),
  validate(Validation.acknowledgeVendorNotifications),
  Controller.acknowledgeVendorNotifications
);

router.get(
  '/repository/files',
  allowedTo(['CUSTOMER', 'VENDOR', 'SUPER_ADMIN']),
  validate(Validation.repositoryFiles),
  Controller.repositoryFiles
);

router.get(
  '/repository/events',
  allowedTo(['SUPER_ADMIN']),
  validate(Validation.adminMarketplaceEvents),
  Controller.adminMarketplaceEvents
);

router.get(
  '/repository/events/new-draft',
  allowedTo(['SUPER_ADMIN']),
  Controller.adminNewEventDraft
);

router.get(
  '/repository/tax-exemptions',
  allowedTo(['SUPER_ADMIN']),
  TicketController.adminListTaxExemptions
);

router.patch(
  '/repository/tax-exemptions/:eventId/review',
  allowedTo(['SUPER_ADMIN']),
  validate(Validation.reviewTaxExemption),
  TicketController.adminReviewTaxExemption
);

router.patch(
  '/repository/events/:eventId',
  allowedTo(['SUPER_ADMIN']),
  validate(Validation.adminUpdateEvent),
  Controller.adminUpdateEvent
);

router.get(
  '/repository/events/:eventId/submissions/:submissionType/:submissionId',
  allowedTo(['SUPER_ADMIN']),
  validate(Validation.adminMarketplaceSubmission),
  Controller.adminMarketplaceSubmission
);

router.patch(
  '/repository/events/:eventId/submissions/:submissionType/:submissionId',
  allowedTo(['SUPER_ADMIN']),
  validate(Validation.adminUpdateMarketplaceSubmission),
  Controller.adminUpdateMarketplaceSubmission
);

router.post(
  '/repository/events/:eventId/submissions/:submissionType/:submissionId/actions',
  allowedTo(['SUPER_ADMIN']),
  validate(Validation.adminMarketplaceSubmissionAction),
  Controller.adminMarketplaceSubmissionAction
);

router.post(
  '/repository/events/:eventId/submissions/:submissionType/:submissionId/attachments/:attachmentId/replace',
  allowedTo(['SUPER_ADMIN']),
  MarketplaceUpload.single(),
  validate(Validation.adminReplaceMarketplaceSubmissionAttachment),
  Controller.adminReplaceMarketplaceSubmissionAttachment
);

router.post(
  '/repository/events/:eventId/award',
  allowedTo(['SUPER_ADMIN']),
  validate(Validation.awardBids),
  Controller.adminAwardBids
);

router.get(
  '/repository/files/:attachmentId/access',
  allowedTo(['CUSTOMER', 'VENDOR', 'SUPER_ADMIN']),
  Controller.repositoryFileAccess
);

router.post(
  '/vendor-agreements/signing',
  allowedTo(['VENDOR']),
  validate(Validation.startVendorAgreementSigning),
  Controller.startVendorAgreementSigning
);

router.post(
  '/vendor-agreements/:agreementId/return',
  allowedTo(['VENDOR']),
  validate(Validation.vendorAgreementReturn),
  Controller.vendorAgreementReturn
);

router.patch(
  '/repository/files/:attachmentId/status',
  allowedTo(['CUSTOMER', 'VENDOR', 'SUPER_ADMIN']),
  validate(Validation.updateRepositoryFileStatus),
  Controller.updateRepositoryFileStatus
);

router.get(
  '/payments',
  allowedTo(['SUPER_ADMIN']),
  validate(Validation.adminMarketplacePayments),
  Controller.adminMarketplacePayments
);

router.get(
  '/payments/:paymentId',
  allowedTo(['CUSTOMER', 'VENDOR', 'SUPER_ADMIN']),
  Controller.getPayment
);

router.post(
  '/payments/:paymentId/checkout',
  allowedTo(['CUSTOMER', 'VENDOR']),
  validate(Validation.checkoutPayment),
  Controller.checkoutPayment
);

router.patch(
  '/payments/:paymentId/tip',
  allowedTo(['CUSTOMER', 'VENDOR']),
  validate(Validation.updateFinalPaymentTip),
  Controller.updateFinalPaymentTip
);

router.post(
  '/payments/:paymentId/call',
  allowedTo(['CUSTOMER', 'VENDOR']),
  Controller.initiateCallPayment
);

router.post(
  '/payments/:paymentId/admin-mark-paid',
  allowedTo(['SUPER_ADMIN']),
  validate(Validation.adminMarkPaymentPaid),
  Controller.adminMarkPaymentPaid
);

router.get(
  '/events/:eventId',
  allowedTo(['CUSTOMER', 'VENDOR', 'SUPER_ADMIN']),
  Controller.getEvent
);

router.get(
  '/events/:eventId/questions',
  allowedTo(['CUSTOMER', 'VENDOR', 'SUPER_ADMIN']),
  Controller.getEventQuestions
);

router.post(
  '/events/:eventId/questions',
  allowedTo(['CUSTOMER', 'VENDOR']),
  validate(Validation.askEventQuestion),
  Controller.askEventQuestion
);

router.post(
  '/events/:eventId/questions/:questionId/answer',
  allowedTo(['CUSTOMER', 'SUPER_ADMIN']),
  validate(Validation.answerEventQuestion),
  Controller.answerEventQuestion
);

router.patch(
  '/events/:eventId/questions/:questionId/status',
  allowedTo(['CUSTOMER', 'SUPER_ADMIN']),
  validate(Validation.updateEventQuestionStatus),
  Controller.updateEventQuestionStatus
);

router.get(
  '/events/:eventId/bids',
  allowedTo(['CUSTOMER']),
  Controller.getEventBids
);

router.get(
  '/events/:eventId/award-amendments',
  allowedTo(['CUSTOMER', 'VENDOR', 'SUPER_ADMIN']),
  Controller.listAwardAmendments
);

router.patch(
  '/events/:eventId/award-amendments/vip-guest-count',
  allowedTo(['CUSTOMER']),
  validate(Validation.updateAwardedVipGuestCount),
  Controller.updateAwardedVipGuestCount
);

router.post(
  '/award-amendments/:amendmentId/respond',
  allowedTo(['VENDOR']),
  Controller.respondToAwardAmendment
);

router.post(
  '/award-amendments/:amendmentId/accept',
  allowedTo(['CUSTOMER', 'SUPER_ADMIN']),
  Controller.acceptAwardAmendment
);

router.post(
  '/award-amendments/:amendmentId/reject',
  allowedTo(['CUSTOMER', 'SUPER_ADMIN']),
  Controller.rejectAwardAmendment
);

router.post(
  '/events/:eventId/bids',
  allowedTo(['VENDOR']),
  validate(Validation.submitBid),
  Controller.submitBid
);

router.post(
  '/events/:eventId/applications',
  allowedTo(['VENDOR']),
  validate(Validation.submitApplication),
  Controller.submitApplication
);

router.post(
  '/events/:eventId/award',
  allowedTo(['CUSTOMER']),
  validate(Validation.awardBids),
  Controller.awardBids
);

router.post(
  '/events/:eventId/applications/:applicationId/accept',
  allowedTo(['CUSTOMER']),
  validate(Validation.acceptApplication),
  Controller.acceptApplication
);

router.post(
  '/events/:eventId/awards/:bidId/revoke',
  allowedTo(['CUSTOMER']),
  validate(Validation.revokeAward),
  Controller.revokeAward
);

router.post(
  '/events/:eventId/applications/:applicationId/revoke',
  allowedTo(['CUSTOMER']),
  validate(Validation.revokeAward),
  Controller.revokeApplicationAward
);

router.post(
  '/events/:eventId/final-payment',
  allowedTo(['CUSTOMER', 'VENDOR']),
  validate(Validation.createFinalEventPayment),
  Controller.createFinalEventPayment
);

router.patch(
  '/events/:eventId/status',
  allowedTo(['SUPER_ADMIN']),
  validate(Validation.updateEventStatus),
  Controller.updateEventStatus
);

router.post(
  '/events/:eventId/images',
  allowedTo(['CUSTOMER', 'SUPER_ADMIN']),
  MarketplaceUpload.single(),
  Controller.addEventImage
);

router.delete(
  '/events/:eventId/images/:imageId',
  allowedTo(['CUSTOMER', 'SUPER_ADMIN']),
  Controller.deleteEventImage
);

router.post(
  '/bids/:bidId/attachments',
  allowedTo(['VENDOR']),
  MarketplaceUpload.single(),
  validate(Validation.uploadBidAttachment),
  Controller.addBidAttachment
);

router.post(
  '/applications/:applicationId/attachments',
  allowedTo(['VENDOR']),
  MarketplaceUpload.single(),
  validate(Validation.uploadApplicationAttachment),
  Controller.addApplicationAttachment
);

router.post(
  '/applications/:applicationId/vendor-fee-payment',
  allowedTo(['VENDOR']),
  Controller.createApplicationVendorFeePayment
);

router.delete(
  '/bids/:bidId/attachments/:attachmentId',
  allowedTo(['VENDOR']),
  Controller.deleteBidAttachment
);

router.delete(
  '/bids/:bidId',
  allowedTo(['VENDOR']),
  Controller.deleteDraftBid
);

router.patch(
  '/bids/:bidId/withdraw',
  allowedTo(['VENDOR']),
  Controller.withdrawBid
);
router.patch('/bids/:bidId/not-select', allowedTo(['CUSTOMER']), Controller.declineBid);

router.delete(
  '/applications/:applicationId/attachments/:attachmentId',
  allowedTo(['VENDOR']),
  Controller.deleteApplicationAttachment
);

router.delete(
  '/applications/:applicationId',
  allowedTo(['VENDOR']),
  Controller.deleteDraftApplication
);

router.patch(
  '/applications/:applicationId/withdraw',
  allowedTo(['VENDOR']),
  Controller.withdrawApplication
);
router.patch('/applications/:applicationId/not-select', allowedTo(['CUSTOMER']), Controller.declineApplication);

router.get(
  '/bids/my',
  allowedTo(['VENDOR']),
  Controller.myBids
);

router.get(
  '/applications/my',
  allowedTo(['VENDOR']),
  Controller.myApplications
);

router.get(
  '/bids/awarded',
  allowedTo(['VENDOR']),
  Controller.awardedBids
);

module.exports = router;
