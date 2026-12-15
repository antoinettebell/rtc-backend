const VENDOR_PLAN_TIERS = {
  SUB_MARKETPLACE_VENDOR: {
    name: '🎪 Merchandise & Service Vendors ONLY',
    titleColor: '#0F766E',
    rate: 3.5,
    rateType: 'AWARD_CHECKOUT',
    isPopular: false,
    payoutTimingLabel: '3-day payout',
    details: [
      '⚠️ Merchandise & Service Vendors ONLY — not for food vendors, food trucks, or caterers',
      '🎪 Apply to festivals, fairs, expos, and community events',
      '📝 Submit event applications and bids directly through the app',
      '👤 Business profile',
      '🌐 Up to 2 website/social media links',
      '🖼️ Business logo',
      '📸 Photo gallery (up to 10 photos)',
      'Tap to Pay / General Purchase Checkout',
      '3-day payouts',
      '3.5% processing fee',
    ],
    capabilities: {
      vendorSubtype: 'EVENT_VENDOR',
      payoutTiming: 'THREE_DAY',
      eventVendorOnly: true,
      awardCheckoutFeeRate: 3.5,
      eventMarketplace: true,
      deliveryAcceptance: false,
      employeeLogin: false,
      employeeWalkUpPos: false,
      walkUpPosPaymentMethods: [],
      tapToPay: true,
      generalPurchaseCheckout: true,
      multipleTruckUnits: false,
      maxSocialMediaLinks: 2,
      maxGalleryPhotos: 10,
      newDishHighlight: false,
    },
  },
  SUB_BASIC: {
    name: 'Basic',
    titleColor: '#FC7B03',
    rate: 3.5,
    rateType: '',
    isPopular: true,
    payoutTimingLabel: '3-day payout',
    details: [
      'Delivery/Pickup Ordering Fulfillment',
      'Bluetooth Order/Receipt Printing',
      'Sales Tax Reporting',
      '1 media/social link',
      '3-day payouts',
      'Walk-Up Payment Acceptance (Cash/Tap to Pay, Vendor Only)',
    ],
    capabilities: {
      payoutTiming: 'THREE_DAY',
      deliveryAcceptance: true,
      walkUpPos: true,
      employeeLogin: false,
      employeeWalkUpPos: false,
      walkUpPosPaymentMethods: ['CASH', 'TAP_TO_PAY'],
      tapToPay: true,
      eventMarketplace: false,
      multipleTruckUnits: false,
      maxSocialMediaLinks: 1,
      newDishHighlight: false,
    },
  },
  SUB_PLATINUM: {
    name: 'Platinum',
    titleColor: '#AF52DE',
    rate: 4.5,
    rateType: '',
    isPopular: false,
    payoutTimingLabel: '2-day payout',
    details: [
      'Delivery/Pickup Ordering Fulfillment',
      'Bluetooth Order/Receipt Printing',
      'Sales Tax Reporting',
      '1099 Reporting',
      '2 media/social links',
      '2-day payouts',
      'Employee Login/Cashier Mode',
      'Walk-Up Payment Acceptance (Cash/Tap to Pay)',
    ],
    capabilities: {
      payoutTiming: 'TWO_DAY',
      deliveryAcceptance: true,
      employeeLogin: true,
      employeeWalkUpPos: true,
      walkUpPosPaymentMethods: ['CASH', 'TAP_TO_PAY'],
      tapToPay: true,
      eventMarketplace: false,
      multipleTruckUnits: false,
      maxSocialMediaLinks: 2,
      newDishHighlight: false,
    },
  },
  SUB_ELITE: {
    name: 'Elite',
    titleColor: '#FFCC00',
    rate: 5.5,
    rateType: '',
    isPopular: false,
    payoutTimingLabel: 'Daily payout',
    details: [
      'Delivery/Pickup Ordering Fulfillment',
      'Bluetooth Order/Receipt Printing',
      'Sales Tax Reporting',
      '1099 Reporting',
      '4 media/social links',
      'Daily payouts',
      'Employee Login/Cashier Mode',
      'Walk-Up Payment Acceptance (Cash/Tap to Pay)',
      'Multiple food trucks',
      'Event marketplace',
    ],
    capabilities: {
      payoutTiming: 'DAILY',
      deliveryAcceptance: true,
      employeeLogin: true,
      employeeWalkUpPos: true,
      walkUpPosPaymentMethods: ['CASH', 'TAP_TO_PAY'],
      tapToPay: true,
      eventMarketplace: true,
      multipleTruckUnits: true,
      maxSocialMediaLinks: 4,
      newDishHighlight: true,
    },
  },
};

const getVendorPlanTier = (plan) => {
  if (!plan) {
    return null;
  }

  const source = typeof plan.toObject === 'function' ? plan.toObject() : plan;
  if (VENDOR_PLAN_TIERS[source.slug]) {
    return VENDOR_PLAN_TIERS[source.slug];
  }
  const planText = `${source.slug || ''} ${source.name || ''} ${source.title || ''}`;
  if (/marketplace\s*vendor/i.test(planText)) return VENDOR_PLAN_TIERS.SUB_MARKETPLACE_VENDOR;
  if (/elite/i.test(planText) || Number(source.rate) === 5.5) return VENDOR_PLAN_TIERS.SUB_ELITE;
  if (/platinum/i.test(planText) || Number(source.rate) === 4.5) return VENDOR_PLAN_TIERS.SUB_PLATINUM;
  if (/basic/i.test(planText)) return VENDOR_PLAN_TIERS.SUB_BASIC;
  return null;
};

