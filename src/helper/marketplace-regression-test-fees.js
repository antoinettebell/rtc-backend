const roundMoney = (value) =>
  Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

// Marketplace fees are persisted as decimal rates (for example, 0.035 is 3.5%).
const COORDINATOR_AWARD_FEE_RATE = 0.035;
const FINAL_EVENT_PAYMENT_FEE_RATE = 0.035;
const MARKETPLACE_VENDOR_EVENT_FEE_RATE = 0.02;

const getCoordinatorAwardFeeAmount = (baseAmount) =>
  roundMoney(baseAmount * COORDINATOR_AWARD_FEE_RATE);

// Marketplace Vendors pay a platform fee on the coordinator's event fee.
const getMarketplaceVendorApplicationCheckoutFeeAmount = (subtotal) =>
  roundMoney(subtotal * MARKETPLACE_VENDOR_EVENT_FEE_RATE);

// Customer ticket checkout includes the platform processing surcharge.
const getCustomerTicketProcessingFeeAmount = (ticketSubtotal) =>
  roundMoney(ticketSubtotal * COORDINATOR_AWARD_FEE_RATE);

// The coordinator pays the final awarded amount and optional tip. RTC retains
// the 3.5% POS fee, so that fee is excluded from the vendor payout.
const getFinalEventPaymentAmounts = (awardedAmount, requestedTipAmount) => {
  const baseAmount = roundMoney(awardedAmount);
  const tipAmount = roundMoney(requestedTipAmount);
  const feeAmount = roundMoney(baseAmount * FINAL_EVENT_PAYMENT_FEE_RATE);

  return {
    baseAmount,
    feeRate: FINAL_EVENT_PAYMENT_FEE_RATE,
    feeAmount,
    tipAmount,
    totalAmount: roundMoney(baseAmount + feeAmount + tipAmount),
    coordinatorPayoutAmount: roundMoney(baseAmount + tipAmount),
  };
};

module.exports = {
  COORDINATOR_AWARD_FEE_RATE,
  FINAL_EVENT_PAYMENT_FEE_RATE,
  MARKETPLACE_VENDOR_EVENT_FEE_RATE,
  getCoordinatorAwardFeeAmount,
  getCustomerTicketProcessingFeeAmount,
  getFinalEventPaymentAmounts,
  getMarketplaceVendorApplicationCheckoutFeeAmount,
};
