const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  VENDOR_PLAN_TIERS,
  canAccessEventMarketplace,
  canUseCashPOS,
  canUseTapToPay,
  canUseWalkupPOS,
  assertWalkUpPosPaymentMethodAllowed,
  normalizeVendorPlan,
} = require('./vendor-plan-helper');

const basic = VENDOR_PLAN_TIERS.SUB_BASIC;
const marketplace = VENDOR_PLAN_TIERS.SUB_MARKETPLACE_VENDOR;
const platinum = VENDOR_PLAN_TIERS.SUB_PLATINUM;
const elite = VENDOR_PLAN_TIERS.SUB_ELITE;
const plans = [basic, platinum, elite];

for (const plan of plans) {
  assert(plan.details.includes('Delivery/Pickup Ordering Fulfillment'));
  assert(plan.details.includes('Bluetooth Order/Receipt Printing'));
  assert(plan.details.includes('Sales Tax Reporting'));
  assert(!plan.details.some((detail) => /delivery acceptance/i.test(detail)));
  assert(!plan.details.some((detail) => /preorder ordering/i.test(detail)));
  assert(!plan.details.some((detail) => /^tap to pay$/i.test(detail)));
}

assert(!basic.details.includes('1099 Reporting'));
assert(basic.details.includes('Walk-Up Payment Acceptance (Cash/Tap to Pay, Vendor Only)'));
assert(platinum.details.includes('1099 Reporting'));
assert(platinum.details.includes('Walk-Up Payment Acceptance (Cash/Tap to Pay)'));
assert(elite.details.includes('1099 Reporting'));
assert(elite.details.includes('Walk-Up Payment Acceptance (Cash/Tap to Pay)'));

assert.strictEqual(basic.capabilities.employeeLogin, false);
assert.strictEqual(canUseWalkupPOS({ slug: 'SUB_BASIC' }), false);
assert.strictEqual(canUseWalkupPOS({ slug: 'SUB_PLATINUM' }), true);
assert.strictEqual(canUseWalkupPOS({ slug: 'SUB_ELITE' }), true);
assert.strictEqual(canUseTapToPay({ slug: 'SUB_BASIC' }), true);
assert.strictEqual(canUseTapToPay({ slug: 'SUB_PLATINUM' }), true);
assert.doesNotThrow(() => assertWalkUpPosPaymentMethodAllowed({ slug: 'SUB_BASIC' }, 'TAP_TO_PAY', 'VENDOR'));
assert.throws(() => assertWalkUpPosPaymentMethodAllowed({ slug: 'SUB_BASIC' }, 'TAP_TO_PAY', 'EMPLOYEE'), /Walk-up ordering is not included/);
assert.doesNotThrow(() => assertWalkUpPosPaymentMethodAllowed({ slug: 'SUB_PLATINUM' }, 'TAP_TO_PAY', 'EMPLOYEE'));
assert.doesNotThrow(() => assertWalkUpPosPaymentMethodAllowed({ slug: 'SUB_ELITE' }, 'TAP_TO_PAY', 'EMPLOYEE'));
assert.strictEqual(
  canUseWalkupPOS({ slug: 'SUB_ELITE', capabilities: { employeeWalkUpPos: false, walkUpPosPaymentMethods: [] } }),
  true
);
assert.strictEqual(
  canUseWalkupPOS({ slug: 'SUB_BASIC', capabilities: { walkUpPos: true, walkUpPosPaymentMethods: ['CASH'] } }),
  false
);
assert.doesNotThrow(() => assertWalkUpPosPaymentMethodAllowed({ slug: 'SUB_BASIC' }, 'CASH', 'VENDOR'));
assert.throws(() => assertWalkUpPosPaymentMethodAllowed({ slug: 'SUB_BASIC' }, 'CASH', 'EMPLOYEE'), /Walk-up ordering is not included/);
assert.strictEqual(marketplace.rate, 3.5);
assert.strictEqual(marketplace.payoutTimingLabel, basic.payoutTimingLabel);
assert.strictEqual(marketplace.capabilities.payoutTiming, basic.capabilities.payoutTiming);
assert(marketplace.details.includes('3-day payouts'));
assert.strictEqual(marketplace.rateType, 'AWARD_CHECKOUT');
assert.strictEqual(marketplace.capabilities.vendorSubtype, 'EVENT_VENDOR');
assert.strictEqual(marketplace.capabilities.maxSocialMediaLinks, 2);
assert.strictEqual(marketplace.capabilities.maxGalleryPhotos, 10);
assert.strictEqual(marketplace.capabilities.employeeLogin, false);
assert.strictEqual(marketplace.capabilities.deliveryAcceptance, false);
assert.strictEqual(marketplace.capabilities.employeeWalkUpPos, false);
assert.strictEqual(marketplace.capabilities.tapToPay, true);
assert.strictEqual(marketplace.capabilities.generalPurchaseCheckout, true);
assert(marketplace.details.includes('Tap to Pay / General Purchase Checkout'));
assert(marketplace.details.includes('3.5% processing fee'));
assert.strictEqual(platinum.capabilities.employeeLogin, true);
assert.strictEqual(elite.capabilities.eventMarketplace, true);
assert.deepStrictEqual(elite.capabilities.walkUpPosPaymentMethods, [
  'CASH',
  'TAP_TO_PAY',
]);

const legacyElite = { name: 'Elite Plan', rate: 5.5 };
assert.strictEqual(canAccessEventMarketplace(legacyElite), true);
assert.strictEqual(canUseCashPOS(legacyElite), true);
assert.strictEqual(canUseTapToPay(legacyElite), true);
assert.strictEqual(normalizeVendorPlan(legacyElite).capabilities.tapToPay, true);

const orderControllerSource = fs.readFileSync(
  path.join(__dirname, '../v1/controllers/order-controller.js'),
  'utf8'
);
const validateOrderSource = orderControllerSource.slice(
  orderControllerSource.indexOf('exports.validateOrder'),
  orderControllerSource.indexOf('exports.add')
);
const addOrderSource = orderControllerSource.slice(
  orderControllerSource.indexOf('exports.add')
);
assert.match(validateOrderSource, /await assertVendorPosAccess\(foodTruck, paymentMethod \|\| 'CASH', user.userType\)/);
assert.match(addOrderSource, /await assertVendorPosAccess\(foodTruck, normalizedPaymentMethod, user.userType\)/);
assert.match(orderControllerSource, /WALK_UP_ORDER_SOURCES/);

console.log('Vendor plan catalog tests passed.');