const getVendorPlanCapabilities = (plan) => {
  const source = typeof plan?.toObject === 'function' ? plan.toObject() : plan;
  const tier = getVendorPlanTier(plan);
  const configured = source?.capabilities;
  // Known tiers have a version-controlled capability contract. Do not let
  // legacy persisted plan text/capabilities silently widen a tier (for
  // example, Platinum Cash Only into Tap to Pay).
  if (tier) {
    return tier.capabilities;
  }
  if (configured && typeof configured === 'object') {
    return {
      ...configured,
      employeeWalkUpPos:
        configured.walkUpPos !== undefined
          ? configured.walkUpPos === true
          : configured.employeeWalkUpPos !== undefined
            ? configured.employeeWalkUpPos === true
            : false,
    };
  }
  return {};
};

const canUseEmployeeLogin = (foodTruckOrPlan) =>
  !!getVendorPlanCapabilities(
    foodTruckOrPlan?.plan || foodTruckOrPlan?.planId || foodTruckOrPlan
  ).employeeLogin;

const canUseWalkupPOS = (foodTruckOrPlan) =>
  !!getVendorPlanCapabilities(
    foodTruckOrPlan?.plan || foodTruckOrPlan?.planId || foodTruckOrPlan
  ).employeeWalkUpPos;

const canUseCashPOS = (foodTruckOrPlan) =>
  (
    getVendorPlanCapabilities(
      foodTruckOrPlan?.plan || foodTruckOrPlan?.planId || foodTruckOrPlan
    ).walkUpPosPaymentMethods || []
  ).includes('CASH');

const canUseTapToPay = (foodTruckOrPlan) =>
  !!getVendorPlanCapabilities(
    foodTruckOrPlan?.plan || foodTruckOrPlan?.planId || foodTruckOrPlan
  ).tapToPay;

const canUseMultipleTruckUnits = (foodTruckOrPlan) =>
  !!getVendorPlanCapabilities(
    foodTruckOrPlan?.plan || foodTruckOrPlan?.planId || foodTruckOrPlan
  ).multipleTruckUnits;

const canAccessEventMarketplace = (foodTruckOrPlan) => {
  const plan = foodTruckOrPlan?.plan || foodTruckOrPlan?.planId || foodTruckOrPlan;
  const tier = getVendorPlanTier(plan);
  const source = typeof plan?.toObject === 'function' ? plan.toObject() : plan;
  const planText = `${source?.slug || ''} ${source?.name || ''} ${source?.title || ''}`;
  return (
    tier?.capabilities?.eventMarketplace ||
    tier?.rate === 5.5 ||
    /elite/i.test(planText) ||
    Number(source?.rate) === 5.5
  );
};

const getPayoutSpeed = (foodTruckOrPlan) =>
  getVendorPlanCapabilities(
    foodTruckOrPlan?.plan || foodTruckOrPlan?.planId || foodTruckOrPlan
  ).payoutTiming || null;

const normalizeVendorPlan = (plan) => {
  if (!plan) {
    return plan;
  }

  const source = typeof plan.toObject === 'function' ? plan.toObject() : plan;
  const tier = getVendorPlanTier(source);

  if (!tier) {
    return source;
  }

  return {
    ...source,
    name: tier.name,
    rate: tier.rate,
    rateType: tier.rateType,
    details: tier.details,
    payoutTimingLabel: tier.payoutTimingLabel,
    capabilities: tier.capabilities,
  };
};

const buildCapabilityError = (message) => {
  const error = new Error(message);
  error.code = 403;
  return error;
};

const assertVendorPlanCapability = (plan, capability, message) => {
  const capabilities = getVendorPlanCapabilities(plan);

  if (!capabilities[capability]) {
    throw buildCapabilityError(
      message || 'Your current vendor plan does not include this feature.'
    );
  }

  return capabilities;
};

const assertWalkUpPosPaymentMethodAllowed = (plan, paymentMethod, actorType = 'VENDOR') => {
  const capabilities = getVendorPlanCapabilities(plan);
  const allowed = actorType === 'EMPLOYEE'
    ? capabilities.employeeLogin && capabilities.employeeWalkUpPos
    : capabilities.walkUpPos || capabilities.employeeWalkUpPos;
  if (!allowed) {
    throw buildCapabilityError('Walk-up ordering is not included in your current plan. Upgrade your plan to use this feature.');
  }

  const allowedMethods = capabilities.walkUpPosPaymentMethods || [];
  if (paymentMethod && !allowedMethods.includes(paymentMethod)) {
    throw buildCapabilityError(
      `${paymentMethod} is not available for your current vendor plan.`
    );
  }

  return capabilities;
};

const assertSocialMediaLinksAllowed = (plan, socialMedia = []) => {
  const capabilities = getVendorPlanCapabilities(plan);
  const maxLinks = Number(capabilities.maxSocialMediaLinks || 0);
  const linkCount = Array.isArray(socialMedia)
    ? socialMedia.length
    : Object.values(socialMedia || {}).filter(Boolean).length;

  if (linkCount > maxLinks) {
    throw buildCapabilityError(
      `Your current vendor plan allows up to ${maxLinks} media/social links.`
    );
  }

  return capabilities;
};

const assertNewDishHighlightAllowed = (plan) =>
  assertVendorPlanCapability(
    plan,
    'newDishHighlight',
    'Your current vendor plan does not include new dish highlights.'
  );

module.exports = {
  VENDOR_PLAN_TIERS,
  canAccessEventMarketplace,
  canUseCashPOS,
  canUseEmployeeLogin,
  canUseMultipleTruckUnits,
  canUseTapToPay,
  canUseWalkupPOS,
  getPayoutSpeed,
  getVendorPlanCapabilities,
  normalizeVendorPlan,
  assertNewDishHighlightAllowed,
  assertSocialMediaLinksAllowed,
  assertVendorPlanCapability,
  assertWalkUpPosPaymentMethodAllowed,
};
